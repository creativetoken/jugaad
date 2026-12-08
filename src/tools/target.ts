import { ensureAttached } from "./cdp";
import { guardTab, session } from "./state";
import type { ToolContext } from "./types";

/** Pick the tab to act on, enforce policy, and attach the debugger (needed for input/screenshots/console). */
export async function resolveTab(
  a: { tabId?: number },
  ctx: ToolContext,
  o: { guard?: boolean; cdp?: boolean } = { guard: true },
): Promise<number> {
  let id = a.tabId ?? session.currentTabId;
  if (id == null) {
    const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    id = t?.id;
  }
  if (id == null) throw new Error("No tab available");
  session.currentTabId = id;
  if (o.guard !== false) await guardTab(id, ctx);
  if (o.cdp) await ensureAttached(id);
  else if (o.guard !== false) await ensureAttached(id).catch(() => {}); // start console/network tracking early
  return id;
}
