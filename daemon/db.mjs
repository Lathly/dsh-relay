import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const DEFAULT_SETTINGS = {
  loop_paused: 'false',
  pause_reason: '',
  steering_target: 'active',
  quiet_hours: '',
  telegram_offset: '0',
}

export function isWithinQuietHours(quietHoursSpec, now = new Date(), timeZone = 'Europe/Oslo') {
  if (!quietHoursSpec || typeof quietHoursSpec !== 'string') return false
  const match = quietHoursSpec.trim().match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/)
  if (!match) return false
  const startMin = Number(match[1]) * 60 + Number(match[2])
  const endMin = Number(match[3]) * 60 + Number(match[4])
  if (startMin >= 1440 || endMin >= 1440 || startMin === endMin) return false

  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now)
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0')
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0')
  const currentMin = (hour % 24) * 60 + minute

  if (startMin < endMin) {
    return currentMin >= startMin && currentMin < endMin
  }
  return currentMin >= startMin || currentMin < endMin
}

export class RelayDatabase {
  constructor(dbPath) {
    if (dbPath !== ':memory:') {
      mkdirSync(path.dirname(dbPath), { recursive: true })
    }
    this.db = new DatabaseSync(dbPath)
    this.db.exec('PRAGMA journal_mode = WAL;')
    this.db.exec('PRAGMA foreign_keys = ON;')
    this.migrate()
  }

  migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS threads (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        source TEXT NOT NULL,
        seat TEXT,
        session_id TEXT,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        recommendation TEXT,
        options_json TEXT,
        questions_json TEXT,
        blocking INTEGER NOT NULL DEFAULT 0,
        urgency TEXT NOT NULL DEFAULT 'normal',
        silent INTEGER NOT NULL DEFAULT 0,
        answer_selected TEXT,
        answer_text TEXT,
        answer_source TEXT,
        answered_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_threads_status ON threads(status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_threads_session ON threads(session_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        body TEXT NOT NULL,
        channel TEXT NOT NULL,
        telegram_message_id INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, id ASC);

      CREATE TABLE IF NOT EXISTS telegram_links (
        telegram_message_id INTEGER PRIMARY KEY,
        thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        chat_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `)

    const now = Date.now()
    const insertSetting = this.db.prepare(
      'INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)',
    )
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
      insertSetting.run(k, v, now)
    }
  }

  close() {
    this.db.close()
  }

  getSetting(key) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key)
    return row ? row.value : DEFAULT_SETTINGS[key] ?? null
  }

  setSetting(key, value) {
    const now = Date.now()
    this.db.prepare(`
      INSERT INTO settings (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(key, String(value ?? ''), now)
    return this.getSettings()
  }

  getSettings() {
    const rows = this.db.prepare('SELECT key, value FROM settings').all()
    const map = { ...DEFAULT_SETTINGS }
    for (const row of rows) map[row.key] = row.value
    return {
      loop_paused: map.loop_paused === 'true',
      pause_reason: map.pause_reason || '',
      steering_target: map.steering_target || 'active',
      quiet_hours: map.quiet_hours || '',
      telegram_offset: Number(map.telegram_offset || '0'),
    }
  }

  hydrateThread(row) {
    if (!row) return null
    return {
      id: Number(row.id),
      short_id: `R-${row.id}`,
      kind: row.kind,
      status: row.status,
      source: row.source,
      seat: row.seat || null,
      session_id: row.session_id || null,
      title: row.title,
      body: row.body,
      recommendation: row.recommendation || null,
      options: row.options_json ? JSON.parse(row.options_json) : [],
      questions: row.questions_json ? JSON.parse(row.questions_json) : null,
      blocking: Boolean(row.blocking),
      urgency: row.urgency || 'normal',
      silent: Boolean(row.silent),
      answer_selected: row.answer_selected || null,
      answer_text: row.answer_text || null,
      answer_source: row.answer_source || null,
      answered_at: row.answered_at ? Number(row.answered_at) : null,
      created_at: Number(row.created_at),
      updated_at: Number(row.updated_at),
    }
  }

  hydrateMessage(row) {
    return {
      id: Number(row.id),
      thread_id: Number(row.thread_id),
      role: row.role,
      body: row.body,
      channel: row.channel,
      telegram_message_id: row.telegram_message_id ? Number(row.telegram_message_id) : null,
      created_at: Number(row.created_at),
    }
  }

  createThread(input) {
    const now = Date.now()
    const kind = input.kind || 'info'
    const defaultStatus = kind === 'question' ? 'open' : (kind === 'chat' ? 'open' : 'sent')
    const status = input.status || defaultStatus
    const optionsJson = Array.isArray(input.options) && input.options.length > 0
      ? JSON.stringify(input.options)
      : null
    const questionsJson = Array.isArray(input.questions) && input.questions.length > 0
      ? JSON.stringify(input.questions)
      : null

    const info = this.db.prepare(`
      INSERT INTO threads (
        kind, status, source, seat, session_id, title, body, recommendation,
        options_json, questions_json, blocking, urgency, silent, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      kind,
      status,
      input.source || 'agent',
      input.seat || null,
      input.session_id || null,
      String(input.title || 'Update'),
      String(input.body || ''),
      input.recommendation || null,
      optionsJson,
      questionsJson,
      input.blocking ? 1 : 0,
      input.urgency === 'high' ? 'high' : 'normal',
      input.silent ? 1 : 0,
      now,
      now,
    )
    const threadId = Number(info.lastInsertRowid)
    const initialRole = input.initial_role || (input.source === 'user' ? 'user' : 'agent')
    const initialChannel = input.initial_channel || (input.source === 'user' ? 'web' : 'dsh')
    this.addMessage(threadId, {
      role: initialRole,
      body: String(input.body || ''),
      channel: initialChannel,
    })
    return this.getThread(threadId)
  }

  getThread(id) {
    const row = this.db.prepare('SELECT * FROM threads WHERE id = ?').get(Number(id))
    if (!row) return null
    const thread = this.hydrateThread(row)
    const messages = this.db
      .prepare('SELECT * FROM messages WHERE thread_id = ? ORDER BY id ASC')
      .all(thread.id)
      .map((m) => this.hydrateMessage(m))
    return { ...thread, messages }
  }

  listThreads({ status, kind, sessionId, limit = 100 } = {}) {
    const clauses = []
    const params = []
    if (status) {
      clauses.push('status = ?')
      params.push(status)
    }
    if (kind) {
      clauses.push('kind = ?')
      params.push(kind)
    }
    if (sessionId) {
      clauses.push('session_id = ?')
      params.push(sessionId)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const cap = Math.max(1, Math.min(500, Number(limit) || 100))
    params.push(cap)
    const rows = this.db
      .prepare(`SELECT * FROM threads ${where} ORDER BY updated_at DESC, id DESC LIMIT ?`)
      .all(...params)
    return rows.map((r) => this.hydrateThread(r))
  }

  addMessage(threadId, { role, body, channel, telegramMessageId = null }) {
    const now = Date.now()
    const info = this.db.prepare(`
      INSERT INTO messages (thread_id, role, body, channel, telegram_message_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(Number(threadId), role, String(body), channel, telegramMessageId, now)
    this.db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run(now, Number(threadId))
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(info.lastInsertRowid))
    return this.hydrateMessage(row)
  }

  answerThread(threadId, { selected = null, text = null, source = 'web', status = 'answered' }) {
    const now = Date.now()
    const existing = this.getThread(threadId)
    if (!existing) return null
    this.db.prepare(`
      UPDATE threads
      SET status = ?,
          answer_selected = COALESCE(?, answer_selected),
          answer_text = COALESCE(?, answer_text),
          answer_source = ?,
          answered_at = COALESCE(answered_at, ?),
          updated_at = ?
      WHERE id = ?
    `).run(
      status,
      selected,
      text,
      source,
      now,
      now,
      Number(threadId),
    )
    const summary = selected && text && selected !== text
      ? `${selected} — ${text}`
      : (selected || text || '(resolved)')
    this.addMessage(threadId, {
      role: 'user',
      body: summary,
      channel: source === 'telegram' ? 'telegram' : (source === 'dsh-web-ui' ? 'dsh' : 'web'),
    })
    return this.getThread(threadId)
  }

  resolveExternal(threadId, { summary = 'Answered in DSH Web UI', source = 'dsh-web-ui' } = {}) {
    const now = Date.now()
    const existing = this.getThread(threadId)
    if (!existing) return null
    if (existing.status === 'answered' || existing.status === 'resolved') return existing
    this.db.prepare(`
      UPDATE threads
      SET status = 'resolved',
          answer_text = COALESCE(answer_text, ?),
          answer_source = ?,
          answered_at = COALESCE(answered_at, ?),
          updated_at = ?
      WHERE id = ?
    `).run(summary, source, now, now, Number(threadId))
    this.addMessage(threadId, {
      role: 'system',
      body: summary,
      channel: 'dsh',
    })
    return this.getThread(threadId)
  }

  linkTelegramMessage(telegramMessageId, threadId, chatId) {
    const now = Date.now()
    this.db.prepare(`
      INSERT OR REPLACE INTO telegram_links (telegram_message_id, thread_id, chat_id, created_at)
      VALUES (?, ?, ?, ?)
    `).run(Number(telegramMessageId), Number(threadId), String(chatId), now)
  }

  findThreadIdByTelegramMessageId(telegramMessageId) {
    const row = this.db
      .prepare('SELECT thread_id FROM telegram_links WHERE telegram_message_id = ?')
      .get(Number(telegramMessageId))
    return row ? Number(row.thread_id) : null
  }

  listTelegramLinksForThread(threadId) {
    return this.db
      .prepare('SELECT telegram_message_id, chat_id FROM telegram_links WHERE thread_id = ? ORDER BY created_at DESC')
      .all(Number(threadId))
      .map((r) => ({ telegramMessageId: Number(r.telegram_message_id), chatId: r.chat_id }))
  }

  getPendingCount() {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM threads WHERE kind = 'question' AND status = 'open'")
      .get()
    return Number(row?.cnt ?? 0)
  }
}
