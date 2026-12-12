// Synthetic test data: deterministic (seeded) generators with per-run namespaces so parallel runs never collide.
import { createHash, randomUUID } from "node:crypto";

function rng(seed: string) {
  let h = createHash("sha256").update(seed).digest(); let i = 0;
  return () => { if (i + 4 > h.length) { h = createHash("sha256").update(h).digest(); i = 0; } const v = h.readUInt32BE(i) / 0x100000000; i += 4; return v; };
}
const FIRST = ["Ava", "Noah", "Mia", "Omar", "Zara", "Leo", "Isla", "Kai", "Nia", "Ezra", "Amara", "Theo"];
const LAST = ["Okafor", "Smith", "Nakamura", "Garcia", "Haddad", "Novak", "Silva", "Mensah", "Kowalski", "Reid"];
const CITIES = ["London", "Lagos", "Leeds", "Lisbon", "Lyon", "Nairobi", "Toronto", "Osaka"];

export function luhnCheckDigit(digits: string): number {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) { let d = Number(digits[digits.length - 1 - i]); if (i % 2 === 0) { d *= 2; if (d > 9) d -= 9; } sum += d; }
  return (10 - (sum % 10)) % 10;
}
export function luhnValid(n: string): boolean { return luhnCheckDigit(n.slice(0, -1)) === Number(n.at(-1)); }

export const GENERATORS = ["uuid", "first_name", "last_name", "full_name", "email", "phone_uk", "test_card", "postcode_uk", "city", "int", "date_past", "date_future", "password", "sentence", "iban_test"] as const;

/** Generate a value. `spec` is a generator name, optionally with args: "int:1:100". */
export function generate(spec: string, opts: { namespace?: string; seed?: string } = {}): string {
  const [name, ...args] = spec.split(":");
  const r = rng(opts.seed ?? randomUUID());
  const pick = <T>(a: T[]) => a[Math.floor(r() * a.length)];
  const ns = (opts.namespace ?? "run").replace(/[^a-z0-9]/gi, "").toLowerCase();
  const digits = (n: number) => Array.from({ length: n }, () => Math.floor(r() * 10)).join("");
  switch (name) {
    case "uuid": { const h = createHash("sha256").update(opts.seed ?? randomUUID()).digest("hex"); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`; }
    case "first_name": return pick(FIRST);
    case "last_name": return pick(LAST);
    case "full_name": return `${pick(FIRST)} ${pick(LAST)}`;
    case "email": return `${pick(FIRST).toLowerCase()}.${digits(4)}+${ns}@${args[0] ?? "example.test"}`;   // RFC 2606 reserved TLD
    case "phone_uk": return `+44 7700 9${digits(5)}`;                                                    // Ofcom drama range 07700 900000-900999
    case "test_card": { const body = "411111" + digits(9); return body + luhnCheckDigit(body); }            // Luhn-valid, Visa test BIN
    case "postcode_uk": return `${pick(["SW1A", "EC1A", "M1", "B33", "LS1"])} ${Math.floor(r() * 9) + 1}${pick(["AA", "BB", "XY", "QT"])}`;
    case "city": return pick(CITIES);
    case "int": { const lo = Number(args[0] ?? 0), hi = Number(args[1] ?? 1000); return String(lo + Math.floor(r() * (hi - lo + 1))); }
    case "date_past": return new Date(Date.UTC(2020, 0, 1) + Math.floor(r() * 1800) * 86400000).toISOString().slice(0, 10);
    case "date_future": return new Date(Date.UTC(2027, 0, 1) + Math.floor(r() * 1800) * 86400000).toISOString().slice(0, 10);
    case "password": return `Apx-${digits(4)}-${pick(["Kite", "Moss", "Ember", "Quartz"])}!${digits(2)}`;
    case "sentence": return Array.from({ length: 6 }, () => pick(["quality", "release", "journey", "signal", "evidence", "runner", "stable", "fast"])).join(" ") + ".";
    case "iban_test": return "GB82WEST12345698765432";                                                   // published example IBAN
    default: throw new Error(`Unknown generator '${name}'. Known: ${GENERATORS.join(", ")}`);
  }
}

/** Deterministic masking for copying production-shaped data into test environments. */
export function mask(value: string, kind: "email" | "name" | "card" | "free", salt = "apex"): string {
  const h = createHash("sha256").update(salt + value).digest("hex");
  if (kind === "email") return `user_${h.slice(0, 10)}@masked.test`;
  if (kind === "name") return `Person ${h.slice(0, 6)}`;
  if (kind === "card") return "**** **** **** " + value.replace(/\D/g, "").slice(-4);
  return `[masked:${h.slice(0, 12)}]`;
}
