import { isExtErr, reattach } from "./cdp";
import { csOk, parseRef } from "./page";
import { storeImage } from "./state";
import { resolveTab } from "./target";
import type { ToolContext, ToolResult } from "./types";
import { dataUrlToBlob, blobToDataUrl, sleep } from "./util";

const NOTE =
  "[fallback mode: Chrome's debugger can't attach to this tab, usually because another extension (e.g. a password manager) injected a frame. Using DOM-level actions; hover/drag/zoom-quality are limited.]";

/** Run the CDP implementation; on the 'different extension' error retry once, then use DOM fallbacks. */
export async function withFallback(
  a: any,
  ctx: ToolContext,
  runCdp: (a: any, ctx: ToolContext, tabId: number) => Promise<ToolResult>,
): Promise<ToolResult> {
  const tabId = await resolveTab(a, ctx); // policy check + best-effort attach
  try {
    return await runCdp(a, ctx, tabId);
  } catch (e) {
    if (!isExtErr(e)) throw e;
    if (await reattach(tabId)) {
      try {
        return await runCdp(a, ctx, tabId);
      } catch (e2) {
        if (!isExtErr(e2)) throw e2;
      }
    }
  }
  const r = await fallbackComputer(a, ctx, tabId);
  return typeof r === "string" ? `${r} ${NOTE}` : { ...r, text: `${r.text} ${NOTE}` };
}

async function fallbackShot(tabId: number, region?: number[]) {
  const tab = await chrome.tabs.get(tabId);
  if (!tab.active) await chrome.tabs.update(tabId, { active: true });
  const url = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
  const vp = await csOk(tabId, { type: "viewport" });
  const bmp = await createImageBitmap(dataUrlToBlob(url));
  const scale = Math.min(1, 1280 / vp.w);
  const k = bmp.width / vp.w;
  let sx = 0, sy = 0, sw = bmp.width, sh = bmp.height;
  let outW = Math.round(vp.w * scale), outH = Math.round(vp.h * scale);
  if (region?.length === 4) {
    const [x0, y0, x1, y1] = region;
    sx = (x0 / scale) * k; sy = (y0 / scale) * k; sw = ((x1 - x0) / scale) * k; sh = ((y1 - y0) / scale) * k;
    outW = Math.max(1, Math.round(Math.min(1000, (x1 - x0) * 2)));
    outH = Math.max(1, Math.round((outW * (y1 - y0)) / Math.max(1, x1 - x0)));
  }
  const canvas = new OffscreenCanvas(outW, outH);
  canvas.getContext("2d")!.drawImage(bmp, sx, sy, sw, sh, 0, 0, outW, outH);
  const dataUrl = await blobToDataUrl(await canvas.convertToBlob({ type: "image/jpeg", quality: 0.7 }));
  return { dataUrl, width: outW, height: outH, scale };
}

async function fallbackComputer(a: any, ctx: ToolContext, tabId: number): Promise<ToolResult> {
  const vpScale = async () => Math.min(1, 1280 / (await csOk(tabId, { type: "viewport" })).w);
  const done = async (msg: string) => { await sleep(300); return msg; };

  switch (a.action) {
    case "screenshot":
    case "zoom": {
      const shot = await fallbackShot(tabId, a.action === "zoom" ? a.region : undefined);
      const id = storeImage(shot.dataUrl);
      const note = `Screenshot ${shot.width}x${shot.height} (imageId: ${id}).`;
      return ctx.vision ? { text: note, images: [{ id, dataUrl: shot.dataUrl }] } : { text: `${note} (Image not shown: model has no vision.)`, images: [] };
    }
    case "left_click":
    case "right_click":
    case "middle_click":
    case "double_click":
    case "triple_click": {
      const count = a.action === "double_click" ? 2 : a.action === "triple_click" ? 3 : 1;
      const button = a.action === "right_click" ? "right" : a.action === "middle_click" ? "middle" : "left";
      if (a.ref) {
        const { frameId, local } = parseRef(a.ref);
        if (button === "left" && count === 1) {
          await csOk(tabId, { type: "dom_click", ref: local }, frameId);
          return done(`Clicked ${a.ref}`);
        }
        const p = await csOk(tabId, { type: "ref_point", ref: local }, frameId);
        await csOk(tabId, { type: "click_at", x: p.x, y: p.y, count, button }, frameId);
        return done(`${a.action} on ${a.ref}`);
      }
      if (!Array.isArray(a.coordinate)) throw new Error("Provide `coordinate` or `ref`");
      const sc = await vpScale();
      const r = await csOk(tabId, { type: "click_at", x: a.coordinate[0] / sc, y: a.coordinate[1] / sc, count, button });
      return done(`${a.action} at (${a.coordinate[0]}, ${a.coordinate[1]}) → ${r.text}`);
    }
    case "type": {
      if (typeof a.text !== "string") throw new Error("`text` required");
      if (a.ref) {
        const { frameId, local } = parseRef(a.ref);
        await csOk(tabId, { type: "focus", ref: local }, frameId);
        await csOk(tabId, { type: "insert_text", text: a.text }, frameId);
      } else await csOk(tabId, { type: "insert_text", text: a.text });
      return done(`Typed ${a.text.length} characters`);
    }
    case "key": {
      if (!a.text) throw new Error("`text` required");
      for (const combo of String(a.text).trim().split(/\s+/)) await csOk(tabId, { type: "key", combo });
      return done(`Pressed ${a.text}`);
    }
    case "scroll": {
      const n = (a.scroll_amount ?? 3) * 100, d = a.scroll_direction ?? "down";
      await csOk(tabId, { type: "scroll_by", dx: d === "left" ? -n : d === "right" ? n : 0, dy: d === "up" ? -n : d === "down" ? n : 0 });
      return done(`Scrolled ${d}`);
    }
    case "scroll_to": {
      const { frameId, local } = parseRef(a.ref);
      await csOk(tabId, { type: "scroll_to", ref: local }, frameId);
      return done(`Scrolled ${a.ref} into view`);
    }
    case "wait":
      await sleep(Math.min(10, Math.max(0, a.duration ?? 1)) * 1000);
      return `Waited ${a.duration ?? 1}s`;
    default:
      throw new Error(`Action "${a.action}" needs the debugger, which is unavailable on this tab right now. Try again after the page settles, or use ref-based clicks.`);
  }
}
