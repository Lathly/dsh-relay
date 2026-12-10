const state = {
  activeTab: 'decisions',
  health: null,
  threads: [],
  sessions: [],
  presets: [],
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function renderInlineMarkdown(escaped) {
  return escaped
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
}

function renderMarkdown(raw) {
  const escaped = escapeHtml(raw || '')
  const segments = escaped.split(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g)
  let html = ''
  for (let i = 0; i < segments.length; i += 3) {
    const textPart = segments[i] || ''
    const lines = textPart.split(/\r?\n/)
    let inList = false
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) {
        if (inList) {
          html += '</ul>'
          inList = false
        }
        continue
      }
      const hMatch = trimmed.match(/^(#{1,3})\s+(.+)$/)
      if (hMatch) {
        if (inList) {
          html += '</ul>'
          inList = false
        }
        const level = hMatch[1].length
        html += `<h${level}>${renderInlineMarkdown(hMatch[2])}</h${level}>`
        continue
      }
      const liMatch = trimmed.match(/^[-*]\s+(.+)$/)
      if (liMatch) {
        if (!inList) {
          html += '<ul>'
          inList = true
        }
        html += `<li>${renderInlineMarkdown(liMatch[1])}</li>`
        continue
      }
      if (inList) {
        html += '</ul>'
        inList = false
      }
      html += `<p>${renderInlineMarkdown(line)}</p>`
    }
    if (inList) html += '</ul>'

    if (i + 2 < segments.length) {
      const codeBody = segments[i + 2] || ''
      html += `<pre><code>${codeBody}</code></pre>`
    }
  }
  return html || '<p></p>'
}

function formatTime(ms) {
  if (!ms) return ''
  return new Date(ms).toLocaleString('en-GB', {
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function showToast(message) {
  const el = document.getElementById('toast')
  el.textContent = message
  el.classList.remove('hidden')
  clearTimeout(showToast._timer)
  showToast._timer = setTimeout(() => el.classList.add('hidden'), 3200)
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'content-type': 'application/json' },
    ...opts,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
  return data
}

function switchTab(tabName) {
  state.activeTab = tabName
  for (const btn of document.querySelectorAll('.tab')) {
    btn.classList.toggle('active', btn.dataset.tab === tabName)
  }
  for (const panel of document.querySelectorAll('.tab-panel')) {
    panel.classList.toggle('active', panel.id === `tab-${tabName}`)
  }
  if (tabName === 'sessions') {
    refreshSessions().catch(() => {})
  }
}

function renderHeader() {
  const h = state.health
  if (!h) return

  const dshPill = document.getElementById('dsh-pill')
  if (h.dsh?.reachable) {
    dshPill.className = 'pill pill-ok'
    dshPill.textContent = `DSH: ${h.dsh.runningCount ?? 0} running`
  } else {
    dshPill.className = 'pill pill-err'
    dshPill.textContent = 'DSH: offline'
  }

  const tgPill = document.getElementById('tg-pill')
  if (h.telegram?.configured && !h.telegram?.lastError) {
    tgPill.className = 'pill pill-ok'
    tgPill.textContent = h.telegram.botUsername ? `TG: @${h.telegram.botUsername}` : 'TG: connected'
  } else if (h.telegram?.configured && h.telegram?.lastError) {
    tgPill.className = 'pill pill-err'
    tgPill.textContent = 'TG: error'
  } else {
    tgPill.className = 'pill pill-warn'
    tgPill.textContent = 'TG: setup needed'
  }

  const pauseBtn = document.getElementById('pause-btn')
  if (h.settings?.loop_paused) {
    pauseBtn.className = 'btn btn-warn'
    pauseBtn.textContent = 'Resume Loop'
  } else {
    pauseBtn.className = 'btn btn-secondary'
    pauseBtn.textContent = 'Pause Loop'
  }

  if (h.dsh_public_url) {
    document.getElementById('dsh-link').href = h.dsh_public_url
  }

  const quotaEl = document.getElementById('quota-banner')
  if (h.quota_summary) {
    quotaEl.textContent = `Quota: ${h.quota_summary}`
    quotaEl.classList.remove('hidden')
  } else {
    quotaEl.classList.add('hidden')
  }

  const badge = document.getElementById('badge-decisions')
  const openCount = state.threads.filter((t) => t.kind === 'question' && t.status === 'open').length
  badge.textContent = String(openCount)
  badge.classList.toggle('hidden', openCount === 0)

  renderSteeringSelect()
  renderSettingsPanel()
}

function renderSteeringSelect() {
  const select = document.getElementById('steering-select')
  const current = state.health?.settings?.steering_target || 'active'
  const options = [
    { value: 'active', label: 'Active DSH session (auto)' },
  ]
  for (const p of state.presets) {
    const id = typeof p === 'string' ? p : (p.id || p.name)
    if (id) options.push({ value: `preset:${id}`, label: `Preset: ${id}` })
  }
  for (const s of state.sessions.slice(0, 10)) {
    const runMark = s.running ? '[LIVE] ' : ''
    options.push({
      value: `session:${s.sessionId}`,
      label: `${runMark}${s.preset} (${s.sessionId.slice(0, 12)})`,
    })
  }
  if (!options.some((o) => o.value === current)) {
    options.push({ value: current, label: current })
  }
  select.innerHTML = options
    .map((o) => `<option value="${escapeHtml(o.value)}">${escapeHtml(o.label)}</option>`)
    .join('')
  select.value = current
  document.getElementById('chat-target-label').textContent = current
}

function createThreadCard(thread) {
  const isOpenQuestion = thread.kind === 'question' && thread.status === 'open'
  const card = document.createElement('article')
  card.id = `thread-${thread.id}`
  card.className = [
    'thread-card',
    isOpenQuestion ? 'needs-decision' : '',
    thread.urgency === 'high' && isOpenQuestion ? 'urgent' : '',
  ].filter(Boolean).join(' ')

  const statusTag = thread.status === 'answered' || thread.status === 'resolved'
    ? `<span class="tag tag-${escapeHtml(thread.status)}">${escapeHtml(thread.status)}</span>`
    : ''
  const blockingTag = thread.blocking && isOpenQuestion
    ? '<span class="tag tag-alert">Blocking</span>'
    : ''
  const seatHtml = thread.seat ? `<span class="seat-label">${escapeHtml(thread.seat)}</span>` : ''
  const sessionHtml = thread.session_id
    ? `<code>${escapeHtml(thread.session_id.slice(0, 14))}</code>`
    : ''

  let optionsHtml = ''
  if (isOpenQuestion && Array.isArray(thread.options) && thread.options.length > 0) {
    optionsHtml = `<div class="options-grid">${thread.options.map((opt, idx) => {
      const isRec = /\(recommended\)/i.test(opt.label) || idx === 0
      return `
        <button class="option-btn ${isRec ? 'recommended' : ''}" data-opt-idx="${idx}" type="button">
          <span class="option-label">${escapeHtml(opt.label)}</span>
          ${opt.description ? `<span class="option-desc">${escapeHtml(opt.description)}</span>` : ''}
        </button>
      `
    }).join('')}</div>`
  }

  let answerHtml = ''
  if (thread.status === 'answered' || thread.status === 'resolved') {
    const ans = thread.answer_selected || thread.answer_text || 'Resolved'
    const extra = thread.answer_selected && thread.answer_text && thread.answer_selected !== thread.answer_text
      ? ` — ${thread.answer_text}`
      : ''
    answerHtml = `
      <div class="answer-banner">
        <strong>${escapeHtml(thread.status === 'resolved' ? 'Resolved' : 'Answered')}</strong>
        via <code>${escapeHtml(thread.answer_source || 'web')}</code>:
        ${escapeHtml(ans)}${escapeHtml(extra)}
      </div>
    `
  }

  const replyPlaceholder = isOpenQuestion
    ? 'Type a custom answer or clarification...'
    : 'Send a follow-up message to this session...'

  card.innerHTML = `
    <div class="card-meta">
      <div class="meta-left">
        <span class="tag tag-id">${escapeHtml(thread.short_id)}</span>
        <span class="tag tag-${escapeHtml(thread.kind)}">${escapeHtml(thread.kind)}</span>
        ${statusTag}
        ${blockingTag}
        ${seatHtml}
        ${sessionHtml}
      </div>
      <span class="time-label">${escapeHtml(formatTime(thread.updated_at || thread.created_at))}</span>
    </div>
    <h3 class="card-title">${escapeHtml(thread.title)}</h3>
    <div class="md-body">${renderMarkdown(thread.body)}</div>
    ${thread.recommendation ? `<div class="recommendation-box"><strong>Recommendation:</strong> ${escapeHtml(thread.recommendation)}</div>` : ''}
    ${optionsHtml}
    ${answerHtml}
    <form class="reply-form">
      <input type="text" placeholder="${escapeHtml(replyPlaceholder)}">
      <button class="btn btn-primary" type="submit">${isOpenQuestion ? 'Send Answer' : 'Follow Up'}</button>
    </form>
  `

  for (const btn of card.querySelectorAll('.option-btn')) {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.dataset.optIdx)
      const opt = thread.options[idx]
      if (!opt) return
      btn.disabled = true
      try {
        await api(`/api/threads/${thread.id}/reply`, {
          method: 'POST',
          body: JSON.stringify({ selected: opt.label, text: opt.label, source: 'web' }),
        })
        showToast(`Sent "${opt.label}" to ${thread.short_id}`)
        await refreshAll()
      } catch (err) {
        showToast(err.message)
        btn.disabled = false
      }
    })
  }

  const form = card.querySelector('.reply-form')
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault()
    const input = form.querySelector('input')
    const val = input.value.trim()
    if (!val) return
    const submitBtn = form.querySelector('button')
    submitBtn.disabled = true
    try {
      await api(`/api/threads/${thread.id}/reply`, {
        method: 'POST',
        body: JSON.stringify({ text: val, source: 'web' }),
      })
      input.value = ''
      showToast(`Reply sent to ${thread.short_id}`)
      await refreshAll()
    } catch (err) {
      showToast(err.message)
    } finally {
      submitBtn.disabled = false
    }
  })

  return card
}

