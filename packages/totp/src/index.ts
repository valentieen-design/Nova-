// RFC 6238 TOTP / RFC 4226 HOTP for MFA journeys. Secrets are base32 (RFC 4648) as issued by authenticator QR codes.
import { createHmac } from "node:crypto";

export function base32Decode(input: string): Buffer {
  const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = input.toUpperCase().replace(/=+$/, "").replace(/\s+/g, "");
  let bits = 0, value = 0; const out: number[] = [];
  for (const ch of clean) {
    const i = alpha.indexOf(ch);
    if (i < 0) throw new Error(`Invalid base32 character '${ch}'`);
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}

export function hotp(key: Buffer, counter: number, digits = 6, algo: "sha1" | "sha256" | "sha512" = "sha1"): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac(algo, key).update(msg).digest();
  const off = h[h.length - 1] & 0x0f;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 10 ** digits).padStart(digits, "0");
}

/** secret: base32 string, or "raw:<ascii>" for test vectors. */
export function totp(secret: string, opts: { time?: number; step?: number; digits?: number; algo?: "sha1" | "sha256" | "sha512" } = {}): string {
  const key = secret.startsWith("raw:") ? Buffer.from(secret.slice(4), "ascii") : base32Decode(secret);
  const t = Math.floor((opts.time ?? Date.now()) / 1000 / (opts.step ?? 30));
  return hotp(key, t, opts.digits ?? 6, opts.algo ?? "sha1");
}
