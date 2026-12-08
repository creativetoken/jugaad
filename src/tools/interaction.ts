import { ensureAttached, isExtErr, send } from "./cdp";
import { csOk, parseRef } from "./page";
import { session } from "./state";
import { resolveTab } from "./target";
import type { Tool } from "./types";
import { blobToDataUrl, clip, obj, TAB_ID } from "./util";
import { viewportScale } from "./cdp";

export const formInput: Tool = {
  spec: {
    name: "form_input",
    description: "Set the value of a form field by ref: text inputs/textareas/contenteditable (string), select (option text or value), checkbox/radio (boolean), range/date inputs (string).",
    parameters: obj(
      { ref: { type: "string" }, value: { description: "string | number | boolean" }, tabId: TAB_ID },
      ["ref", "value"],
    ),
  },
  async run(a, ctx) {
    const tabId = await resolveTab(a, ctx);
    const { frameId, local } = parseRef(a.ref);
    return (await csOk(tabId, { type: "form_input", ref: local, value: a.value }, frameId)).text;
  },
};

export const fileUpload: Tool = {
  spec: {
    name: "file_upload",
    description:
      "Attach files to an <input type=file> by ref. Each file is given either as `url` (fetched by the extension) or `content_base64`. Files on the user's disk are not accessible.",
    parameters: obj(
      {
        ref: { type: "string" },
        files: {
          type: "array",
          items: obj({ name: { type: "string" }, mimeType: { type: "string" }, url: { type: "string" }, content_base64: { type: "string" } }, ["name"]),
        },
        tabId: TAB_ID,
      },
      ["ref", "files"],
    ),
  },
  async run(a, ctx) {
    const tabId = await resolveTab(a, ctx);
    const files = [];
    for (const f of a.files as any[]) {
      let dataUrl: string;
      if (f.content_base64) dataUrl = `data:${f.mimeType || "application/octet-stream"};base64,${f.content_base64}`;
      else if (f.url) {
        const r = await fetch(f.url, { signal: ctx.signal });
        if (!r.ok) throw new Error(`Fetching ${f.url} failed: ${r.status}`);
        dataUrl = await blobToDataUrl(await r.blob());
      } else throw new Error(`File ${f.name} needs url or content_base64`);
      files.push({ name: f.name, type: f.mimeType, dataUrl });
    }
    const { frameId, local } = parseRef(a.ref);
    return (await csOk(tabId, { type: "set_files", ref: local, files }, frameId)).text;
  },
};

export const uploadImage: Tool = {
  spec: {
    name: "upload_image",
    description:
      "Upload a previously captured screenshot (by imageId) into a file input (`ref`) or drag-and-drop it onto a page location (`coordinate`).",
    parameters: obj(
      {
        imageId: { type: "string" },
        ref: { type: "string" },
        coordinate: { type: "array", items: { type: "number" } },
        filename: { type: "string" },
        tabId: TAB_ID,
      },
      ["imageId"],
    ),
  },
  async run(a, ctx) {
    const tabId = await resolveTab(a, ctx, { guard: true, cdp: true });
    const dataUrl = session.images.get(a.imageId);
    if (!dataUrl) throw new Error(`Unknown imageId ${a.imageId}`);
    const files = [{ name: a.filename || "image.jpg", type: "image/jpeg", dataUrl }];
    if (a.ref) {
      const { frameId, local } = parseRef(a.ref);
      return (await csOk(tabId, { type: "set_files", ref: local, files }, frameId)).text;
    }
    if (Array.isArray(a.coordinate)) {
      const { scale } = await viewportScale(tabId);
      return (await csOk(tabId, { type: "drop_files", x: a.coordinate[0] / scale, y: a.coordinate[1] / scale, files })).text;
    }
    throw new Error("Provide `ref` or `coordinate`");
  },
};

export const javascriptTool: Tool = {
  spec: {
    name: "javascript_tool",
    description:
      "Run JavaScript in the page's main world and return the value of the last expression (top-level await supported). Use for reading state the tree can't show. Do not use it to read secrets, cookies or tokens.",
    parameters: obj({ script: { type: "string" }, tabId: TAB_ID }, ["script"]),
  },
  async run(a, ctx) {
    const tabId = await resolveTab(a, ctx);
    let r: any;
    try {
      await ensureAttached(tabId);
      r = await send(tabId, "Runtime.evaluate", {
        expression: a.script, awaitPromise: true, returnByValue: true, userGesture: true, replMode: true,
      });
    } catch (e) {
      if (!isExtErr(e)) throw e;
      // Debugger blocked (another extension's frame in the page): run via scripting API instead.
      const [res] = await chrome.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        func: async (code: string) => {
          try {
            const v = await (0, eval)(code);
            return { ok: true, v: v === undefined ? undefined : JSON.parse(JSON.stringify(v)) };
          } catch (err) {
            return { ok: false, err: String((err as Error)?.stack ?? err) };
          }
        },
        args: [a.script],
      });
      const out = res?.result as { ok: boolean; v?: unknown; err?: string } | undefined;
      if (!out) return "Error: no result (the page's CSP may block eval)";
      if (!out.ok) return `Error: ${out.err} (fallback mode: no top-level await/REPL semantics; page CSP may block eval)`;
      r = { result: { value: out.v } };
    }
    if (r.exceptionDetails) return `Error: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`;
    const v = r.result?.value;
    return clip(v === undefined ? r.result?.description ?? "undefined" : typeof v === "string" ? v : JSON.stringify(v, null, 1), 20000);
  },
};

export const resizeWindow: Tool = {
  spec: {
    name: "resize_window",
    description: "Resize the browser window containing the tab (pixels). Useful for testing responsive layouts.",
    parameters: obj({ width: { type: "number" }, height: { type: "number" }, tabId: TAB_ID }, ["width", "height"]),
  },
  async run(a, ctx) {
    const tabId = await resolveTab(a, ctx);
    const tab = await chrome.tabs.get(tabId);
    await chrome.windows.update(tab.windowId, { state: "normal", width: Math.round(a.width), height: Math.round(a.height) });
    return `Resized window to ${a.width}x${a.height}`;
  },
};
