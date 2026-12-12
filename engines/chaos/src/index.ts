// Chaos proxy: reverse proxy that injects latency, errors and dropped connections for test environments only.
import { createServer, request, type Server } from "node:http";

export interface Fault { pathPattern?: string; latencyMs?: number; jitterMs?: number; errorRate?: number; errorStatus?: number; dropRate?: number }
export interface ChaosStats { proxied: number; delayed: number; errored: number; dropped: number }

function seeded(seed: number) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 0x100000000); }

export function startChaosProxy(target: string, faults: Fault[], opts: { seed?: number; port?: number; environment?: string } = {}): Promise<{ server: Server; url: string; stats: ChaosStats; setFaults(f: Fault[]): void }> {
  if (/^prod/i.test(opts.environment ?? "")) throw new Error("Chaos injection is refused for production environments");
  const rnd = seeded(opts.seed ?? 42); const stats: ChaosStats = { proxied: 0, delayed: 0, errored: 0, dropped: 0 };
  const t = new URL(target); let active = faults;
  const server = createServer(async (req, res) => {
    const f = active.find(x => !x.pathPattern || new RegExp(x.pathPattern).test(req.url ?? "/"));
    if (f?.dropRate && rnd() < f.dropRate) { stats.dropped++; req.socket.destroy(); return; }
    if (f?.latencyMs) { stats.delayed++; await new Promise(r => setTimeout(r, f.latencyMs! + Math.floor(rnd() * (f.jitterMs ?? 0)))); }
    if (f?.errorRate && rnd() < f.errorRate) { stats.errored++; res.writeHead(f.errorStatus ?? 503, { "content-type": "application/json", "x-apex-chaos": "error" }); return res.end(JSON.stringify({ error: "chaos_injected" })); }
    stats.proxied++;
    const up = request({ hostname: t.hostname, port: t.port, path: req.url, method: req.method, headers: { ...req.headers, host: t.host } }, ur => { res.writeHead(ur.statusCode ?? 502, ur.headers); ur.pipe(res); });
    up.on("error", () => { res.writeHead(502); res.end(); });
    req.pipe(up);
  });
  return new Promise(r => server.listen(opts.port ?? 0, "127.0.0.1", () => { const a = server.address() as any; r({ server, url: `http://127.0.0.1:${a.port}`, stats, setFaults: f => { active = f; } }); }));
}
