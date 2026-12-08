import { tabState } from "./cdp";
import { resolveTab } from "./target";
import type { Tool } from "./types";
import { clip, obj, TAB_ID } from "./util";

const matcher = (p?: string) => {
  if (!p) return () => true;
  try { const re = new RegExp(p, "i"); return (s: string) => re.test(s); }
  catch { return (s: string) => s.toLowerCase().includes(p.toLowerCase()); }
};

export const readConsole: Tool = {
  spec: {
    name: "read_console_messages",
    description:
      "Read browser console output (log/warn/error, uncaught exceptions) captured since the agent first touched this tab. Cleared on navigation. Use `pattern` (regex) to filter.",
    parameters: obj({
      pattern: { type: "string" },
      onlyErrors: { type: "boolean" },
      limit: { type: "number", description: "Default 100 (most recent)" },
      clear: { type: "boolean", description: "Clear the buffer after reading" },
      tabId: TAB_ID,
    }),
  },
  async run(a, ctx) {
    const tabId = await resolveTab(a, ctx, { guard: true, cdp: true });
    const st = tabState(tabId)!;
    const ok = matcher(a.pattern);
    let rows = st.console.filter((e) => ok(e.text) && (!a.onlyErrors || e.level === "error"));
    rows = rows.slice(-(a.limit ?? 100));
    if (a.clear) st.console.length = 0;
    return rows.length ? clip(rows.map((e) => `[${e.level}] ${e.text}`).join("\n"), 20000) : "No matching console messages.";
  },
};

export const readNetwork: Tool = {
  spec: {
    name: "read_network_requests",
    description: "List network requests (method, status, url) captured since the agent first touched this tab. Cleared on navigation. Filter with `urlPattern` (regex).",
    parameters: obj({
      urlPattern: { type: "string" },
      limit: { type: "number", description: "Default 100 (most recent)" },
      clear: { type: "boolean" },
      tabId: TAB_ID,
    }),
  },
  async run(a, ctx) {
    const tabId = await resolveTab(a, ctx, { guard: true, cdp: true });
    const st = tabState(tabId)!;
    const ok = matcher(a.urlPattern);
    const rows = [...st.network.values()].filter((n) => ok(n.url)).slice(-(a.limit ?? 100));
    if (a.clear) st.network.clear();
    return rows.length
      ? clip(rows.map((n) => `${n.method} ${n.status ?? (n.error ? "FAILED " + n.error : "pending")} ${n.url.slice(0, 200)}`).join("\n"), 20000)
      : "No matching requests.";
  },
};
