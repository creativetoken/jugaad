// RFC 6238 TOTP, computed locally — the seed never leaves this function.
function base32decode(input: string): Uint8Array {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = input.toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const c of clean) {
    const idx = alphabet.indexOf(c);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return new Uint8Array(out);
}

async function hmacSha1(key: Uint8Array, msg: Uint8Array): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey("raw", key as BufferSource, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, msg as BufferSource));
}

export async function totp(secretBase32: string, opts: { digits?: number; period?: number; timestamp?: number } = {}) {
  const digits = opts.digits ?? 6, period = opts.period ?? 30;
  const t = Math.floor((opts.timestamp ?? Date.now()) / 1000);
  const counter = Math.floor(t / period);
  const secondsRemaining = period - (t % period);
  const buf = new ArrayBuffer(8);
  new DataView(buf).setUint32(4, counter); // low 32 bits; high 32 bits stay 0 until year ~2106
  const hmac = await hmacSha1(base32decode(secretBase32), new Uint8Array(buf));
  const o = hmac[hmac.length - 1] & 0xf;
  const code =
    (((hmac[o] & 0x7f) << 24) | ((hmac[o + 1] & 0xff) << 16) | ((hmac[o + 2] & 0xff) << 8) | (hmac[o + 3] & 0xff)) % 10 ** digits;
  return { code: String(code).padStart(digits, "0"), secondsRemaining };
}

/** If the current code is about to expire, wait for the next window so it survives form submission. */
export async function freshTotp(secret: string, minRemaining = 5): Promise<string> {
  let r = await totp(secret);
  if (r.secondsRemaining < minRemaining) {
    await new Promise((res) => setTimeout(res, (r.secondsRemaining + 1) * 1000));
    r = await totp(secret);
  }
  return r.code;
}
