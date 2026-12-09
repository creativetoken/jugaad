# browser-extension

A Chrome extension that runs an LLM-driven browser agent, plus a small Go daemon that uses it to automate logging into web apps for bug bounty testing.

Two pieces:

- The extension itself — a side panel chat where you point any OpenAI-compatible model (DeepSeek, Ollama, OpenRouter, whatever) at your browser and it clicks around, fills forms, reads pages, takes screenshots, etc. Model-agnostic version of the idea behind Claude's Chrome extension.
- `daemon/` — a local HTTP service that spawns a real Chrome window with the extension loaded, and drives its login tool directly over a WebSocket. You call it with a URL and credentials, it logs in, you get the session cookies back. If it hits a CAPTCHA or needs a 2FA code, the Chrome window just sits there waiting for you to finish it by hand.

## Why

Most of this is reverse-engineered from poking at the real Claude extension's manifest and tool list (never its code) and rebuilding the same tool surface against any model. The login daemon part exists because bug bounty recon involves logging into the same handful of test accounts over and over, and that's exactly the kind of thing worth automating — as long as a human can still take over when a site throws a CAPTCHA at you.

## Setup

```
npm install
npm run build
```

That produces `dist/`. Load it in Chrome: `chrome://extensions` → enable Developer mode → "Load unpacked" → pick `dist/`.

Open the side panel (click the toolbar icon), go to Settings, and point it at a model:

```
Base URL: https://api.deepseek.com/v1
Model:    deepseek-chat
API key:  <yours>
```

Anything that speaks the OpenAI chat-completions API works, including a local Ollama server.

This manual path is fine for using the extension yourself as a chat agent. If you're running it through the daemon instead, skip straight to "Using the login daemon" below — the daemon sets all of this up for you.

## Using it as a chat agent

Type a task in the side panel. It'll show you a plan, ask before touching a new site (unless you turn on "fully autonomous" in Settings), and then go do it. Screenshots show up inline if the model supports vision.

## Using the login daemon

### You need Chrome for Testing, not regular Chrome

Current Chrome Stable silently ignores `--load-extension` and `--disable-extensions-except` — this is a deliberate anti-malware restriction Google added because those same flags were a popular way for malware to sideload extensions. It doesn't error, it just does nothing, and the extension never shows up. Only Dev/Canary/Chrome-for-Testing builds honor the flags.