function renderThreadTab(panelId, list, emptyMessage) {
  const panel = document.getElementById(panelId)
  if (list.length === 0) {
    panel.innerHTML = `<div class="empty-state">${escapeHtml(emptyMessage)}</div>`
    return
  }
  const wrap = document.createElement('div')
  wrap.className = 'card-list'
  for (const thread of list) {
    wrap.appendChild(createThreadCard(thread))
  }
  panel.innerHTML = ''
  panel.appendChild(wrap)
}

function renderChatTab() {
  const history = document.getElementById('chat-history')
  const chats = state.threads
    .filter((t) => t.kind === 'chat')
    .slice()
    .reverse()
  if (chats.length === 0) {
    history.innerHTML = '<div class="empty-state">No direct steering messages yet. Send one below to talk to your active DSH seat or Leader agent.</div>'
    return
  }
  history.innerHTML = chats.map((t) => `
    <div class="chat-bubble">
      <div class="card-meta">
        <div class="meta-left">
          <span class="tag tag-id">${escapeHtml(t.short_id)}</span>
          <span class="seat-label">${escapeHtml(t.seat || 'DSH')}</span>
          ${t.session_id ? `<code>${escapeHtml(t.session_id.slice(0, 14))}</code>` : ''}
        </div>
        <span class="time-label">${escapeHtml(formatTime(t.created_at))}</span>
      </div>
      <div class="md-body">${renderMarkdown(t.body)}</div>
    </div>
  `).join('')
  history.scrollTop = history.scrollHeight
}

