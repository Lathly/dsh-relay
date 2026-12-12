import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRelayApp, formatFollowupForDsh } from '../daemon/server.mjs'
import { isWithinQuietHours, RelayDatabase } from '../daemon/db.mjs'
import { BOT_COMMANDS, formatThreadMessage, readQuotaSummary, TelegramBridge } from '../daemon/telegram.mjs'

describe('isWithinQuietHours', () => {
  it('handles overnight quiet window in Europe/Oslo', () => {
    const insideLate = new Date('2026-12-10T22:30:00Z') // 23:30 Oslo (CET = UTC+1)
    const insideEarly = new Date('2026-12-11T05:30:00Z') // 06:30 Oslo
    const outsideDay = new Date('2026-12-10T12:00:00Z') // 13:00 Oslo

    assert.equal(isWithinQuietHours('23:00-07:00', insideLate, 'Europe/Oslo'), true)
    assert.equal(isWithinQuietHours('23:00-07:00', insideEarly, 'Europe/Oslo'), true)
    assert.equal(isWithinQuietHours('23:00-07:00', outsideDay, 'Europe/Oslo'), false)
    assert.equal(isWithinQuietHours('', insideLate, 'Europe/Oslo'), false)
  })

  it('handles daytime quiet window', () => {
    const inside = new Date('2026-12-10T12:00:00Z') // 13:00 Oslo
    const outside = new Date('2026-12-10T16:00:00Z') // 17:00 Oslo
    assert.equal(isWithinQuietHours('12:00-15:00', inside, 'Europe/Oslo'), true)
    assert.equal(isWithinQuietHours('12:00-15:00', outside, 'Europe/Oslo'), false)
  })
})

