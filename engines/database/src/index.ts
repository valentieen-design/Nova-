// Database validation for end-to-end tests: verify that a UI or API action really changed the system of record.
// Read-only by default (single SELECT/WITH statement, read-only transaction, statement timeout). Parameters are bound,
// never concatenated. Connection strings come from secret variables and are redacted from every message.
import pg from "pg";

export interface DbResult { rows: Array<Record<string, unknown>>; rowCount: number; fields: string[]; ms: number }
const READ_ONLY = /^\s*(select|with)\b/i;

export function assertReadOnly(sql: string) {
  // Strip comments and quoted literals/identifiers first, so a ';' or keyword inside a string cannot fool the checks.
  const body = sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, " ").replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|\$(\w*)\$[\s\S]*?\$\1\$/g, "''").trim().replace(/;\s*$/, "");
  if (!READ_ONLY.test(body)) throw new Error("db_query is read-only: only a single SELECT or WITH statement is allowed (set options.allowWrite for fixtures)");
  if (body.includes(";")) throw new Error("db_query accepts exactly one statement");
  // Data-modifying CTEs, SELECT INTO and row locks are writes too (defence in depth; the transaction is also READ ONLY).
  const w = /\b(insert|update|delete|merge|drop|alter|create|truncate|grant|revoke|copy|call|do|vacuum|lock|into|nextval|setval)\b|\bfor\s+(update|share|no\s+key|key)\b/i.exec(body);
  if (w) throw new Error(`db_query is read-only: '${w[0]}' is not allowed`);
}

export async function pgQuery(connectionString: string, sql: string, params: unknown[] = [], o: { allowWrite?: boolean; timeoutMs?: number } = {}): Promise<DbResult> {
  if (!o.allowWrite) assertReadOnly(sql);
  const c = new pg.Client({ connectionString, statement_timeout: o.timeoutMs ?? 10000, query_timeout: (o.timeoutMs ?? 10000) + 1000, connectionTimeoutMillis: 5000 });
  const t0 = performance.now();
  await c.connect();
  try {
    if (!o.allowWrite) await c.query("BEGIN READ ONLY");
    const r = await c.query({ text: sql, values: params });
    if (!o.allowWrite) await c.query("ROLLBACK");
    return { rows: r.rows, rowCount: r.rowCount ?? r.rows.length, fields: r.fields.map(f => f.name), ms: performance.now() - t0 };
  } finally { await c.end(); }
}
