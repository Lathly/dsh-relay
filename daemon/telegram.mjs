import { existsSync, readFileSync } from 'node:fs'
import { isWithinQuietHours } from './db.mjs'

export function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function truncateText(text, maxLen = 2800) {
  const s = String(text ?? '')
  if (s.length <= maxLen) return { text: s, truncated: false }
  return { text: `${s.slice(0, maxLen).trimEnd()}\n…`, truncated: true }
}

function headerEmoji(thread) {
  if (thread.kind === 'question') return thread.urgency === 'high' ? '🔴' : '🟠'
  if (thread.kind === 'alert') return '🚨'
  if (thread.kind === 'digest') return '📋'
  if (thread.kind === 'milestone') return '🏁'
  if (thread.kind === 'chat') return '💬'
  return 'ℹ️'
}

function kindLabel(thread) {
  if (thread.kind === 'question') return thread.blocking ? 'Decision Needed (Blocking)' : 'Decision Needed'
  if (thread.kind === 'alert') return 'Alert'
  if (thread.kind === 'digest') return 'Digest'
  if (thread.kind === 'milestone') return 'Milestone'
  if (thread.kind === 'chat') return 'Chat'
  return 'Notice'
}

export function formatThreadMessage(thread, relayPublicUrl = '') {
  const emoji = headerEmoji(thread)
  const label = kindLabel(thread)
  const seatPart = thread.seat ? ` — ${escapeHtml(thread.seat)}` : ''
  const parts = [`${emoji} <b>[${escapeHtml(thread.short_id)}] ${escapeHtml(label)}${seatPart}</b>`]
  if (thread.title) {
    parts.push(`<b>${escapeHtml(thread.title)}</b>`)
  }
  const { text: bodyText, truncated } = truncateText(thread.body || '', 2600)
  if (bodyText) {
    parts.push(escapeHtml(bodyText))
  }
  if (thread.recommendation) {
    parts.push(`💡 <b>Recommendation:</b> ${escapeHtml(thread.recommendation)}`)
  }
  if (Array.isArray(thread.options) && thread.options.length > 0) {
    const optLines = thread.options.map((opt, idx) => {
      const desc = opt.description ? ` — ${escapeHtml(opt.description)}` : ''
      return `${idx + 1}. <b>${escapeHtml(opt.label)}</b>${desc}`
    })
    parts.push(optLines.join('\n'))
    parts.push('<i>Tap a button below or swipe-reply to send a custom answer.</i>')
  } else if (thread.kind === 'question') {
    parts.push('<i>Swipe-reply to this message or use /reply ' + thread.id + ' &lt;answer&gt;.</i>')
  }
  if (truncated && relayPublicUrl) {
    parts.push(`<a href="${escapeHtml(relayPublicUrl)}/#thread-${thread.id}">Read full report in Web Inbox</a>`)
  }
  return parts.join('\n\n')
}

export function readQuotaSummary(quotaLogPath) {
  try {
    if (!quotaLogPath || !existsSync(quotaLogPath)) return null
    const raw = readFileSync(quotaLogPath, 'utf8').trim()
    if (!raw) return null
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !/^auth:/i.test(l) && !/^warning:/i.test(l))
    if (lines.length === 0) return null

    const usedLine = lines.find((l) => /^used\s+/i.test(l))
    const verdictLine = lines.find((l) => /^verdict:/i.test(l))
    const resetLine = lines.find((l) => /^reset\s+/i.test(l))

    if (usedLine || verdictLine || resetLine) {
      const parts = []
      if (usedLine) {
        parts.push(usedLine.replace(/\s*\|\s*straight-line pace says\s*/i, ' vs pace '))
      }
      if (verdictLine) {
        parts.push(verdictLine.replace(/^verdict:\s*/i, '').replace(/\s*\([^)]*\)\s*$/, '').trim())
      }
      if (resetLine) {
        const leftMatch = resetLine.match(/\(([^)]+left)[^)]*\)/i)
        parts.push(leftMatch ? leftMatch[1].trim() : resetLine)
      }
      return parts.filter(Boolean).join(' · ')
    }

    return lines.slice(-2).join(' | ')
  } catch {
    return null
  }
}

