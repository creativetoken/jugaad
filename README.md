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

## Using it as a chat agent

Type a task in the side panel. It'll show you a plan, ask before touching a new site (unless you turn on "fully autonomous" in Settings), and then go do it. Screenshots show up inline if the model supports vision.

## Using the login daemon

Build it:

```
cd daemon
go build -o daemon .
```

(Cross-compile for another machine with `GOOS=windows GOARCH=amd64 go build -o daemon.exe .` — it's a single binary, no Node or Go needed on the target machine, just Chrome.)

Run it:

```
./daemon
```

It needs the extension's `dist/` folder to exist — either next to the binary or at `../dist` (the default when running from inside the repo).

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

Other routes: `GET /sessions`, `GET /sessions/:program`, `POST /sessions/:program/export`, `DELETE /sessions/:program` (add `?purge=true` to also delete the profile directory, otherwise it just closes the window).

Everything here binds to 127.0.0.1 and has no auth of its own — it's meant to run on your own machine, not be exposed to anything else.

## How the daemon talks to the extension

The extension's ID is pinned (there's a `key` in `manifest.json`) so it's addressable from a plain webpage. When the daemon launches Chrome, the first tab it opens is a tiny local page that calls `chrome.runtime.sendMessage` straight at that extension ID — that's allowed because of `externally_connectable` in the manifest. The extension responds by opening a WebSocket back to the daemon, and from then on the daemon just sends it tool calls (`auth_login`, `auth_export_session`) and gets results back. None of this goes through the model or the chat UI — it's a direct call into the same tool code the chat agent uses.

## Layout

```
src/
  agent/loop.ts       the chat agent's tool-use loop + system prompt
  llm/                OpenAI-compatible provider
  tools/              every tool (auth_login, computer, read_page, etc.)
  content/content.ts  content script: page snapshot, clicking, form fill
  bridge.ts           the daemon's entry point into the extension
  sidepanel/          the chat UI
daemon/
  main.go             the login daemon (Go, no runtime deps)
```

## Known rough edges

- Chrome's manifest v3 service workers go idle and can get killed mid-task; there's a keepalive alarm but it's not bulletproof. If a daemon call times out, it's usually this — just retry.
- `auth_login` only tries each credential once. It won't retry with variations if a login fails — that's deliberate, not a bug.
- Field detection for login forms is fully LLM-assisted (no regex guessing), so it costs a few extra model calls per login and depends on the model being decent at reading a page.
- No multi-tenant anything here. One operator, one machine, local only.
