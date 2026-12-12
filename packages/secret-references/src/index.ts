// Secrets are resolved only inside the runner; everything that leaves it is redacted.

export interface SecretRef { provider: "vault" | "aws-sm" | "gcp-sm" | "env"; path: string; version?: string }

const PATTERNS: Array<[RegExp, string]> = [
  [/(authorization:\s*)(bearer|basic)\s+[^\s"',]+/gi, "$1$2 [REDACTED]"],
  [/("?(?:password|passwd|secret|token|api[_-]?key|client_secret)"?\s*[:=]\s*"?)[^"\s,}]+/gi, "$1[REDACTED]"],
  [/\b(?:\d[ -]?){13,19}\b/g, "[REDACTED_PAN]"],                 // card-number-like digit runs
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, "[REDACTED_JWT]"],
];

export class Redactor {
  private literals: string[] = [];
  /** Register resolved secret values so exact matches are scrubbed too. */
  track(value: string) { if (value && value.length >= 4) this.literals.push(value); }
  redact(text: string): string {
    let out = text;
    for (const lit of this.literals) out = out.split(lit).join("[REDACTED]");
    for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
    return out;
  }
}

export function resolveRef(ref: SecretRef, env: Record<string, string | undefined> = process.env): string {
  if (ref.provider !== "env") throw new Error(`Provider ${ref.provider} requires the secret-manager adapter`);
  const v = env[ref.path];
  if (v === undefined) throw new Error(`Secret ${ref.path} not found`);
  return v;
}