function renderSessionsTab() {
  const panel = document.getElementById('tab-sessions')
  if (!state.sessions || state.sessions.length === 0) {
    panel.innerHTML = '<div class="empty-state">No DSH sessions visible (or DSH web host is offline).</div>'
    return
  }
  const wrap = document.createElement('div')
  wrap.className = 'card-list'
  for (const s of state.sessions) {
    const card = document.createElement('div')
    card.className = 'panel-card'
    card.innerHTML = `
      <div class="card-meta">
        <div class="meta-left">
          <span class="pill ${s.running ? 'pill-ok' : 'pill-muted'}">${s.running ? 'Running' : 'Idle'}</span>
          <strong>${escapeHtml(s.preset || 'default')}</strong>
          <code>${escapeHtml(s.sessionId)}</code>
        </div>
        <span class="time-label">${escapeHtml(formatTime(s.updatedAt))}</span>
      </div>
      <div>${escapeHtml(s.title || '(untitled session)')}</div>
      <div class="muted" style="margin-top:4px;"><code>${escapeHtml(s.cwd || '')}</code></div>
      <div class="row-actions" style="margin-top:10px;">
        <button class="btn steer-btn" type="button">Steer this session</button>
      </div>
    `
    card.querySelector('.steer-btn').addEventListener('click', async () => {
      await api('/api/settings', {
        method: 'POST',
        body: JSON.stringify({ steering_target: `session:${s.sessionId}` }),
      })
      showToast(`Steering target set to ${s.preset} (${s.sessionId.slice(0, 12)})`)
      await refreshAll()
      switchTab('chat')
    })
    wrap.appendChild(card)
  }
  panel.innerHTML = ''
  panel.appendChild(wrap)
}

function renderSettingsPanel() {
  const settings = state.health?.settings
  const tg = state.health?.telegram
  if (settings && document.activeElement?.id !== 'setting-target-input') {
    document.getElementById('setting-target-input').value = settings.steering_target || 'active'
  }
  if (settings && document.activeElement?.id !== 'setting-quiet-input') {
    document.getElementById('setting-quiet-input').value = settings.quiet_hours || ''
  }
  if (settings && document.activeElement?.id !== 'setting-pause-reason') {
    document.getElementById('setting-pause-reason').value = settings.pause_reason || ''
  }
  if (tg) {
    const box = document.getElementById('tg-status-box')
    box.innerHTML = [
      `Configured: <strong>${tg.configured ? 'Yes' : 'No'}</strong>`,
      `Polling: <strong>${tg.polling ? 'Active' : 'Stopped'}</strong>`,
      tg.botUsername ? `Bot: <code>@${escapeHtml(tg.botUsername)}</code>` : '',
      tg.lastError ? `Last error: <code>${escapeHtml(tg.lastError)}</code>` : '',
    ].filter(Boolean).join(' · ')
  }
}

