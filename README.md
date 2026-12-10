# DSH Relay

A decoupled two-way communication hub (**Telegram Bot + Tailnet Web Inbox**) and native DSH plugin (`@lathly/dsh-relay`) for long-running autonomous DSH agent loops.

Everything — UI, bot commands, tool schemas, logs, and agent guidance — is in English.

## What It Does

1. **Separates decisions & alerts from noisy DSH transcripts:**
   - Agents send compact cycle **digests** silently (`relay_notify`) and escalate blockers or crashes with a clear **recommendation** (`relay_ask`).
   - Built-in DSH hook automatically mirrors `ask_user_question` prompts to Telegram & the Web Inbox so agents never stall unobserved when your browser tab is closed — whichever UI answers first wins.
   - Automatic fatal-turn error alerts notify you immediately if an unattended loop stalls after failover exhaustion.
2. **Two-way steering (Leader-Agent Ready):**
   - Tap an inline Telegram button or swipe-reply to any card (`[R-12]`) to route your decision directly back to the originating DSH session.
   - Send plain messages in Telegram or **Direct Chat** in the Web Inbox to steer the currently active session, a pinned session, or a dedicated Leader preset (`preset:<name>`).
   - Use `/pause` / `/resume` (or the Web Inbox header toggle) to cleanly pause autonomous loop hand-offs before the next cycle starts.

## Repository Layout

- `daemon/` — HTTP + SSE server, SQLite store, DSH API client, Telegram polling bridge, and Web Inbox frontend (`daemon/public/`)
- `bin/dsh-relay.mjs` — CLI client for shell scripts and hooks
- `plugin/` — Native `@lathly/dsh-relay` Cordis plugin (`relay_notify`, `relay_ask`, `relay_status`, `ask_user_question` mirror, and fatal-error alert hook)
- `skill/user-relay/SKILL.md` — Agent skill contract for autonomous research loops
- `tests/` — Daemon test suite (`node --test`)

## URLs & Services

- **Local daemon:** `http://127.0.0.1:3095` (`systemd --user` unit `dsh-relay.service`)
- **Tailnet Web Inbox:** `https://<your-host>.ts.net:3095/` (when exposed via `tailscale serve`)
- **SQLite database:** `~/.local/share/dsh-relay/relay.sqlite`
- **Config file:** `~/.config/dsh-relay/config.env` (`0600`)

## 60-Second Telegram Setup

DSH Relay uses its own dedicated bot token (do not reuse a token polled by another bot so `getUpdates` never collides):

1. Open `@BotFather` in Telegram, send `/newbot`, and copy the bot token.
2. Open `@userinfobot` in Telegram to read your numeric user ID.
3. Open your new bot chat in Telegram and click **Start**.
4. Open the **Settings** tab in the Web Inbox (`http://127.0.0.1:3095/` or `https://<your-host>.ts.net:3095/`), paste the Bot Token and Allowed User ID, and click **Save & Connect Telegram** (or add `TELEGRAM_BOT_TOKEN` and `TELEGRAM_ALLOWED_USER_ID` to `~/.config/dsh-relay/config.env` and run `systemctl --user restart dsh-relay.service`).

## Commands

- **Telegram** (automatically registered with Telegram's `/` command autocomplete menu via `setMyCommands`): `/status`, `/pending`, `/sessions`, `/reply <id> <text>`, `/pause [reason]`, `/resume`, `/target [active|session:<id>|preset:<name>]`, `/quiet <HH:MM-HH:MM|off>`, `/help`
- **CLI:** `node ./bin/dsh-relay.mjs --help`
- **Tests:** `npm test`
