import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'

export class DshClient {
  constructor({ baseUrl, tokenFile, timeZone = 'Europe/Oslo' }) {
    this.baseUrl = baseUrl.replace(/\/+$/, '')
    this.tokenFile = tokenFile
    this.timeZone = timeZone
    this.operatorCookie = null
  }

  readToken() {
    return readFileSync(this.tokenFile, 'utf8').trim()
  }

  async connect() {
    const token = this.readToken()
    const res = await fetch(`${this.baseUrl}/connect?token=${encodeURIComponent(token)}&interactions=none`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    })
    if (res.status !== 302) {
      const body = await res.text().catch(() => '')
      throw new Error(`DSH connect failed: HTTP ${res.status} ${body.slice(0, 200)}`)
    }
    const setCookie = res.headers.get('set-cookie')
    if (!setCookie) {
      throw new Error('DSH connect returned no set-cookie header')
    }
    this.operatorCookie = setCookie.split(';')[0]
    return this.operatorCookie
  }

  async call(method, args, timeoutMs = 15_000, retried = false) {
    if (!this.operatorCookie) {
      await this.connect()
    }
    const rpcId = randomUUID()
    const res = await fetch(`${this.baseUrl}/api/${method}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: this.operatorCookie,
      },
      body: JSON.stringify({
        type: 'client-request',
        rpcId,
        method,
        payload: { args },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })

    if ((res.status === 401 || res.status === 403) && !retried) {
      this.operatorCookie = null
      return this.call(method, args, timeoutMs, true)
    }

    const text = await res.text()
    if (!res.ok) {
      if (!retried && /auth|cookie|unauthorized|session/i.test(text)) {
        this.operatorCookie = null
        return this.call(method, args, timeoutMs, true)
      }
      throw new Error(`DSH ${method}: HTTP ${res.status}: ${text.slice(0, 300)}`)
    }
    const envelope = JSON.parse(text)
    if (!envelope.result?.ok) {
      throw new Error(`DSH ${method} failed: ${JSON.stringify(envelope.result).slice(0, 300)}`)
    }
    return envelope.result.value
  }

  async listSessions(limit = 30) {
    const value = await this.call('session/list', { _request: {} }, 10_000)
    const items = Array.isArray(value?.items) ? value.items : []
    return items
      .map((item) => ({
        sessionId: item.sessionId,
        updatedAt: item.updatedAt,
        running: Boolean(item.running),
        cwd: item.cwd || '',
        preset: item.projections?.values?.agentPreset || 'default',
        title: item.projections?.values?.sessionTitle || item.title || '',
      }))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, limit)
  }

  async listPresets() {
    const value = await this.call('agentPresets/list', {}, 10_000)
    return value?.items ?? value ?? []
  }

  async createSession(agentPreset, cwd) {
    const value = await this.call('session/create', {
      request: {
        ...(agentPreset ? { agentPreset } : {}),
        ...(cwd ? { cwd } : {}),
      },
    }, 30_000)
    return value.sessionId
  }

  async promptSession(sessionId, text) {
    return this.call('session/prompt', {
      request: {
        requestId: randomUUID(),
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: String(text) }],
        clientTimeZone: this.timeZone,
      },
    }, 30_000)
  }

  async health() {
    try {
      const sessions = await this.listSessions(50)
      const runningCount = sessions.filter((s) => s.running).length
      return {
        reachable: true,
        sessionCount: sessions.length,
        runningCount,
      }
    } catch (err) {
      return {
        reachable: false,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }
}