export const BOT_COMMANDS = [
  { command: 'status', description: 'DSH sessions, open decisions, pause state & quota' },
  { command: 'pending', description: 'List open decisions with quick IDs' },
  { command: 'sessions', description: 'List recent DSH sessions' },
  { command: 'reply', description: 'Answer a thread: /reply <id> <answer>' },
  { command: 'pause', description: 'Pause research loop before next cycle' },
  { command: 'resume', description: 'Resume paused research loop' },
  { command: 'target', description: 'Pick default chat steering target' },
  { command: 'quiet', description: 'Set quiet hours (HH:MM-HH:MM or off)' },
  { command: 'help', description: 'Show commands and usage tips' },
]

export class TelegramBridge {
  constructor(opts) {
    this.db = opts.db
    this.dsh = opts.dsh
    this.config = opts.config
    this.handlers = opts.handlers
    this.fetchImpl = opts.fetchImpl ?? fetch
    this.botToken = (opts.config.telegramBotToken || '').trim()
    this.allowedUserId = String(opts.config.telegramAllowedUserId || '').trim()
    this.running = false
    this.pollGeneration = 0
    this.pollAbort = null
    this.pollTimer = null
    this.botUsername = null
    this.commandsRegistered = false
    this.lastError = null
    this.lastPollAt = null
  }

  isConfigured() {
    return Boolean(this.botToken && this.allowedUserId)
  }

  getStatus() {
    return {
      configured: this.isConfigured(),
      polling: this.running,
      botUsername: this.botUsername,
      commandsRegistered: this.commandsRegistered,
      allowedUserIdSet: Boolean(this.allowedUserId),
      lastError: this.lastError,
      lastPollAt: this.lastPollAt,
    }
  }

