import { blobToDataUrl, b64ToBytes } from "./util";

export interface ConsoleEntry { level: string; text: string; ts: number }
export interface NetEntry {
  url: string; method: string; type?: string; status?: number; mime?: string; error?: string; authHeader?: string;
  seq?: number; tabId?: number; ts?: number; headers?: Record<string, string>; postData?: string;
}
// network: the current page's requests (cleared on navigation, as before). history: every request since the
// debugger attached, kept across navigations, with request headers and bodies, for callers that map an app.
interface TabState { console: ConsoleEntry[]; network: Map<string, NetEntry>; history: NetEntry[] }

const states = new Map<number, TabState>();
const CAP = 500;
const HISTORY_CAP = 5000;
const BODY_CAP = 64 * 1024;
let netSeq = 0;

export const send = <T = any>(tabId: number, method: string, params?: object): Promise<T> =>
  chrome.debugger.sendCommand({ tabId }, method, params) as Promise<T>;

export async function ensureAttached(tabId: number): Promise<void> {
  if (states.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
  } catch (e) {
    // Our own earlier session may still be attached (panel was reloaded): carry on.
    if (!/already attached/i.test((e as Error).message)) throw e;
  }
  states.set(tabId, { console: [], network: new Map(), history: [] });
  for (const d of ["Page", "Runtime", "Network", "Log"]) await send(tabId, `${d}.enable`).catch(() => {});
}

export const tabState = (tabId: number) => states.get(tabId);

/** Every tab the debugger is attached to, for reading history across tabs. */
export const allTabStates = () => [...states.entries()];

const clipBody = (s?: string) => (s && s.length > BODY_CAP ? s.slice(0, BODY_CAP) + `…[truncated, ${s.length} bytes]` : s);

