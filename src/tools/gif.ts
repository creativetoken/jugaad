import { captureViewport } from "./cdp";
import { dataUrlToBlob } from "./util";

interface Frame { dataUrl: string; click?: { x: number; y: number } }

export const recorder = {
  on: false,
  frames: [] as Frame[],
  async capture(tabId: number, clickCss?: { x: number; y: number }) {
    if (!this.on || this.frames.length >= 100) return;
    const shot = await captureViewport(tabId);
    this.frames.push({ dataUrl: shot.dataUrl, click: clickCss && { x: clickCss.x * shot.scale, y: clickCss.y * shot.scale } });
  },
};

function lzw(indices: Uint8Array, minCode = 8): number[] {
  const clear = 1 << minCode, eoi = clear + 1;
  let codeSize = minCode + 1, next = eoi + 1;
  const dict = new Map<number, number>();
  const out: number[] = [];
  let cur = 0, bits = 0;
  const emit = (c: number) => {
    cur |= c << bits;
    bits += codeSize;
    while (bits >= 8) { out.push(cur & 255); cur >>>= 8; bits -= 8; }
  };
  emit(clear);
  let prefix = indices[0];
  for (let i = 1; i < indices.length; i++) {
    const k = indices[i], key = (prefix << 8) | k, found = dict.get(key);
    if (found !== undefined) { prefix = found; continue; }
    emit(prefix);
    if (next < 4096) {
      dict.set(key, next++);
      if (next - 1 === 1 << codeSize && codeSize < 12) codeSize++;
    } else {
      emit(clear); dict.clear(); next = eoi + 1; codeSize = minCode + 1;
    }
    prefix = k;
  }
  emit(prefix);
  emit(eoi);
  if (bits > 0) out.push(cur & 255);
  return out;
}

/** 6x7x6 colour cube palette (252 colours), no dithering. */
function quantize(rgba: Uint8ClampedArray, n: number): Uint8Array {
  const idx = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const r = Math.round((rgba[i * 4] / 255) * 5), g = Math.round((rgba[i * 4 + 1] / 255) * 6), b = Math.round((rgba[i * 4 + 2] / 255) * 5);
    idx[i] = r * 42 + g * 6 + b;
  }
  return idx;
}

export async function encodeGif(frames: Frame[], maxWidth = 720): Promise<Blob> {
  const first = await createImageBitmap(dataUrlToBlob(frames[0].dataUrl));
  const k = Math.min(1, maxWidth / first.width);
  const W = Math.round(first.width * k), H = Math.round(first.height * k);
  const bytes: number[] = [];
  const u16 = (v: number) => bytes.push(v & 255, (v >> 8) & 255);
  bytes.push(...Array.from("GIF89a").map((c) => c.charCodeAt(0)));
  u16(W); u16(H); bytes.push(0xf7, 0, 0);
  for (let r = 0; r < 6; r++) for (let g = 0; g < 7; g++) for (let b = 0; b < 6; b++) bytes.push(Math.round((r * 255) / 5), Math.round((g * 255) / 6), Math.round((b * 255) / 5));
  for (let i = 252; i < 256; i++) bytes.push(0, 0, 0);
  bytes.push(0x21, 0xff, 0x0b, ...Array.from("NETSCAPE2.0").map((c) => c.charCodeAt(0)), 3, 1, 0, 0, 0);

  const canvas = new OffscreenCanvas(W, H);
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  for (let f = 0; f < frames.length; f++) {
    const bmp = await createImageBitmap(dataUrlToBlob(frames[f].dataUrl));
    ctx.drawImage(bmp, 0, 0, W, H);
    const c = frames[f].click;
    if (c) {
      ctx.strokeStyle = "#ff3b30"; ctx.lineWidth = 3;
      ctx.beginPath(); ctx.arc(c.x * k, c.y * k, 14, 0, Math.PI * 2); ctx.stroke();
    }
    const idx = quantize(ctx.getImageData(0, 0, W, H).data, W * H);
    const delay = f === frames.length - 1 ? 200 : 90; // centiseconds
    bytes.push(0x21, 0xf9, 4, 0, delay & 255, delay >> 8, 0, 0);
    bytes.push(0x2c); u16(0); u16(0); u16(W); u16(H); bytes.push(0, 8);
    const data = lzw(idx);
    for (let i = 0; i < data.length; i += 255) {
      const chunk = data.slice(i, i + 255);
      bytes.push(chunk.length, ...chunk);
    }
    bytes.push(0);
  }
  bytes.push(0x3b);
  return new Blob([new Uint8Array(bytes)], { type: "image/gif" });
}
