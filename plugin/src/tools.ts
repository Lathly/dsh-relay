import type { Context, Volatile } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import z from '@deepseek-ai/schemastery'
import { RelayHttpClient, type RelayOptionInput } from './client.ts'

export const name = 'tool-dsh-relay'
export const inject = ['tools'] as const

export interface ToolsConfig {
  relayUrl: Volatile<string>
  defaultSeat: Volatile<string>
}

export const Config = z.object({
  relayUrl: z.string().default('http://127.0.0.1:3095').volatile(),
  defaultSeat: z.string().default('').volatile(),
})

function inferSeat(explicitSeat: unknown, agent: { session?: { header?: { agentPreset?: string } } } | undefined, fallbackSeat: string): string {
  if (typeof explicitSeat === 'string' && explicitSeat.trim()) return explicitSeat.trim()
  const preset = agent?.session?.header?.agentPreset
  if (preset === 'strategy-researcher') return 'Mira'
  if (preset === 'quality-assurance') return 'Vera'
  if (preset === 'ridge') return 'Ridge'
  if (preset) return preset
  if (fallbackSeat.trim()) return fallbackSeat.trim()
  return 'DSH'
}

function inferSessionId(agent: { session?: { id?: string } } | undefined): string | undefined {
  return agent?.session?.id ?? process.env['DSH_SESSION_ID'] ?? undefined
}

