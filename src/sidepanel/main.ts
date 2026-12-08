import { runAgent } from "../agent/loop";
import { OpenAICompatProvider } from "../llm/openai";
import type { Message, ProviderConfig } from "../llm/types";
import { getSettings, saveSettings, session } from "../tools/state";
import { getAuditLog } from "../tools/audit";
import type { Plan, UI } from "../tools/types";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const val = (id: string) => $<HTMLInputElement>(id).value;
const fields = ["baseUrl", "apiKey", "model"] as const;
let history: Message[] = [];
let abort = new AbortController();
let busy = false;

async function loadCfg() {
  const cfg = (await chrome.storage.local.get("cfg")).cfg ?? { baseUrl: "https://api.deepseek.com/v1", apiKey: "", model: "deepseek-chat" };
  for (const f of fields) $<HTMLInputElement>(f).value = cfg[f];
  const s = await getSettings();
  $<HTMLInputElement>("vision").checked = s.vision;
  $<HTMLInputElement>("auditLog").checked = s.auditLog;
  $<HTMLInputElement>("autonomous").checked = s.autonomous;
  $<HTMLTextAreaElement>("blocked").value = s.blockedUrlPatterns.join("\n");
  $<HTMLTextAreaElement>("shortcuts").value = s.shortcuts.map((x) => `${x.name} | ${x.prompt}`).join("\n");
}

async function persist(): Promise<ProviderConfig> {
  const cfg = Object.fromEntries(fields.map((f) => [f, val(f).trim()])) as unknown as ProviderConfig;
  await chrome.storage.local.set({ cfg });
  await saveSettings({
    vision: $<HTMLInputElement>("vision").checked,
    auditLog: $<HTMLInputElement>("auditLog").checked,
    autonomous: $<HTMLInputElement>("autonomous").checked,
    blockedUrlPatterns: val("blocked").split("\n").map((x) => x.trim()).filter(Boolean),
    shortcuts: val("shortcuts").split("\n").map((l) => {
      const i = l.indexOf("|");
      return i > 0 ? { name: l.slice(0, i).trim(), prompt: l.slice(i + 1).trim() } : null;
    }).filter((x): x is { name: string; prompt: string } => !!x && !!x.name && !!x.prompt),
  });
  return cfg;
}

function add(text: string, cls = ""): HTMLElement {
  const d = document.createElement("div");
  d.className = `m ${cls}`;
  d.textContent = text;
  $("log").appendChild(d);
  d.scrollIntoView();
  return d;
}

function card(build: (el: HTMLElement) => void): HTMLElement {
  const d = document.createElement("div");
  d.className = "card";
  build(d);
  $("log").appendChild(d);
  d.scrollIntoView();
  return d;
}

function buttons(el: HTMLElement, opts: [string, () => void][]) {
  for (const [label, fn] of opts) {
    const b = document.createElement("button");
    b.textContent = label;
    b.onclick = () => { el.querySelectorAll("button").forEach((x) => ((x as HTMLButtonElement).disabled = true)); fn(); };
    el.appendChild(b);
  }
}

const ui: UI = {
  confirmPlan: async (plan: Plan) => {
    if ((await getSettings()).autonomous) {
      add(`Plan (auto-approved — autonomous mode)\nSites: ${plan.domains.join(", ") || "(none)"}\n` + plan.steps.map((s, i) => `${i + 1}. ${s}`).join("\n"), "tool");
      return true;
    }
    return new Promise((resolve) => {
      card((el) => {
        const t = document.createElement("div");
        t.textContent = `Plan\nSites: ${plan.domains.join(", ") || "(none)"}\n` + plan.steps.map((s, i) => `${i + 1}. ${s}`).join("\n");
        t.style.whiteSpace = "pre-wrap";
        el.appendChild(t);
        buttons(el, [["Approve", () => resolve(true)], ["Reject", () => resolve(false)]]);
      });
    });
  },
  askPermission: async (domain) => {
    if ((await getSettings()).autonomous) {
      add(`Site access auto-approved — autonomous mode: ${domain}`, "tool");
      return "session";
    }
    return new Promise((resolve) => {
      card((el) => {
        el.append(`Allow the agent to act on ${domain}?\n`);
        buttons(el, [["Allow", () => resolve("session")], ["Always allow", () => resolve("always")], ["Deny", () => resolve("deny")]]);
      });
    });
  },
  answerStart: () => $("log").appendChild(document.createElement("hr")),
  image(src, caption) {
    const img = document.createElement("img");
    img.className = "shot";
    img.src = src;
    img.title = caption ?? "";
    $("log").appendChild(img);
    img.scrollIntoView();
  },
};

async function send() {
  if (busy) return;
  const input = $<HTMLInputElement>("input");
  let text = input.value.trim();
  if (!text) return;
  input.value = "";
  const cfg = await persist();
  if (text.startsWith("/")) {
    const name = text.slice(1).split(/\s+/)[0].toLowerCase();
    const sc = (await getSettings()).shortcuts.find((s) => s.name.toLowerCase() === name);
    if (sc) text = `${sc.prompt}${text.slice(name.length + 1)}`;
  }
  add(text, "user");
  abort = new AbortController();
  busy = true;
  try {
    await runAgent(
      new OpenAICompatProvider(cfg), history, text,
      {
        onText: (t) => add(t),
        onToolCall: (n, a) => add(`→ ${n}(${a.slice(0, 300)})`, "tool"),
        onToolResult: (_n, r) => add(`← ${r.slice(0, 300)}`, "tool"),
      },
      ui, $<HTMLInputElement>("vision").checked, abort.signal,
    );
  } catch (e) {
    if (!abort.signal.aborted) add(`Error: ${(e as Error).message}`, "err");
  } finally {
    busy = false;
  }
}

$("send").onclick = send;
$("stop").onclick = () => { abort.abort(); add("Stopped.", "tool"); };
$("input").addEventListener("keydown", (e) => e.key === "Enter" && send());
$("resetApprovals").onclick = async () => { session.approved.clear(); await saveSettings({ alwaysAllowed: [] }); add("Site approvals reset.", "tool"); };
$("viewAudit").onclick = async () => {
  const s = await getSettings();
  const log = await getAuditLog();
  if (!s.auditLog) add("Audit log is disabled. Enable it in Settings to start recording.", "tool");
  else if (!log.length) add("Audit log is enabled but has no entries yet.", "tool");
  else add(log.map((e) => `${new Date(e.ts).toISOString()} ${e.host} ${e.action}${e.detail ? " — " + e.detail : ""}`).join("\n"), "tool");
};
loadCfg();