// read_network_requests (debug.ts) exposes `headers`/`postData` for general app-mapping use. Credential
// material doesn't belong in that general-purpose dump: callers who specifically need the auth header
// already get it via the dedicated `authHeader` field (session.ts/auth.ts), captured separately below.
const SENSITIVE_HEADER = /^(authorization|cookie|proxy-authorization|x-api-key|x-auth-token)$/i;
const redactHeaders = (h: Record<string, string>): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) out[k] = SENSITIVE_HEADER.test(k) ? "[redacted]" : v;
  return out;
};
const SENSITIVE_BODY_FIELD = /\b(password|passwd|pwd|secret|token|api[_-]?key)\b"?\s*[=:]\s*(?:"((?:[^"\\]|\\.)*)"|([^&\n,}]+))/gi;
const redactBody = (s?: string) => s?.replace(SENSITIVE_BODY_FIELD, (m) => m.slice(0, m.search(/[=:]/) + 1) + "[redacted]");

/** Chrome refuses debugger access to tabs hosting another extension's frame (password managers etc). */
export const isExtErr = (e: unknown) => /different extension|Cannot access (a )?chrome/i.test(String((e as Error)?.message ?? e));

/** Drop and re-create the debugger session; true if CDP works afterwards. */
export async function reattach(tabId: number): Promise<boolean> {
  await chrome.debugger.detach({ tabId }).catch(() => {});
  states.delete(tabId);
  try {
    await ensureAttached(tabId);
    await send(tabId, "Page.getLayoutMetrics");
    return true;
  } catch {
    return false;
  }
}

const fmtArg = (a: any) =>
  a.value !== undefined ? (typeof a.value === "object" ? JSON.stringify(a.value) : String(a.value)) : a.description ?? a.type;

chrome.debugger.onEvent.addListener((src, method, p: any) => {
  const st = src.tabId != null ? states.get(src.tabId) : undefined;
  if (!st) return;
  const pushConsole = (e: ConsoleEntry) => {
    st.console.push(e);
    if (st.console.length > CAP) st.console.shift();
  };
  switch (method) {
    case "Runtime.consoleAPICalled":
      pushConsole({ level: p.type === "warning" ? "warn" : p.type, text: p.args.map(fmtArg).join(" "), ts: Date.now() });
      break;
    case "Runtime.exceptionThrown":
      pushConsole({ level: "error", text: p.exceptionDetails.exception?.description ?? p.exceptionDetails.text, ts: Date.now() });
      break;
    case "Log.entryAdded":
      pushConsole({ level: p.entry.level, text: `${p.entry.text}${p.entry.url ? ` (${p.entry.url})` : ""}`, ts: Date.now() });
      break;
    case "Page.frameNavigated":
      if (!p.frame.parentId) {
        st.console.length = 0;
        st.network.clear();
      }
      break;
    case "Network.requestWillBeSent": {
      const h = p.request.headers ?? {};
      const authHeader = h.Authorization ?? h.authorization;
      const entry: NetEntry = {
        url: p.request.url, method: p.request.method, type: p.type, authHeader,
        seq: ++netSeq, tabId: src.tabId, ts: Date.now(), headers: redactHeaders(h), postData: redactBody(clipBody(p.request.postData)),
      };
      st.network.set(p.requestId, entry); // the same object, so responses update both views
      if (st.network.size > CAP) st.network.delete(st.network.keys().next().value!);
      st.history.push(entry);
      if (st.history.length > HISTORY_CAP) st.history.shift();
      if (p.request.hasPostData && !p.request.postData && src.tabId != null) {
        // Large or multipart bodies aren't inlined in the event: ask for them.
        send<{ postData: string }>(src.tabId, "Network.getRequestPostData", { requestId: p.requestId })
          .then((r) => { entry.postData = redactBody(clipBody(r.postData)); })
          .catch(() => {});
      }
      break;
    }
    case "Network.responseReceived": {
      const n = st.network.get(p.requestId);
      if (n) Object.assign(n, { status: p.response.status, mime: p.response.mimeType });
      break;
    }
    case "Network.loadingFailed": {
      const n = st.network.get(p.requestId);
      if (n) n.error = p.errorText;
      break;
    }
  }
});
chrome.debugger.onDetach.addListener((src) => {
  if (src.tabId != null) states.delete(src.tabId);
});

// ---------- screenshots ----------
const MAX_W = 1280;

export interface Shot { dataUrl: string; width: number; height: number; scale: number }

/** Screenshot coordinates = CSS viewport pixels * scale. */
export async function viewportScale(tabId: number): Promise<{ vw: number; vh: number; scale: number }> {
  const m = await send(tabId, "Page.getLayoutMetrics");
  const v = m.cssVisualViewport ?? m.visualViewport;
  return { vw: v.clientWidth, vh: v.clientHeight, scale: Math.min(1, MAX_W / v.clientWidth) };
}

export async function captureViewport(tabId: number, region?: number[]): Promise<Shot> {
  const { vw, vh, scale } = await viewportScale(tabId);
  const shot = await send(tabId, "Page.captureScreenshot", { format: "png" });
  const bmp = await createImageBitmap(new Blob([b64ToBytes(shot.data) as BlobPart], { type: "image/png" }));
  const k = bmp.width / vw; // device px per CSS px
  let sx = 0, sy = 0, sw = bmp.width, sh = bmp.height;
  let outW = Math.round(vw * scale), outH = Math.round(vh * scale);
  if (region && region.length === 4) {
    const [x0, y0, x1, y1] = region;
    sx = (x0 / scale) * k; sy = (y0 / scale) * k; sw = ((x1 - x0) / scale) * k; sh = ((y1 - y0) / scale) * k;
    outW = Math.max(1, Math.round(Math.min(1000, (x1 - x0) * 2)));
    outH = Math.max(1, Math.round((outW * (y1 - y0)) / Math.max(1, x1 - x0)));
  }
  const canvas = new OffscreenCanvas(outW, outH);
  canvas.getContext("2d")!.drawImage(bmp, sx, sy, sw, sh, 0, 0, outW, outH);
  const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.7 });
  return { dataUrl: await blobToDataUrl(blob), width: outW, height: outH, scale };
}

// ---------- input ----------
export const MOD: Record<string, number> = { alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, shift: 8 };
export const modMask = (s?: string) => (s ?? "").split(/[+,\s]+/).reduce((m, p) => m | (MOD[p.toLowerCase()] ?? 0), 0);

