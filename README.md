# jugaad

A model-agnostic browser agent, plus a local daemon that uses it to automate logging into web apps — built for bug bounty recon, where you log into the same handful of test accounts over and over.

Three pieces:

| | |
|---|---|
| **Extension** | A Chrome side panel where any OpenAI-compatible model (DeepSeek, Ollama, OpenRouter, etc.) drives your browser — clicks, fills forms, reads pages, takes screenshots. |
| **Daemon** (`daemon/`) | A local Go service that spawns a real, visible Chrome window with the extension loaded, logs in with credentials you give it, and hands back the session. If a site throws a CAPTCHA or a 2FA code at it, the window just sits there waiting for you to finish it by hand. |
| **CLI** (`cmd/jugaad/`) | A thin command-line client for the daemon's API, so you're not hand-writing curl commands. |

## Why

The extension is a from-scratch rebuild of the tool surface behind Claude's Chrome extension — reverse-engineered from its manifest and tool list, never its code — made to work with any model instead of one vendor's.

The daemon exists because logging into the same test accounts for the same bug bounty programs, over and over, is exactly the kind of thing worth automating — as long as a human can still take over the moment a site pushes back with a CAPTCHA.

## Quick start

```bash
npm install && npm run build      # builds the extension into dist/
cd daemon && go build -o daemon .
./daemon
```

Then, from another terminal:

```bash
go install github.com/creativetoken/jugaad/cmd/jugaad@latest
./jugaad login --program acme_h1 --url https://acme.example.com/login \
  --username test@example.com --password hunter2
```

That's the shape of it. The sections below cover the two things you'll actually need to do first: get the extension loaded in a way Chrome will run unattended, and point it at a model.

## Setup

### 1. Build the extension

```bash
npm install
npm run build
```

Produces `dist/`. If you're only using the extension yourself as a chat agent, load it manually: `chrome://extensions` → enable Developer mode → "Load unpacked" → pick `dist/`. If you're running it through the daemon, skip ahead — the daemon loads it for you.

### 2. Point it at a model

Open the side panel (click the toolbar icon), go to Settings, and fill in:

```
Base URL: https://api.deepseek.com/v1
Model:    deepseek-chat
API key:  <yours>
```

Anything that speaks the OpenAI chat-completions API works, including a local Ollama server. (The daemon can also push this config automatically — see `LLM_*` env vars below.)

### 3. Chrome for Testing, not regular Chrome

Current Chrome **Stable** silently ignores `--load-extension` and `--disable-extensions-except` — a deliberate anti-malware restriction, since those flags were a popular way for malware to sideload extensions. It doesn't error, it just does nothing, and the extension never appears. Only Dev/Canary/Chrome-for-Testing builds honor them.

