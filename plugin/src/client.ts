export interface RelayOptionInput {
  label: string
  description?: string
  questionId?: string
}

export interface CreateThreadPayload {
  kind: 'question' | 'digest' | 'milestone' | 'alert' | 'info'
  source?: string | undefined
  seat?: string | undefined
  session_id?: string | undefined
  title: string
  body: string
  recommendation?: string | undefined
  options?: RelayOptionInput[] | undefined
  questions?: unknown[] | undefined
  blocking?: boolean | undefined
  urgency?: 'normal' | 'high' | undefined
  silent?: boolean | undefined
}

export interface RelayThreadResponse {
  thread: {
    id: number
    short_id: string
    kind: string
    status: string
    seat: string | null
    session_id: string | null
    title: string
  }
  short_id: string
}

export interface RelayWaitResponse {
  status: 'answered' | 'resolved' | 'timeout' | 'closed'
  selected?: string | null
  text?: string | null
  source?: string | null
}

export interface RelayHealthResponse {
  status: string
  pending_count: number
  settings: {
    loop_paused: boolean
    pause_reason: string
    steering_target: string
    quiet_hours: string
  }
  dsh: { reachable: boolean; sessionCount?: number; runningCount?: number }
  telegram: { configured: boolean; polling: boolean; botUsername?: string | null }
}

export class RelayHttpClient {
  constructor(private readonly getBaseUrl: () => string) {}

  private base(): string {
    return (this.getBaseUrl() || 'http://127.0.0.1:3095').replace(/\/+$/, '')
  }

  private signalWithTimeout(timeoutMs: number, external?: AbortSignal): AbortSignal {
    const timer = AbortSignal.timeout(timeoutMs)
    return external ? AbortSignal.any([external, timer]) : timer
  }

  async createThread(payload: CreateThreadPayload, timeoutMs = 8_000): Promise<RelayThreadResponse> {
    const res = await fetch(`${this.base()}/api/threads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: this.signalWithTimeout(timeoutMs),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      throw new Error(`dsh-relay POST /api/threads failed (${res.status}): ${String((data as { error?: string }).error || 'unknown error')}`)
    }
    return data as RelayThreadResponse
  }

  async waitForThread(threadId: number, timeoutMs: number, signal?: AbortSignal): Promise<RelayWaitResponse> {
    const clamped = Math.max(1_000, Math.min(3_600_000, Math.floor(timeoutMs)))
    const res = await fetch(`${this.base()}/api/threads/${threadId}/wait?timeoutMs=${clamped}`, {
      method: 'GET',
      signal: this.signalWithTimeout(clamped + 10_000, signal),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      throw new Error(`dsh-relay GET /api/threads/${threadId}/wait failed (${res.status})`)
    }
    return data as RelayWaitResponse
  }

  async resolveExternal(threadId: number, summary = 'Answered in DSH Web UI'): Promise<void> {
    await fetch(`${this.base()}/api/threads/${threadId}/resolve-external`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ summary, source: 'dsh-web-ui' }),
      signal: this.signalWithTimeout(5_000),
    }).catch(() => {})
  }

  async getHealth(timeoutMs = 5_000): Promise<RelayHealthResponse> {
    const res = await fetch(`${this.base()}/api/health`, {
      method: 'GET',
      signal: this.signalWithTimeout(timeoutMs),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      throw new Error(`dsh-relay GET /api/health failed (${res.status})`)
    }
    return data as RelayHealthResponse
  }

  async listOpenThreads(sessionId?: string): Promise<Array<{ id: number; short_id: string; title: string; status: string }>> {
    const query = sessionId
      ? `?status=open&kind=question&sessionId=${encodeURIComponent(sessionId)}`
      : '?status=open&kind=question'
    const res = await fetch(`${this.base()}/api/threads${query}`, {
      method: 'GET',
      signal: this.signalWithTimeout(5_000),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) return []
    return ((data as { threads?: Array<{ id: number; short_id: string; title: string; status: string }> }).threads) ?? []
  }
}