Download a build from [googlechromelabs.github.io/chrome-for-testing](https://googlechromelabs.github.io/chrome-for-testing/), unzip it anywhere, and point the daemon at its `chrome.exe`/`chrome` binary with `CHROME_PATH` (see below). Don't uninstall your regular Chrome — this sits next to it as a completely separate binary, used only by the daemon.

### One manual step, once per machine — not per login target

A brand-new Chrome profile has Developer mode off, and `chrome://extensions` won't actually run an unpacked extension until that's turned on. Setting the preference ourselves doesn't work — Chrome has an integrity check specifically on that preference (to stop malware doing the same trick) and silently resets it on launch. The workaround: do it once, by hand, in a dedicated "golden" profile, then every future profile gets seeded by copying those files instead of us writing the preference ourselves. One click, ever, for the whole machine:

```
"<path to chrome-for-testing>\chrome.exe" --user-data-dir="daemon\profiles\_golden" --load-extension="dist"
```

In that window: `chrome://extensions` → turn on Developer mode → close the whole window (not just the tab, so Chrome flushes the profile to disk).

Every program profile the daemon creates after that copies `_golden`'s `Local State` and `Default/Preferences` before Chrome's first launch against it. If that golden profile doesn't exist yet, the daemon logs a clear message telling you so instead of silently failing.

### Build and run

```
cd daemon
go build -o daemon .
```

(Cross-compile for another machine with `GOOS=windows GOARCH=amd64 go build -o daemon.exe .` — it's a single binary, no Node or Go needed on the target machine, just Chrome.)

It needs the extension's `dist/` folder to exist — either next to the binary or at `../dist` (the default when running from inside the repo).

Environment variables, all optional:

```
CHROME_PATH    path to the Chrome-for-Testing binary (auto-detected on common paths otherwise)
PROFILES_DIR   where program profiles live (default: ./profiles next to the binary)
BRIDGE_PORT    default 8765
BIND_ADDR      default 127.0.0.1; set to 0.0.0.0 or a LAN IP to reach it from other devices
API_TOKEN      required whenever BIND_ADDR isn't loopback — every route then needs
               "Authorization: Bearer <token>"; /pair and /bridge stay loopback-only regardless

LLM_BASE_URL   if set, pushed to every newly-paired profile automatically — skips the
               one-time side-panel Settings step per profile
LLM_API_KEY
LLM_MODEL
LLM_VISION     "true" if the model takes images
```

Run it:

```
./daemon
```

Watch its startup log — it tells you whether auto-configure picked up your `LLM_*` vars, and logs per-session when it pushes config to a freshly paired extension. If you're exposing it on your LAN, it also refuses to start on a non-loopback `BIND_ADDR` without `API_TOKEN` set, and warns loudly that this is plain HTTP — don't port-forward it to the internet; use a VPN like Tailscale if you need it reachable from outside your LAN.

Log in to something:

```
curl -X POST http://127.0.0.1:8765/login -d '{
  "program": "uniqlo_h1",
  "url": "https://www.uniqlo.com/uk/en/member",
  "username": "test@example.com",
  "password": "hunter2"
}'
```

`program` is just a name you pick for whatever you're testing — it decides which Chrome profile gets reused. Same program next time reuses the same profile and, if it's still open, the same window. Different programs get separate profiles so sessions don't bleed into each other.

The response tells you what happened:

- `status: success` — you're in, and the response already includes the exported cookies.
- `status: need_otp` / `need_email_link` / `challenge` — it's stuck waiting on you. The Chrome window is open on screen; go deal with the code/CAPTCHA/link there, then call:

```
curl -X POST http://127.0.0.1:8765/sessions/uniqlo_h1/resume -d '{
  "session_id": "auth_xxxxx",
  "email_otp": "123456"
}'
```

(`session_id` comes from the first response, not to be confused with `program`.)

### Driving the browser directly, not just login

Login isn't the only thing you can do once a program's Chrome window is up. Two more routes dispatch into the same tool registry the chat agent uses:

`POST /sessions/:program/act` — one exact tool call, no LLM involved:

```
curl -X POST http://127.0.0.1:8765/sessions/mytest/act -d '{
  "tool": "navigate",
  "args": {"url": "https://example.com"}
}'
```

Any tool name works here — `read_page`, `computer` (screenshots, clicks, typing), `read_console`, `read_network`, `form_input`, etc.

`POST /sessions/:program/task` — a natural-language instruction; the model figures out the steps itself, same loop the side panel runs:

```
curl -X POST http://127.0.0.1:8765/sessions/mytest/task -d '{
  "prompt": "go to the checkout page, click Pay Now, and list every request the page makes"
}'
```

Response is `{"text": "...", "steps": [...], "images": [...]}` — the full trace of every tool call and result, not just a summary, plus any screenshots as base64.

`act` is faster and deterministic when you already know the step. `task` costs a model call per step but handles pages you haven't scripted against.

Other routes: `GET /sessions`, `GET /sessions/:program`, `POST /sessions/:program/export`, `DELETE /sessions/:program` (add `?purge=true` to also delete the profile directory, otherwise it just closes the window).

### Exposing it beyond your own machine

By default everything binds to 127.0.0.1 with no auth — it's meant to run on your own machine. Set `BIND_ADDR=0.0.0.0` (or your LAN IP) to reach it from other devices, which requires `API_TOKEN` too (the daemon refuses to start otherwise). Every route then needs `Authorization: Bearer <token>`, except `/pair` and `/bridge`, which stay loopback-only no matter what — those exist only for the Chrome process the daemon itself spawns on the same machine, so there's no legitimate reason for them to answer network traffic.

This is still plain HTTP, no TLS — fine on a trusted LAN, not fine on anything public or shared. Never port-forward this to the internet; use a VPN (Tailscale, etc.) if you need remote access.

### A couple of things specific to Windows

- **Chrome single-instance absorption**: launching Chrome with a new profile while another Chrome process is already running can get silently merged into that existing window, with every flag (`--user-data-dir`, `--load-extension`, everything) dropped. If a brand-new program's pairing times out, fully quit Chrome first (Task Manager → Details → End Task every `chrome.exe`) and try again. Check `chrome://version`'s "Command Line" and "Profile Path" if you want to confirm what actually happened.
- **PowerShell execution policy** blocking `npm install`: either run commands in `cmd.exe` instead, or `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.

## CLI

`cli/` is a thin command-line client for the daemon's HTTP API — it doesn't touch Chrome or profiles itself, just talks to an already-running daemon so you're not hand-typing curl commands.

```
cd cli
go build -o jugaad .
```

(cross-compile the same way as the daemon: `GOOS=windows GOARCH=amd64 go build -o jugaad.exe .`)

```
jugaad login --program uniqlo_h1 --url https://www.uniqlo.com/uk/en/member --username test@example.com --password hunter2
jugaad resume --program uniqlo_h1 --session-id auth_xxxxx --email-otp 123456
jugaad export --program uniqlo_h1

jugaad act --program mytest --tool navigate --args '{"url": "https://example.com"}'
jugaad task --program mytest --prompt "go to the checkout page and list every request it makes"

jugaad sessions
jugaad session --program mytest
jugaad stop --program mytest --purge
```

`--base`/`JUGAAD_BASE_URL` and `--token`/`JUGAAD_TOKEN` point it at a remote daemon over your LAN, same as the `Authorization` header you'd add to curl. Every response is pretty-printed JSON, and the exit code is non-zero on any 4xx/5xx — so it's usable in scripts, not just interactively. `jugaad` (no args) or `jugaad --help` prints the full command list.

## How the daemon talks to the extension

The extension's ID is pinned (there's a `key` in `manifest.json`) so it's addressable from a plain webpage. When the daemon launches Chrome, the first tab it opens is a tiny local page that calls `chrome.runtime.sendMessage` straight at that extension ID — that's allowed because of `externally_connectable` in the manifest. The extension responds by opening a WebSocket back to the daemon, and from then on the daemon just sends it tool calls (`auth_login`, `auth_export_session`, or any other tool by name via `/act`/`/task`) and gets results back. None of this goes through the chat UI — it's a direct call into the same tool code the chat agent uses, optionally also through the same LLM tool-use loop for `/task`.

## Layout

```
src/
  agent/loop.ts       the chat agent's tool-use loop + system prompt
  llm/                OpenAI-compatible provider
  tools/              every tool (auth_login, computer, read_page, etc.)
  content/content.ts  content script: page snapshot, clicking, form fill
  bridge.ts           the daemon's entry point into the extension (job/task dispatch, auto-configure)
  sidepanel/          the chat UI
daemon/
  main.go             the login daemon (Go, no runtime deps)
  profiles/           one Chrome profile per program, plus the one-time _golden profile
cli/
  main.go             jugaad — command-line client for the daemon's HTTP API
```

## Known rough edges

- Chrome's manifest v3 service workers go idle and can get killed mid-task; there's a keepalive alarm but it's not bulletproof. If a daemon call times out, it's usually this — just retry.
- `auth_login` only tries each credential once. It won't retry with variations if a login fails — that's deliberate, not a bug.
- Field detection for login forms is fully LLM-assisted (no regex guessing), so it costs a few extra model calls per login and depends on the model being decent at reading a page.
- The `_golden` profile trick works because Chrome's integrity check on the Developer-mode preference happened to survive a straight file copy in testing. That's observed behavior, not a documented guarantee — a future Chrome update could start tying that check to something profile-specific and break it. If a new program's extension comes up disabled again after a Chrome update, this is the first thing to suspect.
- `auth_login`'s CDP (`chrome.debugger`) attach is unconditional on every call, even when you don't need console/network capture — this is unrelated automation footprint (the "started debugging this browser" infobar, CDP-presence fingerprinting) worth knowing about if a target runs serious bot-detection. Not evasion-worthy to fix, just unnecessary.
- No multi-tenant anything here. One operator, one machine, local only.