Download a build from [googlechromelabs.github.io/chrome-for-testing](https://googlechromelabs.github.io/chrome-for-testing/), unzip it anywhere, and point the daemon at it with `CHROME_PATH`. This sits next to your regular Chrome as a separate binary — nothing about your normal browser changes.

### 4. One manual click, once per machine

A brand-new Chrome profile has Developer mode off, and an unpacked extension won't actually run until that's turned on. Setting the preference ourselves doesn't work — Chrome has an integrity check specifically on that value (to stop malware doing this exact trick) and silently resets it. The workaround: do it once, by hand, in a dedicated "golden" profile. Every profile created after that gets seeded by copying those files, instead of us writing the preference ourselves.

```bash
"<path to chrome-for-testing>/chrome" --user-data-dir="daemon/profiles/_golden" --load-extension="dist"
```

In that window: `chrome://extensions` → turn on Developer mode → close the whole window (not just the tab, so Chrome flushes the profile to disk).

That's it — every program profile the daemon creates from here on copies `_golden`'s `Local State` and `Default/Preferences` before Chrome's first launch against it. If `_golden` doesn't exist yet, the daemon logs a clear message saying so instead of failing silently.

## Using it as a chat agent

Type a task in the side panel. It shows you a plan, asks before touching a new site (unless "fully autonomous" is on in Settings), then goes and does it. Screenshots show up inline if the model supports vision.

## Using the daemon

### Configuration

All environment variables, all optional:

```
CHROME_PATH    path to the Chrome-for-Testing binary (auto-detected on common paths otherwise)
PROFILES_DIR   where program profiles live (default: ./profiles next to the binary)
BRIDGE_PORT    default 8765
BIND_ADDR      default 127.0.0.1; set to 0.0.0.0 or a LAN IP to reach it from other devices
API_TOKEN      required whenever BIND_ADDR isn't loopback — every route then needs
               "Authorization: Bearer <token>"; /pair and /bridge stay loopback-only regardless

LLM_BASE_URL   if set, pushed automatically to every newly-paired profile — skips the
               one-time side-panel Settings step per profile
LLM_API_KEY
LLM_MODEL
LLM_VISION     "true" if the model takes images
```

Cross-compile for another machine the same way you would any Go binary: `GOOS=windows GOARCH=amd64 go build -o daemon.exe .` — single binary, no Node or Go needed on the target, just Chrome.

Watch the startup log: it says whether `LLM_*` auto-configure picked up, and logs each time it pushes config to a freshly-paired extension. If exposed on a LAN, it refuses to start without `API_TOKEN` and warns that this is plain HTTP — don't port-forward it to the internet; use a VPN (Tailscale, etc.) for remote access.

### API

| Route | What it does |
|---|---|
| `POST /login` | `{program, url, username, password}` — logs in, auto-exports the session on success |
| `POST /signup` | `{program, url, fields: {email, password, name?, username?, phone?, accept_terms?, …}}` — creates an account, auto-exports the session on success |
| `POST /sessions/:program/resume` | `{session_id, email_otp \| sms_otp \| totp}` — continues a login or signup that paused for a code |
| `POST /sessions/:program/export` | Exports cookies/storage for an already-logged-in session |
| `POST /sessions/:program/act` | `{tool, args, close_after?}` — one exact tool call, no LLM involved |
| `POST /sessions/:program/task` | `{prompt, close_after?}` — a natural-language instruction; the model plans its own steps |
| `GET /sessions` / `GET /sessions/:program` | List or inspect sessions |
| `GET /sessions/:program/status` | Poll a `/task` that's still blocked — most recent tool call, how long ago |
| `DELETE /sessions/:program` | Closes the window (`?purge=true` also deletes the profile) — also the way to cancel a `/task` or `/login` that's still blocked on another call: see below |

`program` is a name you choose per target — it decides which Chrome profile gets reused. Same program next time reuses the same profile and, if still open, the same window. Different programs stay in separate profiles so sessions never bleed into each other. This means `program` is really "one account", not "one target": testing a second account on the same site needs a second program name (`acme_h1_user2`, say) — reusing the first program's name with different credentials just hits the first account's now-logged-in state and fails to find a login form at all.

A login response's `status` tells you what happened: `success` (cookies are already in the response), or `need_otp` / `need_email_link` / `challenge` — it's paused on the open Chrome window waiting for you, then resumable via `/resume`. Calling `/login` again on a profile that's already signed in is safe — it detects that (reopening the account menu to check, rather than taking "no login form" at face value) and reports `success` instead of a confusing "couldn't find a form" error.

A paused login's `session_id` only lives in the extension's memory, which an idle Chrome service worker restart can wipe (see Known limitations) — if `/resume` says `Unknown or expired session_id`, that attempt is unrecoverable; call `/login` again from scratch for a new code rather than retrying `/resume`.

A login call budgets up to 3 minutes internally (longer than every other `/act` tool call) — finding an unlabeled icon-only entry point can take several model/vision round-trips, each a real network call.

A signup fills only the `fields` it's given; values are typed into the form and never sent to the model, which sees only their names. If the form requires something that wasn't given, nothing is submitted and the status is `need_input`, with the missing labels in `fields`: call `/signup` again with them added. Otherwise its statuses are the same as login's, and a paused signup resumes through the same `/resume`. If the site shows a TOTP seed during setup (an `otpauth://` link or a setup key), it comes back as `totp_secret`. A form that comes back after submitting (a validation error) is never resubmitted.

`read_network_requests` takes `history: true` to read every request since capture started, kept across navigations; `all_tabs: true` to read all captured tabs; and `details: true` for JSON with each request's `seq`, request headers and body. Pass `after: <last seq>` to read only newer requests. Callers that map an app's API from a browsing session use these.

`act` is for a known step, deterministic and fast. `task` costs a model call per step but handles pages you haven't scripted against — same tool-use loop the side panel runs, returning the full trace of tool calls, results, and any screenshots, not just a text summary.

A `/task` call can block for minutes with no output until it finishes. Poll `/sessions/:program/status` from another terminal in the meantime — it's an in-memory lookup on the daemon, never touches the browser, so it's safe to call as often as you like without racing or slowing down the running task. Returns `{active: true, tool, kind, seq, secondsAgo}` for the most recent tool call/result the task has posted, or `{active: false}` if nothing recent (only `/task` posts steps — `/act`, `/login`, `/signup` always show `active: false`, which doesn't mean they're stuck).

Both accept `close_after: true` to close the Chrome window once the call finishes — this kills the Chrome process itself (not just a tab), the same thing `DELETE /sessions/:program` does. The profile is kept, so the next call for that program starts fresh but still logged in. The extension's own `tabs_close` tool can only close tabs it opened itself; it has no way to close its own host window (asking the model to "close the browser" in a prompt does nothing — it isn't a tool it has), which is why this is a daemon-side option rather than something you can ask the model to do. The response gets a `closed: true/false` field added whenever `close_after` was set, so you don't have to watch the screen to confirm it worked.

