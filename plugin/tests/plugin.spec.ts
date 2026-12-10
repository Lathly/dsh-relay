import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { type ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import UserQuestionService, { UserQuestionError } from '@deepseek-ai/dsh-user-questions'
import * as relayPlugin from '../src/index.ts'
import * as relayToolsPlugin from '../src/tools.ts'

interface CapturedRequest {
  method: string
  url: string
  body: Record<string, unknown>
}

async function startMockRelay(onWait?: (threadId: number) => Promise<Record<string, unknown>>) {
  const captured: CapturedRequest[] = []
  let nextId = 1

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const raw = Buffer.concat(chunks).toString('utf8').trim()
    const body = raw ? JSON.parse(raw) : {}
    captured.push({ method: req.method || 'GET', url: url.pathname, body })

    if (req.method === 'POST' && url.pathname === '/api/threads') {
      const id = nextId++
      res.writeHead(201, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        thread: { id, short_id: `R-${id}`, kind: body.kind, status: 'open', seat: body.seat ?? null, session_id: body.session_id ?? null, title: body.title },
        short_id: `R-${id}`,
      }))
      return
    }
    const waitMatch = url.pathname.match(/^\/api\/threads\/(\d+)\/wait$/)
    if (req.method === 'GET' && waitMatch) {
      const payload = onWait ? await onWait(Number(waitMatch[1])) : { status: 'answered', selected: 'Approve', text: 'Approve', source: 'telegram' }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(payload))
      return
    }
    if (req.method === 'POST' && /\/resolve-external$/.test(url.pathname)) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        status: 'ok',
        pending_count: 1,
        settings: { loop_paused: true, pause_reason: 'Break', steering_target: 'active', quiet_hours: '' },
        dsh: { reachable: true },
        telegram: { configured: true, polling: true },
      }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/threads') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ threads: [] }))
      return
    }
    res.writeHead(404)
    res.end('{}')
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as { port: number }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    captured,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn()
  }
})

describe('@lathly/dsh-relay plugin', () => {
  it('answers user-questions/request via relay when no DSH Web UI provider is attached', async () => {
    const mock = await startMockRelay(async () => ({
      status: 'answered',
      selected: 'Yes (Recommended)',
      text: 'Yes (Recommended)',
      source: 'telegram',
    }))
    cleanups.push(mock.close)

    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(UserQuestionService)
    await ctx.plugin(relayPlugin, { relayUrl: mock.baseUrl })
    cleanups.push(async () => { await ctx.fiber.dispose() })

    const answer = await ctx.userQuestions.ask({
      questions: [{
        id: 'q1',
        header: 'Proceed',
        question: 'Continue overnight sweep?',
        options: [{ label: 'Yes (Recommended)' }, { label: 'Pause' }],
      }],
    })

    expect(answer).toEqual({
      answers: [{ id: 'q1', selected: ['Yes (Recommended)'] }],
    })
    const post = mock.captured.find((c) => c.method === 'POST' && c.url === '/api/threads')
    expect(post?.body.kind).toBe('question')
    expect(post?.body.source).toBe('dsh-question')
  })

  it('calls resolve-external when DSH Web UI answers before relay', async () => {
    let releaseWait!: () => void
    const waitGate = new Promise<void>((resolve) => { releaseWait = resolve })
    const mock = await startMockRelay(async () => {
      await waitGate
      return { status: 'timeout' }
    })
    cleanups.push(async () => {
      releaseWait()
      await mock.close()
    })

    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(UserQuestionService)
    await ctx.plugin(relayPlugin, { relayUrl: mock.baseUrl })
    ctx.on('user-questions/request', async () => ({
      answers: [{ id: 'q1', selected: ['Local Choice'] }],
    }))
    cleanups.push(async () => { await ctx.fiber.dispose() })

    const answer = await ctx.userQuestions.ask({
      questions: [{ id: 'q1', question: 'Pick one', options: [{ label: 'Local Choice' }] }],
    })
    expect(answer).toEqual({ answers: [{ id: 'q1', selected: ['Local Choice'] }] })
    await new Promise((r) => setTimeout(r, 30))
    const resolvedCall = mock.captured.find((c) => c.url.endsWith('/resolve-external'))
    expect(resolvedCall).toBeDefined()
  })

  it('registers relay_notify, relay_ask, and relay_status tools and emits fatal turn alerts', async () => {
    const mock = await startMockRelay()
    cleanups.push(mock.close)

    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(UserQuestionService)
    await ctx.plugin(relayToolsPlugin, { relayUrl: mock.baseUrl, defaultSeat: 'Mira' })
    await ctx.plugin(relayPlugin, { relayUrl: mock.baseUrl })
    cleanups.push(async () => { await ctx.fiber.dispose() })

    const notifyTool = ctx.tools.get('relay_notify')
    const askTool = ctx.tools.get('relay_ask')
    const statusTool = ctx.tools.get('relay_status')
    expect(notifyTool).toBeDefined()
    expect(askTool).toBeDefined()
    expect(statusTool).toBeDefined()

    const execBase = {
      callId: brandString<ToolCallId>('call-1'),
      rootCallId: brandString<ToolCallId>('call-1'),
      token: 'tok-1' as unknown as ToolExecutionToken,
      signal: new AbortController().signal,
      deferContext: () => {},
      concludeTurn: () => {},
    }

    const notifyRes = await notifyTool!.execute({ title: 'Cycle 12', body: 'All checks green', category: 'digest' }, { ...execBase, name: 'relay_notify', arguments: {} })
    expect(notifyRes).toMatchObject({ short_id: 'R-1', kind: 'digest' })

    const statusRes = await statusTool!.execute({}, { ...execBase, name: 'relay_status', arguments: {} })
    expect(statusRes).toMatchObject({ loop_paused: true, pause_reason: 'Break' })

    const realSession = ctx.sessions.create(brandString<SessionId>('session-test-99'), { meta: { agentPreset: 'strategy-researcher' } })
    realSession.append([
      ['turn/start', { turn: 1 }],
      ['turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'Quota exhausted', code: 'RATE_LIMIT' } } }],
    ])

    await new Promise((r) => setTimeout(r, 30))
    const alertPost = mock.captured.find((c) => c.method === 'POST' && c.url === '/api/threads' && c.body.kind === 'alert')
    expect(alertPost).toBeDefined()
    expect(alertPost?.body.seat).toBe('Mira')
    expect(alertPost?.body.urgency).toBe('high')
  })

  it('maps custom free-text answers cleanly when no option matches', () => {
    const mapped = relayPlugin.mapRelayReplyToAnswer(
      [{ id: 'q1', question: 'Window?', options: [{ label: '2022-2025' }] }],
      null,
      'Use 2020-2025 instead',
    )
    expect(mapped).toEqual({
      answers: [{ id: 'q1', selected: [], custom: 'Use 2020-2025 instead' }],
    })
    expect(UserQuestionError).toBeDefined()
  })
})