function renderAll() {
  renderHeader()
  const openQuestions = state.threads.filter((t) => t.kind === 'question' && t.status === 'open')
  const digests = state.threads.filter((t) => t.kind === 'digest' || t.kind === 'milestone')
  renderThreadTab('tab-decisions', openQuestions, 'No pending decisions right now. Your agents are running autonomously.')
  renderThreadTab('tab-feed', state.threads, 'No relay activity yet.')
  renderThreadTab('tab-digests', digests, 'No cycle digests or milestones received yet.')
  renderChatTab()
  renderSessionsTab()
}

async function refreshSessions() {
  const data = await api('/api/sessions')
  state.sessions = data.sessions || []
  state.presets = data.presets || []
  renderSteeringSelect()
  renderSessionsTab()
}

async function refreshAll() {
  const [health, threadData] = await Promise.all([
    api('/api/health'),
    api('/api/threads?limit=150'),
  ])
  state.health = health
  state.threads = threadData.threads || []
  renderAll()
}

function connectSse() {
  const dot = document.getElementById('sse-dot')
  const es = new EventSource('/api/events')
  es.addEventListener('connected', () => {
    dot.className = 'status-dot online'
  })
  es.addEventListener('thread.created', () => refreshAll().catch(() => {}))
  es.addEventListener('thread.updated', () => refreshAll().catch(() => {}))
  es.addEventListener('settings.updated', () => refreshAll().catch(() => {}))
  es.addEventListener('heartbeat', () => {
    dot.className = 'status-dot online'
  })
  es.onerror = () => {
    dot.className = 'status-dot offline'
  }
}

document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab))
})

document.getElementById('pause-btn').addEventListener('click', async () => {
  const paused = Boolean(state.health?.settings?.loop_paused)
  await api('/api/settings', {
    method: 'POST',
    body: JSON.stringify({
      loop_paused: !paused,
      pause_reason: !paused ? (document.getElementById('setting-pause-reason').value.trim() || 'Paused from Web Inbox') : '',
    }),
  })
  showToast(!paused ? 'Loop pause requested' : 'Loop resumed')
  await refreshAll()
})

document.getElementById('steering-select').addEventListener('change', async (ev) => {
  await api('/api/settings', {
    method: 'POST',
    body: JSON.stringify({ steering_target: ev.target.value }),
  })
  showToast(`Steering target updated to ${ev.target.value}`)
  await refreshAll()
})

document.getElementById('chat-form').addEventListener('submit', async (ev) => {
  ev.preventDefault()
  const input = document.getElementById('chat-input')
  const text = input.value.trim()
  if (!text) return
  input.value = ''
  const res = await api('/api/chat', {
    method: 'POST',
    body: JSON.stringify({ text, channel: 'web' }),
  })
  showToast(res.delivered ? `Delivered to ${res.targetLabel}` : `Saved (${res.error || 'DSH offline'})`)
  await refreshAll()
})

document.getElementById('save-settings-btn').addEventListener('click', async () => {
  const feedback = document.getElementById('settings-feedback')
  try {
    await api('/api/settings', {
      method: 'POST',
      body: JSON.stringify({
        steering_target: document.getElementById('setting-target-input').value.trim() || 'active',
        quiet_hours: document.getElementById('setting-quiet-input').value.trim(),
        pause_reason: document.getElementById('setting-pause-reason').value.trim(),
      }),
    })
    feedback.textContent = 'Saved!'
    await refreshAll()
  } catch (err) {
    feedback.textContent = err.message
  }
})

document.getElementById('save-tg-btn').addEventListener('click', async () => {
  const feedback = document.getElementById('tg-feedback')
  const token = document.getElementById('tg-token-input').value.trim()
  const userId = document.getElementById('tg-userid-input').value.trim()
  try {
    const res = await api('/api/telegram/config', {
      method: 'POST',
      body: JSON.stringify({ bot_token: token, allowed_user_id: userId }),
    })
    feedback.textContent = res.telegram?.botUsername
      ? `Connected @${res.telegram.botUsername}`
      : 'Saved'
    document.getElementById('tg-token-input').value = ''
    await refreshAll()
  } catch (err) {
    feedback.textContent = err.message
  }
})

refreshAll()
  .then(() => refreshSessions())
  .then(() => {
    if (window.location.hash.startsWith('#thread-')) {
      switchTab('feed')
      const target = document.querySelector(window.location.hash)
      if (target) target.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
  })
  .catch(() => {})

connectSse()