There's no separate "cancel" endpoint — `DELETE /sessions/:program` (`jugaad stop --program X`) *is* cancel. Called from another terminal while a `/task` or `/login` is still blocked on that same program, it kills Chrome, which immediately resolves that blocked call with `{"error": "session connection closed..."}` instead of leaving it to silently wait out its own timeout. This also means an unexpected Chrome crash fails the in-flight call right away, with a clear message, rather than hanging for minutes before the generic `"timed out after Xs"`.

### Example

```bash
curl -X POST http://127.0.0.1:8765/login -d '{
  "program": "acme_h1",
  "url": "https://acme.example.com/login",
  "username": "test@example.com",
  "password": "hunter2"
}'

# paused on a 2FA code:
curl -X POST http://127.0.0.1:8765/sessions/acme_h1/resume -d '{
  "session_id": "auth_xxxxx",
  "email_otp": "123456"
}'

# drive the browser directly:
curl -X POST http://127.0.0.1:8765/sessions/acme_h1/act -d '{
  "tool": "navigate", "args": {"url": "https://acme.example.com/account"}
}'
```

## CLI

```bash
go install github.com/creativetoken/jugaad/cmd/jugaad@latest
```

(or build locally: `cd cmd/jugaad && go build -o jugaad .`; cross-compile the same way as the daemon)

`jugaad` is the same API above, without hand-writing curl:

```bash
jugaad login --program acme_h1 --url https://acme.example.com/login --username test@example.com --password hunter2
jugaad resume --program acme_h1 --session-id auth_xxxxx --email-otp 123456
jugaad export --program acme_h1

jugaad act --program acme_h1 --tool navigate --args '{"url": "https://acme.example.com/account"}'
jugaad task --program acme_h1 --prompt "go to the checkout page and list every request it makes" --close-after
# from another terminal, while the above is still running:
jugaad status --program acme_h1

jugaad sessions
jugaad session --program acme_h1
jugaad stop --program acme_h1 --purge
```

`--base`/`JUGAAD_BASE_URL` and `--token`/`JUGAAD_TOKEN` point it at a remote daemon over your LAN. Responses print as formatted JSON; exit code is non-zero on any 4xx/5xx, so it's usable in scripts. `jugaad` with no arguments prints the full command list.

## How it works

The extension's ID is pinned (a `key` in `manifest.json`), so it's addressable from a plain webpage via `externally_connectable`. When the daemon launches Chrome, the first tab it opens is a tiny local page that calls `chrome.runtime.sendMessage` straight at that ID. The extension responds by opening a WebSocket back to the daemon, and from then on the daemon sends it tool calls (`auth_login`, `auth_export_session`, or any other tool by name via `/act`/`/task`) and gets results back — a direct call into the same tool code the chat agent uses, through the same LLM loop for `/task`.

