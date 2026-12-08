import { guardUrl, session } from "./state";
import { resolveTab } from "./target";
import type { Tool } from "./types";
import { obj, TAB_ID } from "./util";

export function waitLoaded(tabId: number, timeout = 20000): Promise<void> {
  return new Promise((resolve) => {
    const done = () => { chrome.tabs.onUpdated.removeListener(l); clearTimeout(t); resolve(); };
    const l = (id: number, info: chrome.tabs.TabChangeInfo) => { if (id === tabId && info.status === "complete") done(); };
    const t = setTimeout(done, timeout);
    chrome.tabs.onUpdated.addListener(l);
  });
}

const normalizeUrl = (u: string) => (/^[a-z][a-z0-9+.-]*:/i.test(u) ? u : `https://${u}`);

export const navigate: Tool = {
  spec: {
    name: "navigate",
    description: "Navigate a tab to a URL, or go 'back' / 'forward' / 'reload' in history.",
    parameters: obj({ url: { type: "string", description: "URL, or back | forward | reload" }, tabId: TAB_ID }, ["url"]),
  },
  async run(a, ctx) {
    const tabId = await resolveTab(a, ctx, { guard: false });
    const cmd = String(a.url).toLowerCase();
    const loaded = (async () => {
      if (cmd === "back" || cmd === "forward" || cmd === "reload") {
        const p = waitLoaded(tabId);
        await (cmd === "back" ? chrome.tabs.goBack(tabId) : cmd === "forward" ? chrome.tabs.goForward(tabId) : chrome.tabs.reload(tabId));
        await p;
      } else {
        const url = normalizeUrl(a.url);
        await guardUrl(url, ctx);
        const p = waitLoaded(tabId);
        await chrome.tabs.update(tabId, { url });
        await p;
      }
    })();
    await loaded;
    const t = await chrome.tabs.get(tabId);
    return `Now at ${t.url} — "${t.title}"`;
  },
};

export const tabsContext: Tool = {
  spec: {
    name: "tabs_context",
    description: "List tabs in the current window (id, title, url). Marks the current tab and tabs created by the agent.",
    parameters: obj({}),
  },
  async run() {
    const tabs = await chrome.tabs.query({ currentWindow: true });
    return JSON.stringify(
      tabs.map((t) => ({
        id: t.id, title: t.title, url: t.url, active: t.active,
        current: t.id === session.currentTabId || undefined,
        agentCreated: session.managedTabs.has(t.id!) || undefined,
      })),
      null, 1,
    );
  },
};

export const tabsCreate: Tool = {
  spec: {
    name: "tabs_create",
    description: "Open a new tab (optionally at a URL) in an 'Agent' tab group and make it the current tab.",
    parameters: obj({ url: { type: "string" } }),
  },
  async run(a, ctx) {
    const url = a.url ? normalizeUrl(a.url) : undefined;
    if (url) await guardUrl(url, ctx);
    const tab = await chrome.tabs.create({ url: url ?? "about:blank", active: true });
    session.managedTabs.add(tab.id!);
    session.currentTabId = tab.id;
    try {
      const groupId = await chrome.tabs.group({ tabIds: [tab.id!], ...(session.groupId != null ? { groupId: session.groupId } : {}) });
      session.groupId = groupId;
      await chrome.tabGroups.update(groupId, { title: "Agent", color: "orange" });
    } catch {
      session.groupId = undefined;
    }
    if (url) await waitLoaded(tab.id!);
    const t = await chrome.tabs.get(tab.id!);
    return `Created tab ${tab.id}: ${t.url || "about:blank"}`;
  },
};

export const tabsClose: Tool = {
  spec: {
    name: "tabs_close",
    description: "Close a tab. Only tabs created by the agent (tabs_create) can be closed.",
    parameters: obj({ tabId: { type: "number" } }, ["tabId"]),
  },
  async run(a) {
    if (!session.managedTabs.has(a.tabId)) throw new Error("Can only close tabs created by the agent. Ask the user to close other tabs.");
    await chrome.tabs.remove(a.tabId);
    session.managedTabs.delete(a.tabId);
    if (session.currentTabId === a.tabId) session.currentTabId = undefined;
    return `Closed tab ${a.tabId}`;
  },
};
