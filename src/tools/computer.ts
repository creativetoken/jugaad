import { captureViewport, click, ensureAttached, drag, modMask, mouse, pressKey, typeText, viewportScale, wheel } from "./cdp";
import { recorder } from "./gif";
import { cs, csOk, parseRef } from "./page";
import { storeImage } from "./state";
import { withFallback } from "./fallback";
import type { Tool, ToolContext, ToolResult } from "./types";
import { obj, sleep, TAB_ID } from "./util";

const ACTIONS = [
  "screenshot", "left_click", "right_click", "middle_click", "double_click", "triple_click", "mouse_move",
  "left_click_drag", "type", "key", "scroll", "scroll_to", "wait", "zoom",
];

export const computer: Tool = {
  spec: {
    name: "computer",
    description:
      "Control the browser like a person. Coordinates are in screenshot pixels [x,y]. Alternatively pass `ref` (from read_page/find) instead of coordinates for clicks, hover, type, scroll_to — this works without vision. Actions: screenshot; left/right/middle/double/triple click; mouse_move (hover); left_click_drag (start_coordinate -> coordinate); type (text, optional ref to focus first); key (text like 'Enter', 'ctrl+a', 'ArrowDown ArrowDown'); scroll (coordinate, scroll_direction, scroll_amount); scroll_to (ref); wait (duration seconds, max 10); zoom (region [x0,y0,x1,y1] for a detailed crop).",
    parameters: obj(
      {
        action: { type: "string", enum: ACTIONS },
        coordinate: { type: "array", items: { type: "number" }, description: "[x, y]" },
        start_coordinate: { type: "array", items: { type: "number" } },
        ref: { type: "string" },
        text: { type: "string" },
        modifiers: { type: "string", description: "e.g. 'ctrl+shift' for clicks" },
        scroll_direction: { type: "string", enum: ["up", "down", "left", "right"] },
        scroll_amount: { type: "number", description: "Wheel ticks (default 3)" },
        duration: { type: "number" },
        region: { type: "array", items: { type: "number" }, description: "[x0,y0,x1,y1] for zoom" },
        tabId: TAB_ID,
      },
      ["action"],
    ),
  },
  async run(a, ctx) {
    return withFallback(a, ctx, runCdp);
  },
};

async function runCdp(a: any, ctx: ToolContext, tabId: number): Promise<ToolResult> {
    await ensureAttached(tabId);
    const { scale } = await viewportScale(tabId);
    const mods = modMask(a.modifiers);

    // Resolve target to CSS px. Refs in iframes can only be DOM-clicked.
    type Pt = { x: number; y: number } | { frameClick: { frameId: number; local: string } };
    const point = async (): Promise<Pt | null> => {
      if (a.ref) {
        const { frameId, local } = parseRef(a.ref);
        if (frameId) return { frameClick: { frameId, local } };
        const r = await csOk(tabId, { type: "ref_point", ref: local });
        await sleep(100);
        return { x: r.x, y: r.y };
      }
      if (Array.isArray(a.coordinate)) return { x: a.coordinate[0] / scale, y: a.coordinate[1] / scale };
      return null;
    };
    const need = async () => {
      const p = await point();
      if (!p) throw new Error("Provide `coordinate` or `ref`");
      return p;
    };
    const finish = async (msg: string, click?: { x: number; y: number }) => {
      await sleep(300);
      await recorder.capture(tabId, click);
      return msg;
    };

    switch (a.action) {
      case "screenshot":
      case "zoom": {
        const shot = await captureViewport(tabId, a.action === "zoom" ? a.region : undefined);
        const id = storeImage(shot.dataUrl);
        const note = `Screenshot ${shot.width}x${shot.height} (imageId: ${id}). Coordinates for clicks are in this image's pixels.`;
        if (!ctx.vision) return { text: `${note} (Image not shown: the model is configured without vision. Use read_page/find and refs instead.)`, images: [] };
        return { text: note, images: [{ id, dataUrl: shot.dataUrl }] };
      }
      case "left_click":
      case "right_click":
      case "middle_click":
      case "double_click":
      case "triple_click": {
        const p = await need();
        if ("frameClick" in p) {
          await csOk(tabId, { type: "dom_click", ref: p.frameClick.local }, p.frameClick.frameId);
          return finish(`Clicked ${a.ref} (iframe element)`);
        }
        const button = a.action === "right_click" ? "right" : a.action === "middle_click" ? "middle" : "left";
        const count = a.action === "double_click" ? 2 : a.action === "triple_click" ? 3 : 1;
        await click(tabId, p.x, p.y, { button, count, modifiers: mods });
        return finish(`${a.action} at (${Math.round(p.x * scale)}, ${Math.round(p.y * scale)})${a.ref ? ` on ${a.ref}` : ""}`, p);
      }
      case "mouse_move": {
        const p = await need();
        if ("frameClick" in p) throw new Error("Hover is not supported for elements inside iframes");
        await mouse(tabId, "mouseMoved", p.x, p.y, { modifiers: mods });
        return finish(`Moved mouse to (${Math.round(p.x * scale)}, ${Math.round(p.y * scale)})`, p);
      }
      case "left_click_drag": {
        if (!a.start_coordinate || !a.coordinate) throw new Error("left_click_drag needs start_coordinate and coordinate");
        const [x0, y0] = a.start_coordinate, [x1, y1] = a.coordinate;
        await drag(tabId, x0 / scale, y0 / scale, x1 / scale, y1 / scale);
        return finish(`Dragged (${x0},${y0}) -> (${x1},${y1})`, { x: x1 / scale, y: y1 / scale });
      }
      case "type": {
        if (typeof a.text !== "string") throw new Error("`text` required");
        if (a.ref) {
          const { frameId, local } = parseRef(a.ref);
          await csOk(tabId, { type: "focus", ref: local }, frameId);
        }
        await typeText(tabId, a.text);
        return finish(`Typed ${a.text.length} characters`);
      }
      case "key": {
        if (!a.text) throw new Error("`text` required (e.g. 'Enter')");
        for (const combo of String(a.text).trim().split(/\s+/)) await pressKey(tabId, combo);
        return finish(`Pressed ${a.text}`);
      }
      case "scroll": {
        const p = (await point()) as { x: number; y: number } | null;
        const { vw, vh } = await viewportScale(tabId);
        const x = p && "x" in p ? p.x : vw / 2, y = p && "y" in p ? p.y : vh / 2;
        const n = (a.scroll_amount ?? 3) * 100;
        const d = a.scroll_direction ?? "down";
        await wheel(tabId, x, y, d === "left" ? -n : d === "right" ? n : 0, d === "up" ? -n : d === "down" ? n : 0);
        return finish(`Scrolled ${d}`);
      }
      case "scroll_to": {
        if (!a.ref) throw new Error("`ref` required");
        const { frameId, local } = parseRef(a.ref);
        await csOk(tabId, { type: "scroll_to", ref: local }, frameId);
        return finish(`Scrolled ${a.ref} into view`);
      }
      case "wait": {
        await sleep(Math.min(10, Math.max(0, a.duration ?? 1)) * 1000);
        return `Waited ${a.duration ?? 1}s`;
      }
      default:
        throw new Error(`Unknown action ${a.action}`);
    }
}

export { cs };
