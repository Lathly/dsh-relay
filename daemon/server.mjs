import { createServer } from 'node:http'
import { readFileSync, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig, saveTelegramCredentials } from './config.mjs'
import { RelayDatabase, isWithinQuietHours } from './db.mjs'
import { DshClient } from './dsh-client.mjs'
import { TelegramBridge, readQuotaSummary } from './telegram.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PUBLIC_DIR = path.join(__dirname, 'public')

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > maxBytes) {
        reject(new Error('Request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(raw))
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`))
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(body)
}

function normalizeOptions(options) {
  if (!Array.isArray(options)) return []
  return options
    .map((item) => {
      if (typeof item === 'string') return { label: item }
      if (item && typeof item === 'object' && typeof item.label === 'string' && item.label.trim()) {
        return {
          label: item.label.trim(),
          ...(typeof item.description === 'string' && item.description.trim()
            ? { description: item.description.trim() }
            : {}),
          ...(typeof item.questionId === 'string' && item.questionId
            ? { questionId: item.questionId }
            : {}),
        }
      }
      return null
    })
    .filter(Boolean)
}

export function formatFollowupForDsh(thread, selected, text) {
  const parts = [`[User Reply via Relay ${thread.short_id}]`]
  if (thread.title) parts.push(`Topic: ${thread.title}`)
  if (selected) parts.push(`Selected option: ${selected}`)
  if (text && text !== selected) parts.push(`Message: ${text}`)
  else if (!selected && text) parts.push(`Message: ${text}`)
  return parts.join('\n')
}

export function createRelayApp(options = {}) {
  const config = options.config ?? loadConfig(options.configOverrides)
  const db = options.db ?? new RelayDatabase(config.dbPath)
  const dsh = options.dsh ?? new DshClient({
    baseUrl: config.dshWebBase,
    tokenFile: config.dshTokenFile,
    timeZone: config.timeZone,
  })

  /** Map<number, Set<(result: object) => void>> */
  const waiters = new Map()
  /** Set<import('node:http').ServerResponse> */
  const sseClients = new Set()

  function broadcast(eventName, payload) {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`
    for (const client of sseClients) {
      try {
        client.write(frame)
      } catch {
        sseClients.delete(client)
      }
    }
  }

  function wakeWaiters(threadId, payload) {
    const set = waiters.get(Number(threadId))
    if (!set || set.size === 0) return 0
    let count = 0
    for (const resolveFn of set) {
      count += 1
      resolveFn(payload)
    }
    waiters.delete(Number(threadId))
    return count
  }

  async function resolveSteeringTarget() {
    const settings = db.getSettings()
    const spec = (settings.steering_target || 'active').trim()
    const sessions = await dsh.listSessions(25)

    if (spec.startsWith('session:')) {
      const targetId = spec.slice('session:'.length).trim()
      const match = sessions.find((s) => s.sessionId === targetId)
      return {
        sessionId: targetId,
        targetLabel: match ? `${match.preset}` : 'Pinned session',
      }
    }

    if (spec.startsWith('preset:')) {
      const presetName = spec.slice('preset:'.length).trim()
      const activeMatch = sessions.find((s) => s.preset === presetName && s.running)
      if (activeMatch) {
        return { sessionId: activeMatch.sessionId, targetLabel: presetName }
      }
      const recentMatch = sessions.find((s) => s.preset === presetName)
      if (recentMatch) {
        return { sessionId: recentMatch.sessionId, targetLabel: presetName }
      }
      const createdId = await dsh.createSession(presetName, process.env.DSH_DEFAULT_CWD || os.homedir())
      return { sessionId: createdId, targetLabel: presetName }
    }

    const running = sessions.find((s) => s.running)
    if (running) {
      return { sessionId: running.sessionId, targetLabel: running.preset || 'Active session' }
    }
    if (sessions.length > 0) {
      return { sessionId: sessions[0].sessionId, targetLabel: sessions[0].preset || 'Latest session' }
    }
    throw new Error('No DSH sessions available')
  }

  const handlers = {
    async updateSettings(patch) {
      if (patch.loop_paused !== undefined) {
        db.setSetting('loop_paused', patch.loop_paused ? 'true' : 'false')
      }
      if (patch.pause_reason !== undefined) {
        db.setSetting('pause_reason', String(patch.pause_reason ?? ''))
      }
      if (patch.steering_target !== undefined) {
        db.setSetting('steering_target', String(patch.steering_target || 'active'))
      }
      if (patch.quiet_hours !== undefined) {
        db.setSetting('quiet_hours', String(patch.quiet_hours ?? ''))
      }
      const next = db.getSettings()
      broadcast('settings.updated', next)
      return next
    },

    async submitThreadReply(threadId, { selected = null, text = null, source = 'web' }) {
      const existing = db.getThread(threadId)
      if (!existing) {
        const err = new Error(`Thread R-${threadId} not found`)
        err.statusCode = 404
        throw err
      }

      const cleanSelected = typeof selected === 'string' && selected.trim() ? selected.trim() : null
      const cleanText = typeof text === 'string' && text.trim() ? text.trim() : null
      if (!cleanSelected && !cleanText) {
        const err = new Error('Reply requires either selected option or text')
        err.statusCode = 400
        throw err
      }

      const isFollowupToSettled = existing.status !== 'open' || existing.kind !== 'question'
      let updated
      if (isFollowupToSettled) {
        db.addMessage(threadId, {
          role: 'user',
          body: cleanSelected || cleanText,
          channel: source === 'telegram' ? 'telegram' : 'web',
        })
        updated = db.getThread(threadId)
      } else {
        updated = db.answerThread(threadId, {
          selected: cleanSelected,
          text: cleanText ?? cleanSelected,
          source,
          status: 'answered',
        })
      }

      const wokeCount = wakeWaiters(threadId, {
        status: 'answered',
        thread: updated,
        selected: updated.answer_selected,
        text: updated.answer_text,
        source,
      })

      let deliveredToDsh = false
      let dshError = null
      if (wokeCount === 0 && updated.session_id) {
        try {
          const promptText = formatFollowupForDsh(updated, cleanSelected, cleanText ?? cleanSelected)
          await dsh.promptSession(updated.session_id, promptText)
          deliveredToDsh = true
          db.addMessage(threadId, {
            role: 'system',
            body: `Delivered to DSH session ${updated.session_id}`,
            channel: 'dsh',
          })
        } catch (err) {
          dshError = err instanceof Error ? err.message : String(err)
          db.addMessage(threadId, {
            role: 'system',
            body: `Could not deliver to DSH session: ${dshError}`,
            channel: 'dsh',
          })
        }
        updated = db.getThread(threadId)
      }

      broadcast('thread.updated', updated)
      if (!isFollowupToSettled) {
        await telegram.markThreadResolved(updated)
      }
      return {
        thread: updated,
        wokeWaiter: wokeCount > 0,
        deliveredToDsh,
        ...(dshError ? { dshError } : {}),
      }
    },

    async sendDirectMessage({ text, sessionId = null, channel = 'web' }) {
      const cleanText = String(text ?? '').trim()
      if (!cleanText) {
        const err = new Error('Message text is required')
        err.statusCode = 400
        throw err
      }

      let resolvedSessionId = sessionId ? String(sessionId).trim() : null
      let targetLabel = 'Direct Session'
      let deliveryError = null
      if (!resolvedSessionId) {
        try {
          const target = await resolveSteeringTarget()
          resolvedSessionId = target.sessionId
          targetLabel = target.targetLabel
        } catch (err) {
          deliveryError = err instanceof Error ? err.message : String(err)
        }
      }

      const thread = db.createThread({
        kind: 'chat',
        status: 'open',
        source: 'user',
        seat: targetLabel,
        session_id: resolvedSessionId,
        title: `Direct message → ${targetLabel}`,
        body: cleanText,
        initial_role: 'user',
        initial_channel: channel,
      })

      let delivered = false
      if (resolvedSessionId) {
        try {
          await dsh.promptSession(resolvedSessionId, `[Direct User Message via Relay ${thread.short_id}]\n${cleanText}`)
          delivered = true
          db.addMessage(thread.id, {
            role: 'system',
            body: `Delivered to ${targetLabel} (${resolvedSessionId})`,
            channel: 'dsh',
          })
        } catch (err) {
          deliveryError = err instanceof Error ? err.message : String(err)
          db.addMessage(thread.id, {
            role: 'system',
            body: `DSH delivery failed: ${deliveryError}`,
            channel: 'dsh',
          })
        }
      } else if (deliveryError) {
        db.addMessage(thread.id, {
          role: 'system',
          body: `No target session available: ${deliveryError}`,
          channel: 'dsh',
        })
      }

      const refreshed = db.getThread(thread.id)
      broadcast('thread.created', refreshed)
      return {
        thread: refreshed,
        delivered,
        sessionId: resolvedSessionId || '',
        targetLabel,
        ...(deliveryError ? { error: deliveryError } : {}),
      }
    },
  }

  const telegram = options.telegram ?? new TelegramBridge({
    db,
    dsh,
    config,
    handlers,
    fetchImpl: options.telegramFetch,
  })

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
    const pathname = url.pathname

    try {
      if (req.method === 'GET' && pathname === '/api/health') {
        const settings = db.getSettings()
        const dshHealth = await dsh.health()
        sendJson(res, 200, {
          status: 'ok',
          pending_count: db.getPendingCount(),
          settings,
          quiet_active: isWithinQuietHours(settings.quiet_hours, new Date(), config.timeZone),
          dsh: dshHealth,
          telegram: telegram.getStatus(),
          quota_summary: readQuotaSummary(config.quotaLogPath),
          dsh_public_url: config.dshPublicUrl,
          relay_public_url: config.relayPublicUrl,
          time_zone: config.timeZone,
        })
        return
      }

      if (req.method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
        })
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`)
        sseClients.add(res)
        req.on('close', () => {
          sseClients.delete(res)
        })
        return
      }

      if (req.method === 'GET' && pathname === '/api/threads') {
        const status = url.searchParams.get('status') || undefined
        const kind = url.searchParams.get('kind') || undefined
        const sessionId = url.searchParams.get('sessionId') || undefined
        const limit = url.searchParams.get('limit') || 100
        const threads = db.listThreads({ status, kind, sessionId, limit })
        sendJson(res, 200, { threads, pending_count: db.getPendingCount() })
        return
      }

      const threadMatch = pathname.match(/^\/api\/threads\/(\d+)$/)
      if (req.method === 'GET' && threadMatch) {
        const thread = db.getThread(Number(threadMatch[1]))
        if (!thread) {
          sendJson(res, 404, { error: 'Thread not found' })
          return
        }
        sendJson(res, 200, { thread })
        return
      }

      if (req.method === 'POST' && pathname === '/api/threads') {
        const body = await readJsonBody(req)
        const kind = body.kind || 'info'
        if (!body.title && !body.body) {
          sendJson(res, 400, { error: 'title or body is required' })
          return
        }
        const normalizedOptions = normalizeOptions(body.options)
        const thread = db.createThread({
          kind,
          source: body.source || 'agent',
          seat: body.seat || null,
          session_id: body.session_id || null,
          title: body.title || (kind === 'question' ? 'Decision needed' : 'Update'),
          body: body.body || body.question || '',
          recommendation: body.recommendation || null,
          options: normalizedOptions,
          questions: Array.isArray(body.questions) ? body.questions : null,
          blocking: Boolean(body.blocking),
          urgency: body.urgency === 'high' ? 'high' : 'normal',
          silent: body.silent !== undefined ? Boolean(body.silent) : (kind === 'digest' || kind === 'milestone' || kind === 'info'),
        })
        broadcast('thread.created', thread)
        // Forward only questions to Telegram; digests, milestones, alerts, and notices remain in the Web Inbox
        if (thread.kind === 'question') {
          telegram.sendThread(thread).catch(() => {})
        }
        sendJson(res, 201, { thread, short_id: thread.short_id })
        return
      }

      const waitMatch = pathname.match(/^\/api\/threads\/(\d+)\/wait$/)
      if (req.method === 'GET' && waitMatch) {
        const threadId = Number(waitMatch[1])
        const thread = db.getThread(threadId)
        if (!thread) {
          sendJson(res, 404, { error: 'Thread not found' })
          return
        }
        if (thread.status === 'answered' || thread.status === 'resolved') {
          sendJson(res, 200, {
            status: thread.status,
            thread,
            selected: thread.answer_selected,
            text: thread.answer_text,
            source: thread.answer_source,
          })
          return
        }
        const timeoutMs = Math.max(100, Math.min(3_600_000, Number(url.searchParams.get('timeoutMs') || 1_800_000)))
        await new Promise((resolve) => {
          let settled = false
          const set = waiters.get(threadId) ?? new Set()
          const done = (result) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            set.delete(done)
            if (set.size === 0) waiters.delete(threadId)
            if (!res.writableEnded) sendJson(res, 200, result)
            resolve()
          }
          const timer = setTimeout(() => {
            done({ status: 'timeout', thread: db.getThread(threadId) })
          }, timeoutMs)
          set.add(done)
          waiters.set(threadId, set)
          req.on('close', () => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            set.delete(done)
            if (set.size === 0) waiters.delete(threadId)
            resolve()
          })
        })
        return
      }

      const replyMatch = pathname.match(/^\/api\/threads\/(\d+)\/reply$/)
      if (req.method === 'POST' && replyMatch) {
        const threadId = Number(replyMatch[1])
        const body = await readJsonBody(req)
        const result = await handlers.submitThreadReply(threadId, {
          selected: body.selected ?? null,
          text: body.text ?? null,
          source: body.source || 'web',
        })
        sendJson(res, 200, result)
        return
      }

      const resolveMatch = pathname.match(/^\/api\/threads\/(\d+)\/resolve-external$/)
      if (req.method === 'POST' && resolveMatch) {
        const threadId = Number(resolveMatch[1])
        const body = await readJsonBody(req)
        const updated = db.resolveExternal(threadId, {
          summary: body.summary || 'Answered in DSH Web UI',
          source: body.source || 'dsh-web-ui',
        })
        if (!updated) {
          sendJson(res, 404, { error: 'Thread not found' })
          return
        }
        wakeWaiters(threadId, {
          status: 'resolved',
          thread: updated,
          source: updated.answer_source,
        })
        broadcast('thread.updated', updated)
        telegram.markThreadResolved(updated).catch(() => {})
        sendJson(res, 200, { thread: updated })
        return
      }

      if (req.method === 'POST' && pathname === '/api/chat') {
        const body = await readJsonBody(req)
        const result = await handlers.sendDirectMessage({
          text: body.text,
          sessionId: body.sessionId || null,
          channel: body.channel || 'web',
        })
        sendJson(res, 200, result)
        return
      }

      if (req.method === 'GET' && pathname === '/api/sessions') {
        try {
          const [sessions, presets] = await Promise.all([
            dsh.listSessions(30),
            dsh.listPresets().catch(() => []),
          ])
          sendJson(res, 200, { reachable: true, sessions, presets })
        } catch (err) {
          sendJson(res, 200, {
            reachable: false,
            error: err instanceof Error ? err.message : String(err),
            sessions: [],
            presets: [],
          })
        }
        return
      }

      if (req.method === 'GET' && pathname === '/api/settings') {
        sendJson(res, 200, {
          settings: db.getSettings(),
          telegram: telegram.getStatus(),
        })
        return
      }

      if (req.method === 'POST' && pathname === '/api/settings') {
        const body = await readJsonBody(req)
        const next = await handlers.updateSettings(body)
        sendJson(res, 200, { settings: next })
        return
      }

      if (req.method === 'POST' && pathname === '/api/telegram/config') {
        const body = await readJsonBody(req)
        const token = String(body.bot_token ?? '').trim()
        const allowedId = String(body.allowed_user_id ?? '').trim()
        saveTelegramCredentials(config.configFile, token, allowedId)
        await telegram.reconfigure(token, allowedId)
        sendJson(res, 200, { telegram: telegram.getStatus() })
        return
      }

      // Static frontend serving
      if (req.method === 'GET') {
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
        const resolved = path.resolve(PUBLIC_DIR, rel)
        if (!resolved.startsWith(PUBLIC_DIR) || !existsSync(resolved)) {
          const fallbackHtml = path.join(PUBLIC_DIR, 'index.html')
          if (!pathname.startsWith('/api/') && existsSync(fallbackHtml)) {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
            res.end(readFileSync(fallbackHtml))
            return
          }
          sendJson(res, 404, { error: 'Not found' })
          return
        }
        const ext = path.extname(resolved)
        res.writeHead(200, {
          'content-type': MIME_TYPES[ext] || 'application/octet-stream',
          'cache-control': 'no-cache',
        })
        res.end(readFileSync(resolved))
        return
      }

      sendJson(res, 405, { error: 'Method not allowed' })
    } catch (err) {
      const status = err?.statusCode || 500
      sendJson(res, status, { error: err instanceof Error ? err.message : String(err) })
    }
  })

  const heartbeat = setInterval(() => {
    broadcast('heartbeat', { ts: Date.now(), pending_count: db.getPendingCount() })
  }, 25_000)
  heartbeat.unref()

  return {
    config,
    db,
    dsh,
    telegram,
    server,
    async start() {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(config.port, config.host, () => {
          server.removeListener('error', reject)
          resolve()
        })
      })
      await telegram.start()
      const addr = server.address()
      return typeof addr === 'object' && addr ? addr : { port: config.port, address: config.host }
    },
    async close() {
      clearInterval(heartbeat)
      telegram.stop()
      for (const client of sseClients) {
        try {
          client.end()
        } catch {
          // ignore
        }
      }
      sseClients.clear()
      for (const [threadId] of waiters) {
        wakeWaiters(threadId, { status: 'closed' })
      }
      await new Promise((resolve) => server.close(() => resolve()))
      db.close()
    },
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const app = createRelayApp()
  app.start().then((addr) => {
    console.log(`dsh-relay listening on http://${addr.address}:${addr.port}`)
  }).catch((err) => {
    console.error('dsh-relay failed to start:', err)
    process.exit(1)
  })

  const shutdown = () => {
    app.close().finally(() => process.exit(0))
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}