describe('Relay daemon HTTP, SSE, blocking wait, and Telegram routing', () => {
  let tmpDir
  let app
  let baseUrl
  let promptedCalls
  let telegramCalls

  before(async () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-relay-test-'))
    promptedCalls = []
    telegramCalls = []

    const fakeDsh = {
      async health() {
        return { reachable: true, sessionCount: 2, runningCount: 1 }
      },
      async listSessions() {
        return [
          {
            sessionId: 'session-running-001',
            updatedAt: Date.now(),
            running: true,
            cwd: '/tmp/dsh-workspace',
            preset: 'strategy-researcher',
            title: 'Mira Cycle 42',
          },
          {
            sessionId: 'session-idle-002',
            updatedAt: Date.now() - 60_000,
            running: false,
            cwd: '/tmp/dsh-workspace',
            preset: 'quality-assurance',
            title: 'Vera Gate',
          },
        ]
      },
      async listPresets() {
        return [{ id: 'strategy-researcher' }, { id: 'quality-assurance' }, { id: 'ridge' }]
      },
      async createSession(preset) {
        return `session-new-${preset}`
      },
      async promptSession(sessionId, text) {
        promptedCalls.push({ sessionId, text })
        return { accepted: true }
      },
    }

    const fakeTelegramFetch = async (url, init) => {
      const method = url.split('/').pop()
      const payload = JSON.parse(init.body)
      telegramCalls.push({ method, payload })
      if (method === 'getMe') {
        return new Response(JSON.stringify({ ok: true, result: { username: 'test_relay_bot' } }), { status: 200 })
      }
      if (method === 'getUpdates') {
        return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 })
      }
      if (method === 'sendMessage') {
        return new Response(JSON.stringify({
          ok: true,
          result: { message_id: 9000 + telegramCalls.length, chat: { id: payload.chat_id } },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 })
    }

    app = createRelayApp({
      configOverrides: {
        host: '127.0.0.1',
        port: 0,
        dataDir: tmpDir,
        dbPath: path.join(tmpDir, 'relay.sqlite'),
        configFile: path.join(tmpDir, 'config.env'),
        telegramBotToken: '123456:TESTTOKEN',
        telegramAllowedUserId: '777888',
        quotaLogPath: path.join(tmpDir, 'missing-quota.txt'),
      },
      dsh: fakeDsh,
      telegramFetch: fakeTelegramFetch,
    })

    const addr = await app.start()
    baseUrl = `http://${addr.address}:${addr.port}`
    // Prevent real background polling loop from racing assertions while keeping sendMessage enabled
    app.telegram.stop()
    app.telegram.botToken = '123456:TESTTOKEN'
    app.telegram.allowedUserId = '777888'
  })

  after(async () => {
    await app.close()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('serves Web Inbox HTML and health JSON', async () => {
    const htmlRes = await fetch(`${baseUrl}/`)
    assert.equal(htmlRes.status, 200)
    const html = await htmlRes.text()
    assert.match(html, /DSH Relay/)

    const healthRes = await fetch(`${baseUrl}/api/health`)
    assert.equal(healthRes.status, 200)
    const health = await healthRes.json()
    assert.equal(health.status, 'ok')
    assert.equal(health.dsh.reachable, true)
    assert.equal(health.telegram.configured, true)
  })

  it('creates blocking question, wakes waiter on Web reply, and clears Telegram buttons', async () => {
    const createRes = await fetch(`${baseUrl}/api/threads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'question',
        seat: 'Mira',
        session_id: 'session-running-001',
        title: 'Choose sweep window',
        body: 'Should we run the 2024-2025 or 2022-2025 window?',
        recommendation: 'Run 2022-2025 (Recommended)',
        options: [
          { label: '2022-2025 (Recommended)', description: 'Covers regime shift' },
          { label: '2024-2025', description: 'Faster run' },
        ],
        blocking: true,
      }),
    })
    assert.equal(createRes.status, 201)
    const { thread } = await createRes.json()
    assert.equal(thread.short_id, `R-${thread.id}`)

    // Wait a tick for async sendThread to complete
    await new Promise((r) => setTimeout(r, 40))
    const sendCall = telegramCalls.find((c) => c.method === 'sendMessage' && c.payload.text.includes(thread.short_id))
    assert.ok(sendCall, 'expected Telegram sendMessage for created question')
    assert.equal(sendCall.payload.reply_markup.inline_keyboard[0][0].callback_data, `ans:${thread.id}:0`)

    // Start blocking wait in parallel
    const waitPromise = fetch(`${baseUrl}/api/threads/${thread.id}/wait?timeoutMs=5000`).then((r) => r.json())
    await new Promise((r) => setTimeout(r, 30))

    // Reply from Web UI
    const replyRes = await fetch(`${baseUrl}/api/threads/${thread.id}/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ selected: '2022-2025 (Recommended)', text: '2022-2025 (Recommended)', source: 'web' }),
    })
    assert.equal(replyRes.status, 200)
    const replyData = await replyRes.json()
    assert.equal(replyData.wokeWaiter, true)

    const waitData = await waitPromise
    assert.equal(waitData.status, 'answered')
    assert.equal(waitData.selected, '2022-2025 (Recommended)')
  })

  it('delivers async replies directly into DSH session/prompt', async () => {
    const createRes = await fetch(`${baseUrl}/api/threads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'question',
        seat: 'Mira',
        session_id: 'session-running-001',
        title: 'Async confirm',
        body: 'Approve next hypothesis batch?',
        recommendation: 'Approve (Recommended)',
        options: [{ label: 'Approve (Recommended)' }, { label: 'Hold' }],
        blocking: false,
      }),
    })
    const { thread } = await createRes.json()

    const beforeCount = promptedCalls.length
    const replyRes = await fetch(`${baseUrl}/api/threads/${thread.id}/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ selected: 'Approve (Recommended)', text: 'Approve (Recommended)', source: 'telegram' }),
    })
    const replyData = await replyRes.json()
    assert.equal(replyData.wokeWaiter, false)
    assert.equal(replyData.deliveredToDsh, true)
    assert.equal(promptedCalls.length, beforeCount + 1)
    assert.equal(promptedCalls.at(-1).sessionId, 'session-running-001')
    assert.match(promptedCalls.at(-1).text, /Approve \(Recommended\)/)
  })

  it('ignores unauthorized Telegram users and handles authorized callback + reply-to-message + direct steering', async () => {
    const beforeThreads = (await (await fetch(`${baseUrl}/api/threads`)).json()).threads.length

    // Unauthorized sender must be completely ignored
    await app.telegram.processUpdate({
      update_id: 1,
      message: {
        message_id: 50,
        from: { id: 999999 },
        chat: { id: 999999 },
        text: '/pause hacked',
      },
    })
    assert.equal(app.db.getSettings().loop_paused, false)
    assert.equal((await (await fetch(`${baseUrl}/api/threads`)).json()).threads.length, beforeThreads)

    // Authorized /pause command
    await app.telegram.processUpdate({
      update_id: 2,
      message: {
        message_id: 51,
        from: { id: 777888 },
        chat: { id: 777888 },
        text: '/pause Sleeping now',
      },
    })
    assert.equal(app.db.getSettings().loop_paused, true)
    assert.equal(app.db.getSettings().pause_reason, 'Sleeping now')

    // Authorized /resume command
    await app.telegram.processUpdate({
      update_id: 3,
      message: {
        message_id: 52,
        from: { id: 777888 },
        chat: { id: 777888 },
        text: '/resume',
      },
    })
    assert.equal(app.db.getSettings().loop_paused, false)

    // Authorized plain text message routes to active DSH session
    const beforePrompt = promptedCalls.length
    await app.telegram.processUpdate({
      update_id: 4,
      message: {
        message_id: 53,
        from: { id: 777888 },
        chat: { id: 777888 },
        text: 'Focus on drawdown control next cycle',
      },
    })
    assert.equal(promptedCalls.length, beforePrompt + 1)
    assert.equal(promptedCalls.at(-1).sessionId, 'session-running-001')
    assert.match(promptedCalls.at(-1).text, /Focus on drawdown control next cycle/)
  })

  it('emits SSE events and formats long Telegram messages safely', async () => {
    const esAbort = new AbortController()
    const sseRes = await fetch(`${baseUrl}/api/events`, { signal: esAbort.signal })
    assert.equal(sseRes.status, 200)
    const reader = sseRes.body.getReader()
    const firstChunk = await reader.read()
    assert.match(new TextDecoder().decode(firstChunk.value), /event: connected/)
    esAbort.abort()

    const longThread = {
      id: 99,
      short_id: 'R-99',
      kind: 'digest',
      seat: 'Mira',
      title: 'Cycle <42> & Summary',
      body: 'X'.repeat(3000),
      recommendation: 'Continue <batch>',
      options: [],
      blocking: false,
      urgency: 'normal',
    }
    const formatted = formatThreadMessage(longThread, 'https://relay.example.ts.net:3095')
    assert.match(formatted, /Cycle &lt;42&gt; &amp; Summary/)
    assert.match(formatted, /Read full report in Web Inbox/)
    assert.match(formatFollowupForDsh(longThread, 'Yes', 'Yes'), /\[User Reply via Relay R-99\]/)
  })

  it('handles resolve-external idempotently', async () => {
    const db = new RelayDatabase(':memory:')
    const t = db.createThread({
      kind: 'question',
      source: 'dsh-question',
      title: 'Pick one',
      body: 'Which?',
    })
    const r1 = db.resolveExternal(t.id, { summary: 'Answered in DSH Web UI' })
    assert.equal(r1.status, 'resolved')
    const r2 = db.resolveExternal(t.id, { summary: 'Duplicate' })
    assert.equal(r2.answer_text, 'Answered in DSH Web UI')
    db.close()
  })

  it('aborts prior Telegram getUpdates poll on back-to-back reconfigure', async () => {
    const db = new RelayDatabase(':memory:')
    let getUpdatesCount = 0
    let activePolls = 0
    let maxConcurrentPolls = 0
    let abortedPolls = 0
    let registeredCommands = null
    let menuButtonSet = false

    const fetchImpl = (url, init = {}) => {
      if (url.endsWith('/getMe')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ ok: true, result: { username: 'testrelaybot' } }),
        })
      }
      if (url.endsWith('/setMyCommands')) {
        registeredCommands = JSON.parse(init.body).commands
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ ok: true, result: true }),
        })
      }
      if (url.endsWith('/setChatMenuButton')) {
        menuButtonSet = true
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ ok: true, result: true }),
        })
      }
      if (url.endsWith('/getUpdates')) {
        getUpdatesCount += 1
        activePolls += 1
        maxConcurrentPolls = Math.max(maxConcurrentPolls, activePolls)
        return new Promise((resolve, reject) => {
          init.signal?.addEventListener(
            'abort',
            () => {
              abortedPolls += 1
              activePolls -= 1
              const err = new Error('The operation was aborted')
              err.name = 'AbortError'
              reject(err)
            },
            { once: true },
          )
        })
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`))
    }

    const bridge = new TelegramBridge({
      db,
      dsh: {},
      config: { telegramBotToken: '', telegramAllowedUserId: '' },
      handlers: {},
      fetchImpl,
    })

    try {
      await bridge.reconfigure('token-one', '12345')
      await new Promise((r) => setTimeout(r, 90))
      assert.equal(getUpdatesCount, 1)
      assert.equal(activePolls, 1)
      assert.deepEqual(registeredCommands, BOT_COMMANDS)
      assert.equal(registeredCommands.length, 9)
      assert.equal(menuButtonSet, true)
      assert.equal(bridge.getStatus().commandsRegistered, true)

      // Back-to-back reconfigure while first getUpdates is still pending
      const p1 = bridge.reconfigure('token-two', '12345')
      const p2 = bridge.reconfigure('token-three', '12345')
      await Promise.all([p1, p2])
      await new Promise((r) => setTimeout(r, 120))

      assert.equal(abortedPolls, 1)
      assert.equal(activePolls, 1)
      assert.equal(maxConcurrentPolls, 1)
      assert.equal(getUpdatesCount, 2)
      assert.equal(bridge.getStatus().commandsRegistered, true)
    } finally {
      bridge.stop()
      db.close()
    }
  })

  it('forwards only question threads to Telegram while storing non-questions in Web Inbox', async () => {
    const beforeCount = telegramCalls.filter((c) => c.method === 'sendMessage').length

    for (const kind of ['digest', 'alert', 'milestone', 'info']) {
      const res = await fetch(`${baseUrl}/api/threads`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind,
          seat: 'Mira',
          title: `Report ${kind}`,
          body: `Body for ${kind}`,
        }),
      })
      assert.equal(res.status, 201)
    }

    await new Promise((r) => setTimeout(r, 40))
    const afterReports = telegramCalls.filter((c) => c.method === 'sendMessage').length
    assert.equal(afterReports, beforeCount, 'non-question threads must not trigger Telegram sendMessage')

    const qRes = await fetch(`${baseUrl}/api/threads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'question',
        seat: 'Mira',
        title: 'Question should notify Telegram',
        body: 'Proceed?',
      }),
    })
    assert.equal(qRes.status, 201)
    const { thread: qThread } = await qRes.json()

    await new Promise((r) => setTimeout(r, 40))
    const newMessages = telegramCalls.filter((c) => c.method === 'sendMessage').slice(beforeCount)
    assert.equal(newMessages.length, 1)
    assert.match(newMessages[0].payload.text, new RegExp(qThread.short_id))

    const stored = await (await fetch(`${baseUrl}/api/threads?limit=20`)).json()
    for (const kind of ['digest', 'alert', 'milestone', 'info']) {
      assert.ok(stored.threads.some((t) => t.kind === kind && t.title === `Report ${kind}`))
    }
  })

  it('readQuotaSummary ignores auth lines and extracts usage, verdict, and reset', () => {
    const quotaPath = path.join(tmpDir, 'quota-last-run.txt')
    writeFileSync(quotaPath, [
      '## 2026-12-12T06:03:01Z',
      '  Token Plan gauge at 2026-12-12T06:03:03Z',
      '    used 78.2 pp of monthly quota | straight-line pace says 95.3 pp',
      '    reset 2026-12-13T16:00 UTC (1.4 d left of a 30-day cycle)',
      '    verdict: ON LINE (cumulative against elapsed 95.3 pp; tolerance 10.0 pp)',
      '  auth: Config: token-plan',
      '  auth:   API key (model):  config  sk-s...9LrA',
      '  auth:   Console gateway:  config  OAuth managed  (ap-southeast-1, international)',
      '  auth: Warning: Update available: 2.18.1 -> 2.21.0',
      '',
    ].join('\n'), 'utf8')

    const summary = readQuotaSummary(quotaPath)
    assert.equal(summary, 'used 78.2 pp of monthly quota vs pace 95.3 pp · ON LINE · 1.4 d left')
    assert.equal(/auth:|API key/i.test(summary), false)
  })
})
