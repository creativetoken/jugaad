// Messaging helpers for the content script (one instance per frame).
export function parseRef(ref: string): { frameId: number; local: string } {
  const m = /^f(\d+)\.(.+)$/.exec(ref);
  return m ? { frameId: Number(m[1]), local: m[2] } : { frameId: 0, local: ref };
}

export async function cs(tabId: number, msg: object, frameId = 0): Promise<any> {
  try {
    return await chrome.tabs.sendMessage(tabId, msg, { frameId });
  } catch {
    try {
      // Tab was open before the extension loaded: inject on demand.
      await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, files: ["content.js"] });
      return await chrome.tabs.sendMessage(tabId, msg, { frameId });
    } catch {
      throw new Error("Cannot reach the page (restricted page, or still loading). Try again after the page loads.");
    }
  }
}

export async function csOk(tabId: number, msg: object, frameId = 0): Promise<any> {
  const r = await cs(tabId, msg, frameId);
  if (r?.error) throw new Error(r.error);
  return r;
}

/** Snapshot of the top frame plus child frames. */
export async function fullSnapshot(tabId: number, opts: { filter?: string; depth?: number; maxChars?: number }): Promise<string> {
  const top = await csOk(tabId, { type: "snapshot", header: true, prefix: "", ...opts });
  let out: string = top.text;
  const frames = ((await chrome.webNavigation.getAllFrames({ tabId })) ?? []).filter(
    (f) => f.frameId !== 0 && /^https?:|^about:blank$|^about:srcdoc$/.test(f.url),
  );
  for (const f of frames) {
    try {
      const r = await cs(tabId, { type: "snapshot", prefix: `f${f.frameId}.`, ...opts, maxChars: 6000 }, f.frameId);
      if (r?.text && r.text.trim().split("\n").length > 0 && r.count > 0) out += `\n\n--- iframe ${f.url.slice(0, 100)} (refs prefixed f${f.frameId}.) ---\n${r.text}`;
    } catch { /* inaccessible frame */ }
  }
  return out;
}
