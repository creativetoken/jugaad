// Lets a local daemon (outside the browser) drive this extension directly, bypassing the chat UI
// entirely. Paired from a plain http://127.0.0.1 page via externally_connectable, then talks over a
// WebSocket the daemon serves. Two ways to drive it: a single named tool call ("job"), or a
// natural-language instruction the model turns into its own sequence of tool calls ("task") — the
// same agent loop the side panel uses. See daemon/.
import { runAgent } from "./agent/loop";
import { OpenAICompatProvider } from "./llm/openai";
import type { Message, ProviderConfig } from "./llm/types";
import { tools } from "./tools";
import { getSettings, saveSettings } from "./tools/state";
import type { ToolContext, UI } from "./tools/types";

interface PairInfo {
  wsUrl: string;
  session: string;
}

let ws: WebSocket | undefined;
let current: PairInfo | undefined;
// Set the instant a "configure" message arrives, cleared once it's written to storage. A job/task
// immediately after pairing can otherwise race the daemon's auto-push and read storage before it
// lands — this makes getProviderConfig wait for that specific write instead of guessing a delay.
let configuring: Promise<void> | undefined;

async function getProviderConfig(): Promise<ProviderConfig> {
  if (configuring) await configuring;
  const cfg = (await chrome.storage.local.get("cfg")).cfg;
  if (!cfg?.baseUrl) throw new Error("No LLM provider configured. Open the side panel once and fill in Settings.");
  return cfg;
}

// The daemon's jobs skip the chat approval cards entirely: this is a dedicated automation profile,
// the daemon is the caller of record, and the blocklist in state.ts still applies regardless.
function headlessUi(send: (msg: unknown) => void, session: string): UI {
  return {
    confirmPlan: async () => true,
    askPermission: async () => "session",
    answerStart: () => {},
    image: (src, caption) => send({ type: "image", session, dataUrl: src, caption }),
  };
}

// Direct, single named tool call — deterministic, no LLM involved beyond whatever the tool itself
// uses internally (e.g. auth_login's own field-location calls).
async function runJob(id: string, tool: string, args: any, session: string, send: (msg: unknown) => void) {
  try {
    const t = tools.find((x) => x.spec.name === tool);
    if (!t) throw new Error(`Unknown tool: ${tool}`);
    const cfg = await getProviderConfig();
    const vision = (await getSettings()).vision;
    const ctx: ToolContext = {
      llm: new OpenAICompatProvider(cfg),
      vision,
      signal: new AbortController().signal,
      ui: headlessUi(send, session),
    };
    const r = await t.run(args ?? {}, ctx);
    const result = typeof r === "string" ? { text: r } : r;
    send({ id, ok: true, result });
  } catch (e) {
    send({ id, ok: false, error: (e as Error).message });
  }
}

// Natural-language task: the model decides which tools to call and in what order, exactly like the
// side panel chat — just driven by the daemon's prompt instead of someone typing into the panel.
// Runs to a final answer (or the step limit) and reports every tool call/result plus any
// screenshots taken along the way, so a caller gets back data (network log, page text, images),
// not just prose.
async function runTask(id: string, prompt: string, session: string, send: (msg: unknown) => void) {
  try {
    const cfg = await getProviderConfig();
    const vision = (await getSettings()).vision;
    const steps: { type: string; tool?: string; args?: string; result?: string; text?: string }[] = [];
    const images: { id: string; dataUrl: string }[] = [];
    let imgCounter = 0;
    const ui = headlessUi((msg) => {
      send(msg);
      if ((msg as any).type === "image") images.push({ id: `img_${++imgCounter}`, dataUrl: (msg as any).dataUrl });
    }, session);
    let finalText = "";
    const history: Message[] = [];
    await runAgent(
      new OpenAICompatProvider(cfg),
      history,
      prompt,
      {
        onText: (t) => { finalText = t; steps.push({ type: "text", text: t }); },
        onToolCall: (n, a) => { steps.push({ type: "tool_call", tool: n, args: a }); send({ type: "step", kind: "tool_call", tool: n }); },
        onToolResult: (n, r) => { steps.push({ type: "tool_result", tool: n, result: r }); send({ type: "step", kind: "tool_result", tool: n }); },
      },
      ui,
      vision,
      new AbortController().signal,
    );
    send({ id, ok: true, result: { text: finalText, steps, images } });
  } catch (e) {
    send({ id, ok: false, error: (e as Error).message });
  }
}

// The daemon sends this once right after pairing, built from its own env vars, so a brand-new
// profile (one the daemon just created under daemon/profiles/<program>/) never needs a manual
// side-panel Settings visit. It's a convenience default, not a lock: opening Settings afterward and
// saving still overrides it, same as before.
async function applyConfig(cfg: ProviderConfig | undefined, vision: boolean | undefined) {
  if (cfg?.baseUrl) await chrome.storage.local.set({ cfg });
  if (vision !== undefined) await saveSettings({ vision });
}

export function connectBridge(info: PairInfo) {
  current = info;
  chrome.storage.session.set({ bridgePair: info });
  if (ws && ws.readyState <= WebSocket.OPEN) ws.close();

  const socket = new WebSocket(info.wsUrl);
  ws = socket;
  const send = (msg: unknown) => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg)); };

  socket.onopen = () => send({ type: "hello", session: info.session });
  socket.onmessage = (ev) => {
    let msg: any;
    try { msg = JSON.parse(ev.data as string); } catch { return; }
    if (msg.type === "job") runJob(msg.id, msg.tool, msg.args, info.session, send);
    else if (msg.type === "task") runTask(msg.id, msg.prompt, info.session, send);
    else if (msg.type === "configure") configuring = applyConfig(msg.cfg, msg.vision).finally(() => { configuring = undefined; });
  };
  socket.onclose = () => { if (ws === socket) ws = undefined; };
  socket.onerror = () => {};
}

chrome.runtime.onMessageExternal.addListener((msg, _sender, respond) => {
  if (msg?.type === "pair" && msg.wsUrl && msg.session) {
    connectBridge({ wsUrl: msg.wsUrl, session: msg.session });
    respond({ ok: true });
  }
});

// MV3 service workers go idle and drop the socket; this periodic alarm wakes the worker so it can
// reconnect. Not bulletproof (Chrome can still kill it between alarms), but standard mitigation.
chrome.alarms.create("bridge-keepalive", { periodInMinutes: 0.4 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name !== "bridge-keepalive") return;
  if (!ws || ws.readyState === WebSocket.CLOSED) {
    chrome.storage.session.get("bridgePair").then(({ bridgePair }) => {
      if (bridgePair) connectBridge(bridgePair);
    });
  }
});

chrome.storage.session.get("bridgePair").then(({ bridgePair }) => {
  if (bridgePair) connectBridge(bridgePair);
});
