/**
 * Native DSH plugin for DSH Relay:
 * 1. Mirrors `ask_user_question` prompts to Telegram + Web Inbox and races the
 *    DSH Web UI against the relay reply so agents do not stall when no browser
 *    is open.
 * 2. Sends high-urgency alerts when a root session's turn ends with a fatal error.
 * 3. Registers `relay_notify`, `relay_ask`, and `relay_status` on root `ctx.tools`
 *    when available (and preset mounts import `@lathly/dsh-relay/tools`).
 *
 * @module @lathly/dsh-relay
 */

import type { Context, Volatile } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type {
  AskUserQuestionAnswer,
  AskUserQuestionAnswerItem,
  AskUserQuestionItem,
  AskUserQuestionRequest,
} from '@deepseek-ai/dsh-user-questions'
import z from '@deepseek-ai/schemastery'
import { RelayHttpClient, type RelayOptionInput } from './client.ts'
import { registerRelayTools } from './tools.ts'

export const name = 'dsh-relay'
export const inject: readonly string[] = []

export interface RelayPluginConfig {
  relayUrl: Volatile<string>
  mirrorAskUser: Volatile<boolean>
  alertOnFatalError: Volatile<boolean>
  errorCooldownMs: Volatile<number>
  waitTimeoutMs: Volatile<number>
}

export const Config = z.object({
  relayUrl: z.string().default('http://127.0.0.1:3095').volatile(),
  mirrorAskUser: z.boolean().default(true).volatile(),
  alertOnFatalError: z.boolean().default(true).volatile(),
  errorCooldownMs: z.number().step(1).min(0).default(300_000).volatile(),
  waitTimeoutMs: z.number().step(1).min(1_000).max(3_600_000).default(1_800_000).volatile(),
})

function seatNameForSession(session: Session | undefined): string {
  const preset = session?.header?.agentPreset
  if (preset === 'strategy-researcher') return 'Mira'
  if (preset === 'quality-assurance') return 'Vera'
  if (preset === 'ridge') return 'Ridge'
  return preset || 'DSH'
}

function buildQuestionBody(questions: readonly AskUserQuestionItem[]): { title: string; body: string; options: RelayOptionInput[] } {
  const first = questions[0]
  const title = first?.header?.trim()
    ? `${first.header.trim()}: ${first.question.slice(0, 80)}`
    : first?.question.slice(0, 90) || 'Agent Question'

  const lines: string[] = []
  const flatOptions: RelayOptionInput[] = []

  for (const q of questions) {
    if (questions.length > 1) {
      lines.push(`**${q.header || q.id}:** ${q.question}`)
    } else {
      lines.push(q.question)
    }
    if (q.detail) {
      lines.push('')
      lines.push(q.detail)
    }
    if (Array.isArray(q.options)) {
      for (const opt of q.options) {
        flatOptions.push({
          label: opt.label,
          ...(opt.description ? { description: opt.description } : {}),
          questionId: q.id,
        })
      }
    }
    lines.push('')
  }

  return {
    title,
    body: lines.join('\n').trim(),
    options: flatOptions,
  }
}

export function mapRelayReplyToAnswer(
  questions: readonly AskUserQuestionItem[],
  selected: string | null | undefined,
  text: string | null | undefined,
): AskUserQuestionAnswer {
  const chosenLabel = (selected || '').trim()
  const freeText = (text || '').trim()

  const answers: AskUserQuestionAnswerItem[] = questions.map((q) => {
    const options = q.options ?? []
    if (chosenLabel) {
      const exact = options.find((o) => o.label === chosenLabel)
      if (exact) {
        return { id: q.id, selected: [exact.label] }
      }
    }
    if (freeText) {
      const matched = options.find((o) => o.label.toLowerCase() === freeText.toLowerCase())
      if (matched) {
        return { id: q.id, selected: [matched.label] }
      }
      return { id: q.id, selected: [], custom: freeText }
    }
    if (chosenLabel) {
      return { id: q.id, selected: [], custom: chosenLabel }
    }
    return { id: q.id, selected: [] }
  })

  return { answers }
}

