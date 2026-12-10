#!/usr/bin/env node
import { readFileSync } from 'node:fs'

const BASE = (process.env.DSH_RELAY_URL ?? 'http://127.0.0.1:3095').replace(/\/+$/, '')

function fail(message, code = 1) {
  console.error(`dsh-relay: ${message}`)
  process.exit(code)
}

function readSpec(val) {
  if (!val) return ''
  if (val === '@-') return readFileSync(0, 'utf8')
  if (val.startsWith('@')) return readFileSync(val.slice(1), 'utf8')
  return val
}

function parseFlags(argv) {
  const flags = {}
  const positionals = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      positionals.push(arg)
      continue
    }
    const key = arg.slice(2)
    if (key === 'blocking' || key === 'silent' || key === 'ping' || key === 'check-paused' || key === 'json') {
      flags[key] = true
      continue
    }
    const next = argv[i + 1]
    if (next === undefined) fail(`missing value for --${key}`)
    i += 1
    if (key === 'option') {
      flags.option = flags.option ?? []
      flags.option.push(next)
    } else {
      flags[key] = next
    }
  }
  return { flags, positionals }
}

async function req(method, path, body = undefined, timeoutMs = 15_000) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    fail(`${method} ${path} failed (${res.status}): ${data.error || 'unknown error'}`)
  }
  return data
}

function printHelp() {
  console.log(`dsh-relay CLI — talk to DSH Relay (${BASE})

Usage:
  dsh-relay.mjs status [--check-paused] [--json]
  dsh-relay.mjs notify --title <t> --body <text|@file|@-> [--category digest|milestone|alert|info] [--seat <name>] [--session <id>] [--silent|--ping]
  dsh-relay.mjs ask --title <t> --question <q|@file> --recommendation <r> [--option "Label|Description" ...] [--blocking] [--timeout <sec>] [--urgency normal|high] [--seat <name>] [--session <id>]
  dsh-relay.mjs pause [reason]
  dsh-relay.mjs resume
`)
}

const [command, ...rest] = process.argv.slice(2)
if (!command || command === '-h' || command === '--help') {
  printHelp()
  process.exit(0)
}

const { flags, positionals } = parseFlags(rest)
const defaultSession = flags.session ?? process.env.DSH_SESSION_ID ?? null

switch (command) {
  case 'status': {
    const health = await req('GET', '/api/health')
    if (flags.json) {
      console.log(JSON.stringify(health, null, 2))
    } else {
      console.log(
        `status=${health.status} paused=${health.settings.loop_paused} pending=${health.pending_count} `
        + `target=${health.settings.steering_target} dsh=${health.dsh.reachable ? 'up' : 'down'} `
        + `telegram=${health.telegram.configured ? (health.telegram.polling ? 'polling' : 'configured') : 'unconfigured'}`,
      )
    }
    if (flags['check-paused'] && health.settings.loop_paused) {
      process.exit(2)
    }
    break
  }

  case 'notify': {
    const category = flags.category || 'info'
    const title = flags.title || 'Agent Update'
    const body = readSpec(flags.body)
    if (!body) fail('notify requires --body <text|@file|@->')
    const silent = flags.ping ? false : (flags.silent ? true : (category === 'digest' || category === 'milestone' || category === 'info'))
    const created = await req('POST', '/api/threads', {
      kind: category,
      source: 'agent',
      seat: flags.seat || null,
      session_id: defaultSession,
      title,
      body,
      urgency: category === 'alert' ? 'high' : 'normal',
      silent,
    })
    console.log(JSON.stringify({ id: created.thread.id, short_id: created.short_id, status: created.thread.status }))
    break
  }

  case 'ask': {
    const title = flags.title || 'Decision Needed'
    const question = readSpec(flags.question || flags.body)
    const recommendation = flags.recommendation || ''
    if (!question) fail('ask requires --question <text|@file>')
    if (!recommendation) fail('ask requires --recommendation <text>')
    const options = (flags.option || []).map((raw) => {
      const idx = raw.indexOf('|')
      if (idx === -1) return { label: raw.trim() }
      return { label: raw.slice(0, idx).trim(), description: raw.slice(idx + 1).trim() }
    })
    const blocking = Boolean(flags.blocking)
    const created = await req('POST', '/api/threads', {
      kind: 'question',
      source: 'agent',
      seat: flags.seat || null,
      session_id: defaultSession,
      title,
      body: question,
      recommendation,
      options,
      blocking,
      urgency: flags.urgency === 'high' ? 'high' : 'normal',
      silent: false,
    })
    if (!blocking) {
      console.log(JSON.stringify({ id: created.thread.id, short_id: created.short_id, status: 'open' }))
      break
    }
    const timeoutSec = Number(flags.timeout || 1800)
    const timeoutMs = Math.max(1000, timeoutSec * 1000)
    const waited = await req('GET', `/api/threads/${created.thread.id}/wait?timeoutMs=${timeoutMs}`, undefined, timeoutMs + 10_000)
    console.log(JSON.stringify({
      id: created.thread.id,
      short_id: created.short_id,
      status: waited.status,
      selected: waited.selected ?? null,
      answer: waited.text ?? null,
      source: waited.source ?? null,
    }))
    if (waited.status === 'timeout') process.exit(3)
    break
  }

  case 'pause': {
    const reason = positionals.join(' ').trim() || 'Paused via CLI'
    const updated = await req('POST', '/api/settings', { loop_paused: true, pause_reason: reason })
    console.log(JSON.stringify(updated.settings))
    break
  }

  case 'resume': {
    const updated = await req('POST', '/api/settings', { loop_paused: false, pause_reason: '' })
    console.log(JSON.stringify(updated.settings))
    break
  }

  default:
    fail(`unknown command: ${command}`)
}
