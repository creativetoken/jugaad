import { allTabStates, tabState, type NetEntry } from "./cdp";
import { resolveTab } from "./target";
import type { Tool } from "./types";
import { clip, obj, TAB_ID } from "./util";

const matcher = (p?: string) => {
  if (!p) return () => true;
  try { const re = new RegExp(p, "i"); return (s: string) => re.test(s); }
  catch { return (s: string) => s.toLowerCase().includes(p.toLowerCase()); }
};

// `arr.slice(-0)` is `arr.slice(0)` (the whole array), so a caller-supplied `limit: 0` (meaning
// "no rows") can't go through `slice(-n)` directly; this clamps instead of relying on unary negation.
const takeLast = <T>(arr: T[], n: number): T[] => arr.slice(Math.max(0, arr.length - n));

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
    rows = takeLast(rows, a.limit ?? 100);
    if (a.clear) st.console.length = 0;
    return rows.length ? clip(rows.map((e) => `[${e.level}] ${e.text}`).join("\n"), 20000) : "No matching console messages.";
  },
};

export const readNetwork: Tool = {
  spec: {
    name: "read_network_requests",
    description:
      "List network requests (method, status, url) captured since the agent first touched this tab. Cleared on navigation. Filter with `urlPattern` (regex). " +
      "With history=true, read every request since capture started, across navigations; with all_tabs=true, from every captured tab. " +
      "With details=true, return a JSON array with each request's seq, tabId, request headers and body; pass after=<last seq seen> to read only newer ones.",
    parameters: obj({
      urlPattern: { type: "string" },
      limit: { type: "number", description: "Default 100 (most recent); with details, default 1000" },
      clear: { type: "boolean" },
      history: { type: "boolean", description: "Include requests from earlier pages of this tab (not cleared on navigation)" },
      all_tabs: { type: "boolean", description: "Read the history of every captured tab (implies history)" },
      details: { type: "boolean", description: "JSON output with request headers and bodies" },
      after: { type: "number", description: "Only requests with seq greater than this" },
      max_chars: { type: "number", description: "Output cap, default 20000, at most 2000000" },
      tabId: TAB_ID,
    }),
  },
  async run(a, ctx) {
    const ok = matcher(a.urlPattern);
    const history = a.history || a.all_tabs;
    let source: NetEntry[];
    let tabId: number | undefined;
    if (a.all_tabs) {
      source = allTabStates().flatMap(([, st]) => st.history);
      source.sort((x, y) => (x.seq ?? 0) - (y.seq ?? 0));
    } else {
      tabId = await resolveTab(a, ctx, { guard: true, cdp: true });
      const st = tabState(tabId)!;
      source = history ? st.history : [...st.network.values()];
    }
    const after = Number(a.after ?? 0);
    const rows = takeLast(source.filter((n) => ok(n.url) && (n.seq ?? 0) > after), a.limit ?? (a.details ? 1000 : 100));
    if (a.clear) {
      if (a.all_tabs) for (const [, st] of allTabStates()) { st.history.length = 0; st.network.clear(); }
      else {
        const st = tabState(tabId!)!;
        st.network.clear();
        if (history) st.history.length = 0;
      }
    }
    const cap = Math.min(Number(a.max_chars) || 20000, 2_000_000);
    if (a.details) {
      const out = rows.map((n) => ({
        seq: n.seq, tabId: n.tabId, ts: n.ts, method: n.method, url: n.url, status: n.status, mime: n.mime, type: n.type,
        error: n.error, headers: n.headers, postData: n.postData,
      }));
      return clip(JSON.stringify(out), cap);
    }
    return rows.length
      ? clip(rows.map((n) => `${n.method} ${n.status ?? (n.error ? "FAILED " + n.error : "pending")} ${n.url.slice(0, 200)}`).join("\n"), cap)
      : "No matching requests.";
  },
};