```
src/
  agent/loop.ts       chat agent's tool-use loop + system prompt
  llm/                OpenAI-compatible provider
  tools/              every tool (auth_login, computer, read_page, etc.)
  content/content.ts  content script: page snapshot, clicking, form fill
  bridge.ts           daemon's entry point into the extension (job/task dispatch, auto-configure)
  sidepanel/          the chat UI
daemon/
  main.go             the login daemon (Go, no runtime deps)
  profiles/           one Chrome profile per program, plus the one-time _golden profile
cmd/jugaad/
  main.go             jugaad — command-line client for the daemon's API
```

## Security

- Everything binds to `127.0.0.1` with no auth by default. LAN exposure requires `API_TOKEN` explicitly (see Configuration above), and the daemon refuses to start otherwise.
- `/pair` and `/bridge` stay loopback-only regardless of `BIND_ADDR` — they exist only for the Chrome process the daemon spawns on the same machine.
- `auth_login` tries each credential exactly once. It never retries with variations on failure — that's deliberate, not a missing feature; a login tool that guesses at credentials is a different (and not supported) tool.
- No TLS. Fine on a trusted LAN, not on anything public or shared. Never port-forward this to the internet.

## Updating

`update.sh` (macOS/Linux) / `update.bat` (Windows) pull the latest code and rebuild the extension, the daemon, and the CLI in one go:

```
./update.sh          # or update.bat on Windows
```

Pass `--restart` to also kill and relaunch an already-running daemon afterward (it uses `daemon/run.sh` / `daemon/run.bat` if one exists, so `LLM_*`/`BIND_ADDR`/`API_TOKEN` carry over — otherwise it falls back to the bare binary with defaults only):

```
./update.sh --restart
```

Two things it doesn't do for you: reload the extension at `chrome://extensions` (dist/ changing doesn't auto-reload a loaded-unpacked extension), and restart Chrome windows for sessions that were already running when the daemon restarted (those keep running, just untracked by the new daemon process until the next call for that program spawns a fresh one).

## Known limitations

- Chrome's MV3 service workers go idle and can get killed mid-task. There's a keepalive alarm, but it's not bulletproof — a timed-out daemon call is usually this; just retry. If it happens between a paused login and `/resume`, the in-memory `session_id` is gone for good — a fresh `/login` is required, not a retried `/resume`.
- Field detection for login forms is fully LLM-assisted (no regex guessing), which costs a few extra model calls per login and depends on the model being decent at reading a page. The entry point (the button/icon/link that opens the form) falls back to vision — a screenshot plus raw pixel coordinates — for triggers with no accessible name or role at all (a plain `<div>` wrapping an SVG icon, common on sites that never considered screen-reader users). This is unconditional, not gated behind a vision setting, since it's the only thing that can find such a trigger. It only ever clicks around to double-check while the page is in a genuinely ambiguous state — never while an OTP/email-link/CAPTCHA prompt is legitimately showing, since a stray click there (e.g. landing on the dialog's close button) can destroy it.
- The `_golden` profile trick relies on observed Chrome behavior (the integrity check happened to survive a file copy in testing), not a documented guarantee. A future Chrome update could tie that check to something profile-specific and break it — if a new program's extension comes up disabled again after a Chrome update, this is the first thing to suspect.
- `auth_login`'s CDP (`chrome.debugger`) attach is unconditional, even when console/network capture isn't needed — unnecessary automation footprint (a visible "started debugging this browser" notice, CDP-presence fingerprinting) worth knowing about against serious bot detection.
- Single operator, one machine, local only — no multi-tenant anything.
- An OTP code is single-use and short-lived (often under a minute). If `/resume` arrives too late, some sites give no error at all — the dialog just silently resets to a "request a new code" state. Treat a `success`/`failed` status as final either way; don't keep resubmitting the same code.

### Windows notes

- **Chrome single-instance absorption**: launching Chrome with a new profile while another Chrome process is already running can silently merge into that window, dropping every flag. If a brand-new program's pairing times out, fully quit Chrome (Task Manager → Details → End Task every `chrome.exe`) and retry. `chrome://version`'s "Command Line"/"Profile Path" confirm what actually happened.
- **PowerShell execution policy** blocking `npm install`: run it in `cmd.exe` instead, or `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.
