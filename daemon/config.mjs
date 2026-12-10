import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_CONFIG_PATH = path.join(os.homedir(), '.config', 'dsh-relay', 'config.env')

export function parseEnvFile(text) {
  const result = {}
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eqIdx = line.indexOf('=')
    if (eqIdx <= 0) continue
    const key = line.slice(0, eqIdx).trim()
    let value = line.slice(eqIdx + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1)
    }
    result[key] = value
  }
  return result
}

export function loadConfig(overrides = {}) {
  const configFile = overrides.configFile ?? process.env.DSH_RELAY_CONFIG ?? DEFAULT_CONFIG_PATH
  const fileEnv = existsSync(configFile) ? parseEnvFile(readFileSync(configFile, 'utf8')) : {}
  const get = (key, fallback = '') => {
    if (overrides[key] !== undefined) return String(overrides[key])
    if (process.env[key] !== undefined && process.env[key] !== '') return process.env[key]
    if (fileEnv[key] !== undefined && fileEnv[key] !== '') return fileEnv[key]
    return fallback
  }

  const home = os.homedir()
  const dataDir = overrides.dataDir ?? get('DSH_RELAY_DATA_DIR', path.join(home, '.local', 'share', 'dsh-relay'))
  const dbPath = overrides.dbPath ?? get('DSH_RELAY_DB', path.join(dataDir, 'relay.sqlite'))

  return {
    configFile,
    host: overrides.host ?? get('RELAY_HOST', '127.0.0.1'),
    port: Number(overrides.port ?? get('RELAY_PORT', '3095')),
    dataDir,
    dbPath,
    dshWebBase: overrides.dshWebBase ?? get('DSH_WEB_BASE', 'http://127.0.0.1:3080'),
    dshTokenFile: overrides.dshTokenFile ?? get('DSH_TOKEN_FILE', path.join(home, '.dsh', 'web-launch-token')),
    dshPublicUrl: overrides.dshPublicUrl ?? get('DSH_PUBLIC_URL', 'http://127.0.0.1:3080'),
    relayPublicUrl: overrides.relayPublicUrl ?? get('RELAY_PUBLIC_URL', 'http://127.0.0.1:3095'),
    telegramBotToken: overrides.telegramBotToken ?? get('TELEGRAM_BOT_TOKEN', ''),
    telegramAllowedUserId: overrides.telegramAllowedUserId ?? get('TELEGRAM_ALLOWED_USER_ID', ''),
    quotaLogPath: overrides.quotaLogPath ?? get('QUOTA_LOG_PATH', path.join(home, 'ai', 'quota', 'log', 'last-run.txt')),
    timeZone: overrides.timeZone ?? get('RELAY_TIMEZONE', 'Europe/Oslo'),
  }
}

export function saveTelegramCredentials(configFile, botToken, allowedUserId) {
  const dir = path.dirname(configFile)
  mkdirSync(dir, { recursive: true })
  const existing = existsSync(configFile) ? readFileSync(configFile, 'utf8') : ''
  const parsed = parseEnvFile(existing)
  parsed.TELEGRAM_BOT_TOKEN = String(botToken ?? '').trim()
  parsed.TELEGRAM_ALLOWED_USER_ID = String(allowedUserId ?? '').trim()

  const defaults = {
    RELAY_HOST: '127.0.0.1',
    RELAY_PORT: '3095',
    DSH_WEB_BASE: 'http://127.0.0.1:3080',
    DSH_PUBLIC_URL: 'http://127.0.0.1:3080',
    RELAY_PUBLIC_URL: 'http://127.0.0.1:3095',
  }
  const merged = { ...defaults, ...parsed }
  const lines = [
    '# DSH Relay configuration (dedicated Telegram bot — do not share with other bots)',
    ...Object.entries(merged).map(([k, v]) => `${k}=${formatEnvValue(v)}`),
    '',
  ]
  writeFileSync(configFile, lines.join('\n'), { mode: 0o600 })
  try {
    chmodSync(configFile, 0o600)
  } catch {
    // ignore on filesystems without chmod support
  }
}

function formatEnvValue(val) {
  const s = String(val ?? '')
  if (s === '') return ''
  if (/[\s#'"\\]/.test(s)) {
    return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
  }
  return s
}