function isNoProviderError(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && (error as { code?: unknown }).code === 'NO_PROVIDER'
}

export function apply(ctx: Context, config: RelayPluginConfig): void {
  const client = new RelayHttpClient(() => config.relayUrl.get())
  const lastAlertAt = new Map<string, number>()

  ctx.inject(['tools'], (inner) => {
    registerRelayTools(inner, () => config.relayUrl.get())
  })

  const disposeQuestionHook = ctx.on('user-questions/request', async (
    request: AskUserQuestionRequest,
    next: () => Promise<AskUserQuestionAnswer>,
  ): Promise<AskUserQuestionAnswer> => {
    if (!config.mirrorAskUser.get() || request.questions.length === 0) {
      return next()
    }

    const session = request.agent?.session
    const { title, body, options } = buildQuestionBody(request.questions)
    let threadId: number
    try {
      const created = await client.createThread({
        kind: 'question',
        source: 'dsh-question',
        seat: seatNameForSession(session),
        session_id: session?.id,
        title,
        body,
        options,
        questions: [...request.questions],
        blocking: true,
        urgency: 'normal',
        silent: false,
      })
      threadId = created.thread.id
    } catch {
      // Relay daemon unreachable: never block or break DSH's native question flow
      return next()
    }

    const relayAbort = new AbortController()
    const combinedSignal = request.signal
      ? AbortSignal.any([request.signal, relayAbort.signal])
      : relayAbort.signal

    let noProviderErr: unknown = null
    let nextResolved = false

    const nextPromise = next().then(
      (answer) => {
        nextResolved = true
        return { kind: 'next' as const, answer }
      },
      (err) => {
        if (isNoProviderError(err)) {
          noProviderErr = err
          return new Promise<never>(() => {})
        }
        throw err
      },
    )

    const waitMs = config.waitTimeoutMs.get()
    const relayPromise = client.waitForThread(threadId, waitMs, combinedSignal).then((res) => {
      if (res.status === 'answered') {
        return {
          kind: 'relay' as const,
          answer: mapRelayReplyToAnswer(request.questions, res.selected, res.text),
        }
      }
      if (noProviderErr) throw noProviderErr
      return new Promise<never>(() => {})
    }, (err) => {
      if (nextResolved) return new Promise<never>(() => {})
      if (noProviderErr) throw err
      // If relay wait aborted/failed while DSH UI is still open, let DSH UI resolve
      return new Promise<never>(() => {})
    })

    try {
      const winner = await Promise.race([nextPromise, relayPromise])
      if (winner.kind === 'next') {
        relayAbort.abort()
        void client.resolveExternal(threadId, 'Answered in DSH Web UI')
      }
      return winner.answer
    } finally {
      relayAbort.abort()
    }
  }, { global: true })

  const disposeEventHook = ctx.on('session/event', (session: Session, event: SessionEvent): void => {
    if (event.type !== 'turn/end') return
    if (!config.alertOnFatalError.get()) return
    if (session.header.origin === 'subagent') return
    if (event.data.reason.kind !== 'error') return

    const now = Date.now()
    const prev = lastAlertAt.get(session.id) ?? 0
    if (now - prev < config.errorCooldownMs.get()) return
    lastAlertAt.set(session.id, now)

    const errInfo = event.data.reason.error
    const seat = seatNameForSession(session)
    void client.createThread({
      kind: 'alert',
      source: 'dsh-error',
      seat,
      session_id: session.id,
      title: `${seat} turn ended with error (${errInfo.code || 'UNKNOWN'})`,
      body: `Session \`${session.id}\` stopped with error:\n\n\`\`\`\n${errInfo.message}\n\`\`\``,
      recommendation: 'Check model route / quota or send a follow-up prompt to resume.',
      urgency: 'high',
      silent: false,
    }).catch(() => {})
  }, { global: true })

  ctx.effect(() => () => {
    disposeQuestionHook()
    disposeEventHook()
    lastAlertAt.clear()
  })
}

export default { name, inject, Config, apply }