export function registerRelayTools(
  ctx: Context,
  getRelayUrl: () => string,
  getDefaultSeat: () => string = () => '',
): void {
  const client = new RelayHttpClient(getRelayUrl)

  ctx.tools.register(defineTool({
    name: 'relay_notify',
    description:
      'Send a concise update, cycle digest, milestone, or alert to the user via the external DSH Relay channel (Telegram + Web Inbox). '
      + 'Keep updates compact. Use category="digest" or "milestone" (silent by default) for routine cycle summaries, and category="alert" (pings immediately) for failures or anomalies.',
    parameters: {
      title: { type: 'string', required: true, description: 'Short descriptive headline (under 100 chars).' },
      body: { type: 'string', required: true, description: 'Markdown summary of results, metrics, or issue details.' },
      category: {
        type: 'string',
        description: 'Notification kind: "digest" (default), "milestone", "alert", or "info".',
      },
      seat: {
        type: 'string',
        description: 'Optional seat name (e.g. "Mira", "Vera", "Ridge", "Leader"). Auto-detected from preset when omitted.',
      },
      silent: {
        type: 'boolean',
        description: 'Send without notification sound on Telegram. Defaults to true for digest/milestone/info and false for alert.',
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute: async (args, exec): Promise<JsonValue> => {
      const categoryRaw = typeof args.category === 'string' ? args.category.trim().toLowerCase() : 'digest'
      const kind = (['digest', 'milestone', 'alert', 'info'].includes(categoryRaw) ? categoryRaw : 'digest') as 'digest' | 'milestone' | 'alert' | 'info'
      const silent = typeof args.silent === 'boolean' ? args.silent : kind !== 'alert'
      const seat = inferSeat(args.seat, exec.agent, getDefaultSeat())
      const sessionId = inferSessionId(exec.agent)

      const res = await client.createThread({
        kind,
        source: 'agent',
        seat,
        session_id: sessionId,
        title: String(args.title ?? 'Agent Update'),
        body: String(args.body ?? ''),
        urgency: kind === 'alert' ? 'high' : 'normal',
        silent,
      })

      return {
        thread_id: res.thread.id,
        short_id: res.short_id,
        kind: res.thread.kind,
        status: res.thread.status,
      } as unknown as JsonValue
    },
  }))

  ctx.tools.register(defineTool({
    name: 'relay_ask',
    description:
      'Escalate a decision or blocker to the user via Telegram + Web Inbox. Always include a concrete recommendation and clear options with the recommended option first. '
      + 'Set blocking=false (default) if you can continue or wait asynchronously for the user reply to arrive in this session; set blocking=true only when you cannot proceed without an immediate answer.',
    parameters: {
      title: { type: 'string', required: true, description: 'Short decision title.' },
      question: { type: 'string', required: true, description: 'Clear explanation of what needs a decision and why.' },
      recommendation: {
        type: 'string',
        required: true,
        description: 'Your recommended choice and brief rationale (required by household decision rules).',
      },
      options: {
        type: 'array',
        description: 'Selectable choices shown as buttons in Telegram and the Web Inbox. Put the recommended choice first.',
        items: {
          type: 'object',
          additionalProperties: true,
          properties: {
            label: { type: 'string', required: true, description: 'Short button label.' },
            description: { type: 'string', description: 'Optional tradeoff or impact summary.' },
          },
        },
      },
      blocking: {
        type: 'boolean',
        description: 'If true, block until the user answers or timeout_seconds elapses. Defaults to false.',
      },
      timeout_seconds: {
        type: 'number',
        description: 'Blocking wait timeout in seconds (default 1800 = 30 min). Ignored when blocking=false.',
      },
      urgency: {
        type: 'string',
        description: '"normal" (default) or "high" (bypasses quiet hours).',
      },
      seat: {
        type: 'string',
        description: 'Optional seat name (e.g. "Mira", "Vera", "Ridge", "Leader").',
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute: async (args, exec): Promise<JsonValue> => {
      const seat = inferSeat(args.seat, exec.agent, getDefaultSeat())
      const sessionId = inferSessionId(exec.agent)
      const blocking = Boolean(args.blocking)
      const rawOptions = Array.isArray(args.options) ? args.options : []
      const options: RelayOptionInput[] = rawOptions
        .filter((o): o is { label: string; description?: string } => typeof o === 'object' && o !== null && typeof (o as { label?: unknown }).label === 'string')
        .map((o) => ({
          label: o.label.trim(),
          ...(typeof o.description === 'string' && o.description.trim() ? { description: o.description.trim() } : {}),
        }))

      const created = await client.createThread({
        kind: 'question',
        source: 'agent',
        seat,
        session_id: sessionId,
        title: String(args.title ?? 'Decision Needed'),
        body: String(args.question ?? ''),
        recommendation: String(args.recommendation ?? ''),
        options,
        blocking,
        urgency: args.urgency === 'high' ? 'high' : 'normal',
        silent: false,
      })

      if (!blocking) {
        return {
          thread_id: created.thread.id,
          short_id: created.short_id,
          status: 'open',
          note: 'User notified via Telegram and Web Inbox. Their reply will arrive as a user message in this session.',
        } as unknown as JsonValue
      }

      const timeoutSec = typeof args.timeout_seconds === 'number' && args.timeout_seconds > 0
        ? args.timeout_seconds
        : 1800
      const waited = await client.waitForThread(created.thread.id, timeoutSec * 1000, exec.signal)
      if (waited.status === 'timeout') {
        return {
          thread_id: created.thread.id,
          short_id: created.short_id,
          status: 'pending',
          note: 'Wait timed out; thread remains open and any late reply will arrive as a user message in this session.',
        } as unknown as JsonValue
      }

      return {
        thread_id: created.thread.id,
        short_id: created.short_id,
        status: waited.status,
        selected: waited.selected ?? null,
        answer: waited.text ?? null,
        answered_via: waited.source ?? null,
      } as unknown as JsonValue
    },
  }))

  ctx.tools.register(defineTool({
    name: 'relay_status',
    description:
      'Check DSH Relay status, including whether the user requested a loop pause (loop_paused), open decisions for this session, and Telegram bridge state. '
      + 'Autonomous loops should check this before dispatching the next cycle.',
    parameters: {},
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute: async (_args, exec): Promise<JsonValue> => {
      const sessionId = inferSessionId(exec.agent)
      const [health, openForSession] = await Promise.all([
        client.getHealth(),
        client.listOpenThreads(sessionId),
      ])
      return {
        loop_paused: health.settings.loop_paused,
        pause_reason: health.settings.pause_reason,
        steering_target: health.settings.steering_target,
        quiet_hours: health.settings.quiet_hours,
        total_pending_decisions: health.pending_count,
        open_for_this_session: openForSession,
        telegram_connected: health.telegram.configured && health.telegram.polling,
      } as unknown as JsonValue
    },
  }))
}

export function apply(ctx: Context, config: ToolsConfig): void {
  registerRelayTools(
    ctx,
    () => config.relayUrl.get(),
    () => config.defaultSeat.get(),
  )
}
