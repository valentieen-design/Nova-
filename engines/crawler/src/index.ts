// Link crawler: same-origin BFS over HTML pages, verifies every discovered link and asset. Read-only GET/HEAD.
export interface CrawlOptions { maxPages?: number; maxDepth?: number; timeoutMs?: number; concurrency?: number; checkExternal?: boolean; exclude?: RegExp[]; headers?: Record<string, string> }
export interface LinkResult { url: string; status: number | "network_error"; foundOn: string[]; ms: number; kind: "page" | "asset" | "external" }
export interface CrawlReport { pagesCrawled: number; linksChecked: number; broken: LinkResult[]; slow: LinkResult[]; results: LinkResult[] }

const LINK_RE = /\b(?:href|src)\s*=\s*["']([^"'#]+)(?:#[^"']*)?["']/gi;

export async function crawl(start: string, o: CrawlOptions = {}): Promise<CrawlReport> {
  const origin = new URL(start).origin;
  const maxPages = o.maxPages ?? 50, maxDepth = o.maxDepth ?? 3;
  const results = new Map<string, LinkResult>();
  const foundOn = new Map<string, Set<string>>();
  const queue: Array<[string, number]> = [[start, 0]];
  const visitedPages = new Set<string>();
  const check = async (url: string, kind: LinkResult["kind"]): Promise<{ r: LinkResult; html?: string }> => {
    const t0 = performance.now();
    try {
      const res = await fetch(url, { headers: o.headers, redirect: "follow", signal: AbortSignal.timeout(o.timeoutMs ?? 10000) });
      const html = (res.headers.get("content-type") ?? "").includes("text/html") && kind === "page" ? await res.text() : (await res.arrayBuffer(), undefined);
      return { r: { url, status: res.status, foundOn: [], ms: performance.now() - t0, kind }, html };
    } catch { return { r: { url, status: "network_error", foundOn: [], ms: performance.now() - t0, kind } }; }
  };
  while (queue.length && visitedPages.size < maxPages) {
    const [url, depth] = queue.shift()!;
    if (visitedPages.has(url)) continue; visitedPages.add(url);
    const { r, html } = await check(url, "page"); results.set(url, r);
    if (!html || depth >= maxDepth) continue;
    const links = [...html.matchAll(LINK_RE)].map(m => { try { return new URL(m[1], url).toString(); } catch { return undefined; } })
      .filter((u): u is string => !!u && /^https?:/.test(u) && !(o.exclude ?? []).some(re => re.test(u)));
    const toCheck: Array<[string, LinkResult["kind"]]> = [];
    for (const l of new Set(links)) {
      (foundOn.get(l) ?? foundOn.set(l, new Set()).get(l)!).add(url);
      const same = new URL(l).origin === origin;
      const isAsset = /\.(css|js|png|jpe?g|gif|svg|ico|woff2?|pdf)(\?|$)/i.test(l);
      if (same && !isAsset) { if (!visitedPages.has(l)) queue.push([l, depth + 1]); }
      else if (!results.has(l) && (same || o.checkExternal)) toCheck.push([l, same ? "asset" : "external"]);
    }
    for (let i = 0; i < toCheck.length; i += o.concurrency ?? 6)
      for (const { r: rr } of await Promise.all(toCheck.slice(i, i + (o.concurrency ?? 6)).map(([u, k]) => check(u, k)))) results.set(rr.url, rr);
  }
  const all = [...results.values()].map(r => ({ ...r, foundOn: [...(foundOn.get(r.url) ?? [])] }));
  return { pagesCrawled: visitedPages.size, linksChecked: all.length, broken: all.filter(r => r.status === "network_error" || (r.status as number) >= 400), slow: all.filter(r => r.ms > 2000), results: all };
}
