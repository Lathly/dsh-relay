---
name: user-relay
description: >-
  Use when running autonomous research loops, multi-seat hand-offs, or unattended work in DSH and you
  need to report compact cycle digests, escalate a blocker/decision, check whether the user paused
  the loop, or receive asynchronous steering from Telegram / the DSH Relay Web Inbox.
whenToUse: >-
  Before escalating any question to the user, at the end of a research or QA cycle to send a quiet
  digest, or before dispatching the next successor session in an autonomous loop.
---

# User Relay (`dsh-relay`)

DSH Relay gives every seat a dedicated, low-noise communication channel to the user via **Telegram** and the **Web Inbox**, without cluttering raw DSH session logs.

## Tools

- **`relay_notify`** — Send a concise update (`category`: `"digest"`, `"milestone"`, `"alert"`, or `"info"`).
  - Routine cycle summaries and QA verdicts should use `category: "digest"` (`silent: true` by default — delivers without waking the user's phone).
  - Unexpected failures, repeated test regressions, or stalled hand-offs should use `category: "alert"` (pings immediately).
- **`relay_ask`** — Escalate a genuine decision or blocker to the user.
  - **Required rule:** Always provide a clear `recommendation` and concrete `options` with the recommended choice listed first (e.g. `"Approve sweep batch (Recommended)"`).
  - Use `blocking: false` (default) when you can continue other work or finish the turn and accept the user's reply as an incoming follow-up message in this session.
  - Use `blocking: true` only when you cannot proceed at all without an answer right now.
- **`relay_status`** — Check whether `loop_paused` is `true`, inspect `pause_reason`, and see open questions for this session.

## Standing Contract for Autonomous Loops

1. **Decide low-level methodology autonomously.** Do not ask the user about routine research parameters, data windows, or internal code structure — make the call, record it in your research log, and include a one-line summary in your next `digest`.
2. **Escalate only genuine blockers or policy choices.** Quota/routing policy rulings, unrecoverable failures, or true strategic trade-offs go through `relay_ask` with a recommendation attached.
3. **Check `relay_status` before dispatching the next loop cycle.** If `loop_paused` is `true`, do not spawn or prompt a successor session; wrap up cleanly and send a brief `relay_notify` (`category: "milestone"`) confirming the loop is paused.
4. **CLI fallback (when running from shell scripts):**
   ```bash
   node ./bin/dsh-relay.mjs status --check-paused
   node ./bin/dsh-relay.mjs notify --category digest --seat Mira --title "Cycle 42 complete" --body @summary.md
   node ./bin/dsh-relay.mjs ask --seat Mira --title "Quota ruling needed" --question "..." --recommendation "..." --option "Continue on local (Recommended)|No cloud spend" --option "Pause overnight|Wait for quota reset"
   ```
5. **Standard `ask_user_question` mirroring:** When you call `ask_user_question`, DSH Relay automatically mirrors it to Telegram and the Web Inbox; whichever surface the user answers on first resolves the call.