  async api(method, payload = {}, timeoutMs = 15_000, externalSignal = null) {
    if (!this.botToken) throw new Error('Telegram bot token is not configured')
    const url = `https://api.telegram.org/bot${this.botToken}/${method}`
    const signal = externalSignal
      ? AbortSignal.any([externalSignal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs)

    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    })
    const data = await res.json().catch(() => null)
    if (!res.ok || !data?.ok) {
      const desc = data?.description || `HTTP ${res.status}`
      throw new Error(`Telegram ${method} failed: ${desc}`)
    }
    return data.result
  }

  async start() {
    this.stop()
    if (!this.isConfigured()) {
      this.lastError = null
      this.botUsername = null
      this.commandsRegistered = false
      return
    }
    const gen = ++this.pollGeneration
    this.running = true
    this.commandsRegistered = false
    this.lastError = null
    try {
      const me = await this.api('getMe', {}, 10_000)
      if (gen !== this.pollGeneration) return
      this.botUsername = me?.username || null
    } catch (err) {
      if (gen !== this.pollGeneration) return
      this.lastError = err instanceof Error ? err.message : String(err)
    }
    try {
      await this.api('setMyCommands', { commands: BOT_COMMANDS }, 10_000)
      if (gen !== this.pollGeneration) return
      await this.api('setChatMenuButton', { menu_button: { type: 'commands' } }, 10_000).catch(() => {})
      if (gen !== this.pollGeneration) return
      this.commandsRegistered = true
    } catch {
      // Non-fatal: polling works even if command menu registration fails
    }
    if (!this.running || gen !== this.pollGeneration) return
    this.schedulePoll(50, gen)
  }

  stop() {
    this.pollGeneration += 1
    this.running = false
    if (this.pollTimer) {
      clearTimeout(this.pollTimer)
      this.pollTimer = null
    }
    if (this.pollAbort) {
      this.pollAbort.abort()
      this.pollAbort = null
    }
  }

  reconfigure(botToken, allowedUserId) {
    this.botToken = String(botToken ?? '').trim()
    this.allowedUserId = String(allowedUserId ?? '').trim()
    this.botUsername = null
    this.commandsRegistered = false
    this.lastError = null
    return this.start()
  }

  schedulePoll(delayMs = 200, gen = this.pollGeneration) {
    if (!this.running || gen !== this.pollGeneration) return
    if (this.pollTimer) {
      clearTimeout(this.pollTimer)
      this.pollTimer = null
    }
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null
      if (!this.running || gen !== this.pollGeneration) return
      this.pollOnce(gen).catch((err) => {
        if (!this.running || gen !== this.pollGeneration) return
        this.lastError = err instanceof Error ? err.message : String(err)
        this.schedulePoll(5_000, gen)
      })
    }, delayMs)
  }

  async pollOnce(gen = this.pollGeneration) {
    if (!this.running || !this.isConfigured() || gen !== this.pollGeneration) return
    const abort = new AbortController()
    this.pollAbort = abort
    try {
      const settings = this.db.getSettings()
      const offset = Number(settings.telegram_offset || 0)
      const updates = await this.api(
        'getUpdates',
        {
          offset,
          timeout: 25,
          allowed_updates: ['message', 'callback_query'],
        },
        35_000,
        abort.signal,
      )
      if (!this.running || gen !== this.pollGeneration) return
      this.lastError = null
      this.lastPollAt = Date.now()
      let maxUpdateId = offset - 1
      for (const update of updates) {
        if (!this.running || gen !== this.pollGeneration) return
        if (typeof update.update_id === 'number' && update.update_id > maxUpdateId) {
          maxUpdateId = update.update_id
        }
        await this.processUpdate(update).catch((err) => {
          if (!this.running || gen !== this.pollGeneration) return
          this.lastError = err instanceof Error ? err.message : String(err)
        })
      }
      if (!this.running || gen !== this.pollGeneration) return
      if (maxUpdateId >= offset) {
        this.db.setSetting('telegram_offset', String(maxUpdateId + 1))
      }
      this.schedulePoll(100, gen)
    } catch (err) {
      if (!this.running || gen !== this.pollGeneration) return
      const msg = err instanceof Error ? err.message : String(err)
      if (!/abort/i.test(msg)) {
        this.lastError = msg
      }
      this.schedulePoll(3_000, gen)
    } finally {
      if (this.pollAbort === abort) {
        this.pollAbort = null
      }
    }
  }

  shouldDisableNotification(thread) {
    if (thread.urgency === 'high') return false
    if (thread.silent) return true
    const settings = this.db.getSettings()
    return isWithinQuietHours(settings.quiet_hours, new Date(), this.config.timeZone)
  }

  async sendThread(thread) {
    if (!this.isConfigured()) return null
    const html = formatThreadMessage(thread, this.config.relayPublicUrl)
    const inlineKeyboard = Array.isArray(thread.options) && thread.options.length > 0 && thread.kind === 'question'
      ? thread.options.map((opt, idx) => [{
          text: String(opt.label).slice(0, 60),
          callback_data: `ans:${thread.id}:${idx}`,
        }])
      : undefined

    const payload = {
      chat_id: this.allowedUserId,
      text: html,
      parse_mode: 'HTML',
      disable_notification: this.shouldDisableNotification(thread),
      disable_web_page_preview: true,
      ...(inlineKeyboard ? { reply_markup: { inline_keyboard: inlineKeyboard } } : {}),
    }

    try {
      const sent = await this.api('sendMessage', payload)
      if (sent?.message_id) {
        this.db.linkTelegramMessage(sent.message_id, thread.id, String(sent.chat?.id ?? this.allowedUserId))
      }
      return sent
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err)
      return null
    }
  }

  async markThreadResolved(thread) {
    if (!this.isConfigured()) return
    const links = this.db.listTelegramLinksForThread(thread.id)
    const choiceText = thread.answer_selected && thread.answer_text && thread.answer_selected !== thread.answer_text
      ? `${thread.answer_selected} (${thread.answer_text})`
      : (thread.answer_selected || thread.answer_text || 'Resolved')
    const sourceText = thread.answer_source || 'web'
    const footer = `\n\n✅ <b>Answered via ${escapeHtml(sourceText)}:</b> ${escapeHtml(truncateText(choiceText, 400).text)}`

    for (const link of links) {
      try {
        await this.api('editMessageReplyMarkup', {
          chat_id: link.chatId,
          message_id: link.telegramMessageId,
          reply_markup: { inline_keyboard: [] },
        })
      } catch {
        // Message may already lack markup or be older than 48h
      }
      try {
        const base = formatThreadMessage(thread, this.config.relayPublicUrl)
        await this.api('editMessageText', {
          chat_id: link.chatId,
          message_id: link.telegramMessageId,
          text: `${base}${footer}`.slice(0, 4096),
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        })
      } catch {
        // Ignore edit failures on unchanged or oversized messages
      }
    }
  }

  async sendText(text, replyToMessageId = null, extra = {}) {
    if (!this.isConfigured()) return null
    return this.api('sendMessage', {
      chat_id: this.allowedUserId,
      text: String(text).slice(0, 4096),
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...(replyToMessageId ? { reply_to_message_id: replyToMessageId } : {}),
      ...extra,
    })
  }

  async processUpdate(update) {
    if (update.callback_query) {
      const cb = update.callback_query
      const fromId = String(cb.from?.id ?? '')
      if (fromId !== this.allowedUserId) return
      await this.handleCallbackQuery(cb)
      return
    }
    if (update.message) {
      const msg = update.message
      const fromId = String(msg.from?.id ?? '')
      const chatId = String(msg.chat?.id ?? '')
      if (fromId !== this.allowedUserId || chatId !== this.allowedUserId) return
      await this.handleMessage(msg)
    }
  }

  async handleCallbackQuery(cb) {
    const data = String(cb.data || '')
    if (data.startsWith('ans:')) {
      const [, threadIdStr, idxStr] = data.split(':')
      const threadId = Number(threadIdStr)
      const idx = Number(idxStr)
      const thread = this.db.getThread(threadId)
      if (!thread) {
        await this.api('answerCallbackQuery', { callback_query_id: cb.id, text: 'Thread not found.' })
        return
      }
      if (thread.status !== 'open') {
        await this.api('answerCallbackQuery', { callback_query_id: cb.id, text: `Already ${thread.status}.` })
        return
      }
      const option = thread.options?.[idx]
      if (!option) {
        await this.api('answerCallbackQuery', { callback_query_id: cb.id, text: 'Invalid option.' })
        return
      }
      await this.api('answerCallbackQuery', {
        callback_query_id: cb.id,
        text: `Selected: ${String(option.label).slice(0, 120)}`,
      })
      await this.handlers.submitThreadReply(threadId, {
        selected: option.label,
        text: option.label,
        source: 'telegram',
      })
      return
    }

    if (data.startsWith('tgt:')) {
      const target = data.slice(4)
      await this.handlers.updateSettings({ steering_target: target })
      await this.api('answerCallbackQuery', {
        callback_query_id: cb.id,
        text: `Steering target set to ${target}`,
      })
      await this.sendText(`🎯 Steering target updated to <code>${escapeHtml(target)}</code>.`)
    }
  }

  async handleMessage(msg) {
    const text = (msg.text || msg.caption || '').trim()
    if (!text) return

    if (text.startsWith('/')) {
      await this.handleCommand(msg, text)
      return
    }

    if (msg.reply_to_message?.message_id) {
      const threadId = this.db.findThreadIdByTelegramMessageId(msg.reply_to_message.message_id)
      if (threadId) {
        const result = await this.handlers.submitThreadReply(threadId, {
          text,
          source: 'telegram',
        })
        const delivery = result.deliveredToDsh
          ? 'delivered to DSH session'
          : (result.wokeWaiter ? 'unblocked waiting agent' : 'recorded')
        await this.sendText(`✅ Reply on <b>[R-${threadId}]</b> (${escapeHtml(delivery)}).`, msg.message_id)
        return
      }
    }

    const result = await this.handlers.sendDirectMessage({
      text,
      channel: 'telegram',
    })
    if (result.delivered) {
      await this.sendText(
        `💬 Sent to <b>${escapeHtml(result.targetLabel)}</b> (<code>${escapeHtml(result.sessionId.slice(0, 16))}</code>).`,
        msg.message_id,
      )
    } else {
      await this.sendText(
        `⚠️ Saved in Web Inbox, but DSH delivery failed: <code>${escapeHtml(result.error || 'No target session')}</code>`,
        msg.message_id,
      )
    }
  }

  async handleCommand(msg, rawText) {
    const [rawCmd, ...rest] = rawText.split(/\s+/)
    const cmd = rawCmd.split('@')[0].toLowerCase()
    const argText = rest.join(' ').trim()

    switch (cmd) {
      case '/start':
      case '/help': {
        await this.sendText([
          '<b>DSH Relay</b> — Autonomous Research Bridge',
          '',
          '<b>Commands:</b>',
          '/status — DSH sessions, open decisions, pause state, quota',
          '/pending — List open decisions with quick IDs',
          '/sessions — Recent DSH sessions',
          '/reply &lt;id&gt; &lt;answer&gt; — Answer a thread (e.g. /reply 12 approve)',
          '/pause [reason] — Signal research loop to pause before next cycle',
          '/resume — Clear pause flag',
          '/target [active|session:&lt;id&gt;|preset:&lt;name&gt;] — Set default chat target',
          '/quiet &lt;HH:MM-HH:MM|off&gt; — Set quiet hours (normal pings muted)',
          '',
          '<i>Tip: Swipe-reply to any decision/digest to reply directly to that session, or send any plain message to steer the current target.</i>',
        ].join('\n'), msg.message_id)
        return
      }

      case '/status': {
        const settings = this.db.getSettings()
        const pending = this.db.getPendingCount()
        const dshHealth = await this.dsh.health()
        const quota = readQuotaSummary(this.config.quotaLogPath)
        const lines = [
          '<b>DSH Relay Status</b>',
          `• DSH Host: ${dshHealth.reachable ? `🟢 Online (${dshHealth.runningCount} running / ${dshHealth.sessionCount} listed)` : `🔴 Unreachable (${escapeHtml(dshHealth.error || 'down')})`}`,
          `• Open decisions: <b>${pending}</b>`,
          `• Loop state: ${settings.loop_paused ? `⏸ Paused${settings.pause_reason ? ` (${escapeHtml(settings.pause_reason)})` : ''}` : '▶️ Running'}`,
          `• Steering target: <code>${escapeHtml(settings.steering_target)}</code>`,
          `• Quiet hours: <code>${escapeHtml(settings.quiet_hours || 'off')}</code> (${escapeHtml(this.config.timeZone)})`,
          ...(quota ? [`• Quota: <code>${escapeHtml(quota)}</code>`] : []),
          `• Web Inbox: <a href="${escapeHtml(this.config.relayPublicUrl)}">${escapeHtml(this.config.relayPublicUrl)}</a>`,
        ]
        await this.sendText(lines.join('\n'), msg.message_id)
        return
      }

      case '/pending': {
        const open = this.db.listThreads({ status: 'open', kind: 'question', limit: 15 })
        if (open.length === 0) {
          await this.sendText('✅ No pending decisions.', msg.message_id)
          return
        }
        const lines = open.map((t) => {
          const rec = t.recommendation ? ` (Rec: ${escapeHtml(truncateText(t.recommendation, 80).text)})` : ''
          return `• <b>[${escapeHtml(t.short_id)}]</b> ${escapeHtml(t.title)}${rec}`
        })
        await this.sendText(
          `<b>Open Decisions (${open.length})</b>\n\n${lines.join('\n')}\n\n<i>Reply with /reply &lt;id&gt; &lt;text&gt;</i>`,
          msg.message_id,
        )
        return
      }

      case '/sessions': {
        try {
          const sessions = await this.dsh.listSessions(10)
          if (sessions.length === 0) {
            await this.sendText('No DSH sessions found.', msg.message_id)
            return
          }
          const lines = sessions.map((s) => {
            const state = s.running ? '🟢' : '⚪'
            const label = s.title ? ` — ${escapeHtml(truncateText(s.title, 45).text)}` : ''
            return `${state} <b>${escapeHtml(s.preset)}</b> <code>${escapeHtml(s.sessionId)}</code>${label}`
          })
          await this.sendText(`<b>Recent DSH Sessions</b>\n\n${lines.join('\n')}`, msg.message_id)
        } catch (err) {
          await this.sendText(`🔴 Could not list DSH sessions: <code>${escapeHtml(err.message)}</code>`, msg.message_id)
        }
        return
      }

      case '/pause': {
        await this.handlers.updateSettings({
          loop_paused: true,
          pause_reason: argText || 'Paused from Telegram',
        })
        await this.sendText(`⏸ Loop pause requested${argText ? `: <i>${escapeHtml(argText)}</i>` : '.'}`, msg.message_id)
        return
      }

      case '/resume': {
        await this.handlers.updateSettings({ loop_paused: false, pause_reason: '' })
        await this.sendText('▶️ Loop pause cleared.', msg.message_id)
        return
      }

      case '/reply': {
        const match = argText.match(/^R?-?(\d+)\s+([\s\S]+)$/i)
        if (!match) {
          await this.sendText('Usage: <code>/reply &lt;id&gt; &lt;answer text&gt;</code>', msg.message_id)
          return
        }
        const threadId = Number(match[1])
        const answer = match[2].trim()
        const thread = this.db.getThread(threadId)
        if (!thread) {
          await this.sendText(`Thread R-${threadId} not found.`, msg.message_id)
          return
        }
        const result = await this.handlers.submitThreadReply(threadId, {
          text: answer,
          source: 'telegram',
        })
        const delivery = result.deliveredToDsh
          ? 'delivered to DSH session'
          : (result.wokeWaiter ? 'unblocked waiting agent' : 'recorded')
        await this.sendText(`✅ Reply sent to <b>[R-${threadId}]</b> (${escapeHtml(delivery)}).`, msg.message_id)
        return
      }

      case '/target': {
        if (!argText) {
          const settings = this.db.getSettings()
          let buttons = [[{ text: 'Active DSH session (default)', callback_data: 'tgt:active' }]]
          try {
            const sessions = await this.dsh.listSessions(5)
            for (const s of sessions) {
              const targetVal = `session:${s.sessionId}`
              if (targetVal.length <= 60) {
                buttons.push([{
                  text: `${s.running ? '🟢 ' : ''}${s.preset} (${s.sessionId.slice(0, 14)})`,
                  callback_data: `tgt:${targetVal}`,
                }])
              }
            }
          } catch {
            // ignore if DSH unreachable
          }
          await this.sendText(
            `Current steering target: <code>${escapeHtml(settings.steering_target)}</code>\nPick a target or run <code>/target active|session:&lt;id&gt;|preset:&lt;name&gt;</code>.`,
            msg.message_id,
            { reply_markup: { inline_keyboard: buttons } },
          )
          return
        }
        await this.handlers.updateSettings({ steering_target: argText })
        await this.sendText(`🎯 Steering target set to <code>${escapeHtml(argText)}</code>.`, msg.message_id)
        return
      }

      case '/quiet': {
        if (!argText) {
          const settings = this.db.getSettings()
          await this.sendText(
            `Quiet hours: <code>${escapeHtml(settings.quiet_hours || 'off')}</code>\nSet with <code>/quiet 23:00-07:00</code> or <code>/quiet off</code>.`,
            msg.message_id,
          )
          return
        }
        const value = argText.toLowerCase() === 'off' ? '' : argText
        if (value && !/^\d{1,2}:\d{2}\s*-\s*\d{1,2}:\d{2}$/.test(value)) {
          await this.sendText('Invalid format. Use <code>/quiet 23:00-07:00</code> or <code>/quiet off</code>.', msg.message_id)
          return
        }
        await this.handlers.updateSettings({ quiet_hours: value })
        await this.sendText(`🌙 Quiet hours set to <code>${escapeHtml(value || 'off')}</code>.`, msg.message_id)
        return
      }

      default:
        await this.sendText('Unknown command. Send /help to see available commands.', msg.message_id)
    }
  }
}
