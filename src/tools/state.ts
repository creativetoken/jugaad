import type { ToolContext } from "./types";

export interface Shortcut {
  name: string;
  prompt: string;
}
export interface Settings {
  blockedUrlPatterns: string[];
  shortcuts: Shortcut[];
  alwaysAllowed: string[];
  vision: boolean;
  auditLog: boolean;
  autonomous: boolean;
}

const DEFAULTS: Settings = { blockedUrlPatterns: [], shortcuts: [], alwaysAllowed: [], vision: false, auditLog: false, autonomous: true };

export async function getSettings(): Promise<Settings> {
  const s = (await chrome.storage.local.get("settings")).settings;
  return { ...DEFAULTS, ...s };
}
export async function saveSettings(patch: Partial<Settings>) {
  const cur = await getSettings();
  await chrome.storage.local.set({ settings: { ...cur, ...patch } });
}

export const session = {
  currentTabId: undefined as number | undefined,
  approved: new Set<string>(),
  managedTabs: new Set<number>(),
  groupId: undefined as number | undefined,
  images: new Map<string, string>(),
  imageCounter: 0,
};

export function resetRun() {
  session.currentTabId = undefined;
}

export function storeImage(dataUrl: string): string {
  const id = `img_${++session.imageCounter}`;
  session.images.set(id, dataUrl);
  if (session.images.size > 30) session.images.delete(session.images.keys().next().value!);
  return id;
}

const norm = (s: string) => s.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "");

function patternToRegex(p: string): RegExp {
  let n = norm(p.trim());
  const bareDomain = !n.includes("/");
  if (bareDomain) n += "/*";
  const body = n.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  // A bare domain also covers its subdomains.
  return new RegExp("^" + (bareDomain && !n.startsWith("*") ? "(?:.*\\.)?" : "") + body + "$", "i");
}

export function isBlocked(u: URL, patterns: string[]): boolean {
  const target = norm(u.host + u.pathname + u.search);
  return patterns.filter((p) => p.trim()).some((p) => patternToRegex(p).test(target));
}

/** Throws unless the agent may act on this URL (blocklist, then per-domain approval). */
export async function guardUrl(url: string, ctx: ToolContext): Promise<void> {
  if (url === "about:blank") return;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`Invalid or unsupported URL: ${url || "(empty)"}. Use navigate to open a web page first.`);
  }
  if (!/^https?:$/.test(u.protocol)) throw new Error(`Cannot act on ${u.protocol} pages. Use navigate to open a web page.`);
  const s = await getSettings();
  if (isBlocked(u, s.blockedUrlPatterns)) throw new Error(`Blocked by user policy: ${u.hostname}. Do not retry; tell the user.`);
  const host = u.hostname.replace(/^www\./, "").toLowerCase();
  if (session.approved.has(host) || s.alwaysAllowed.includes(host)) return;
  const d = await ctx.ui.askPermission(host);
  if (d === "deny") throw new Error(`User denied access to ${host}. Do not retry; tell the user.`);
  session.approved.add(host);
  if (d === "always") await saveSettings({ alwaysAllowed: [...s.alwaysAllowed, host] });
}

export async function guardTab(tabId: number, ctx: ToolContext): Promise<void> {
  const tab = await chrome.tabs.get(tabId);
  await guardUrl(tab.url || tab.pendingUrl || "", ctx);
}

export function approveDomains(domains: string[]) {
  for (const d of domains) session.approved.add(d.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0]);
}