export async function mouse(tabId: number, type: string, x: number, y: number, extra: object = {}) {
  await send(tabId, "Input.dispatchMouseEvent", { type, x, y, ...extra });
}

export async function click(tabId: number, x: number, y: number, o: { button?: "left" | "right" | "middle"; count?: number; modifiers?: number } = {}) {
  const button = o.button ?? "left", modifiers = o.modifiers ?? 0;
  await mouse(tabId, "mouseMoved", x, y, { modifiers });
  for (let i = 1; i <= (o.count ?? 1); i++) {
    await mouse(tabId, "mousePressed", x, y, { button, clickCount: i, modifiers });
    await mouse(tabId, "mouseReleased", x, y, { button, clickCount: i, modifiers });
  }
}

export async function drag(tabId: number, x0: number, y0: number, x1: number, y1: number) {
  await mouse(tabId, "mouseMoved", x0, y0);
  await mouse(tabId, "mousePressed", x0, y0, { button: "left", clickCount: 1 });
  const steps = 8;
  for (let i = 1; i <= steps; i++)
    await mouse(tabId, "mouseMoved", x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps, { button: "left", buttons: 1 });
  await mouse(tabId, "mouseReleased", x1, y1, { button: "left", clickCount: 1 });
}

export async function wheel(tabId: number, x: number, y: number, dx: number, dy: number) {
  await mouse(tabId, "mouseWheel", x, y, { deltaX: dx, deltaY: dy });
}

export async function typeText(tabId: number, text: string) {
  await send(tabId, "Input.insertText", { text });
}

const NAMED: Record<string, { key: string; code: string; vk: number; text?: string }> = {
  enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  return: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", vk: 9 },
  escape: { key: "Escape", code: "Escape", vk: 27 },
  esc: { key: "Escape", code: "Escape", vk: 27 },
  backspace: { key: "Backspace", code: "Backspace", vk: 8 },
  delete: { key: "Delete", code: "Delete", vk: 46 },
  space: { key: " ", code: "Space", vk: 32, text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  up: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  down: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  left: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  right: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  home: { key: "Home", code: "Home", vk: 36 },
  end: { key: "End", code: "End", vk: 35 },
  pageup: { key: "PageUp", code: "PageUp", vk: 33 },
  pagedown: { key: "PageDown", code: "PageDown", vk: 34 },
};
const EDIT_CMDS: Record<string, string> = { a: "selectAll", c: "copy", v: "paste", x: "cut", z: "undo" };

/** combo like "Enter", "ctrl+a", "shift+Tab". */
export async function pressKey(tabId: number, combo: string) {
  const parts = combo.split("+").filter(Boolean);
  const keyName = parts.pop() ?? combo;
  const modifiers = parts.reduce((m, p) => m | (MOD[p.toLowerCase()] ?? 0), 0);
  const named = NAMED[keyName.toLowerCase()];
  const ch = keyName.length === 1 ? keyName : "";
  const info = named ?? {
    key: ch || keyName,
    code: /[a-z]/i.test(ch) ? `Key${ch.toUpperCase()}` : /\d/.test(ch) ? `Digit${ch}` : "",
    vk: ch ? ch.toUpperCase().charCodeAt(0) : 0,
    text: ch || undefined,
  };
  const hasCmdMod = (modifiers & (2 | 4)) !== 0;
  const commands = hasCmdMod && ch ? (EDIT_CMDS[ch.toLowerCase()] ? [EDIT_CMDS[ch.toLowerCase()]] : undefined) : undefined;
  const text = hasCmdMod ? undefined : info.text;
  await send(tabId, "Input.dispatchKeyEvent", {
    type: text ? "keyDown" : "rawKeyDown",
    modifiers, key: info.key, code: info.code, windowsVirtualKeyCode: info.vk, nativeVirtualKeyCode: info.vk, text, commands,
  });
  await send(tabId, "Input.dispatchKeyEvent", {
    type: "keyUp", modifiers, key: info.key, code: info.code, windowsVirtualKeyCode: info.vk, nativeVirtualKeyCode: info.vk,
  });
}
