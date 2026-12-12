// Fixture application: shop UI + JSON API + v4 surfaces (iframe, tabs, forms, PDF, email OTP, TOTP MFA, links, visual).
// Login variants: a baseline; b = DOM refactor (test IDs removed/renamed, same intent) -> heal; c = intent change -> must NOT auto-heal.
import { createServer, type Server } from "node:http";
import { makePdf } from "../../../engines/pdf/src/index.ts";
import { sendMail } from "../../../services/mailbox/src/index.ts";
import { totp } from "../../../packages/totp/src/index.ts";

export const MFA_SECRET = "JBSWY3DPEHPK3PXP";

const page = (variant: string) => `<!doctype html><html lang="en"><head><title>APEX Fixture Shop</title></head><body>
<main id="app">
  <h1>Sign in</h1>
  <form id="login" onsubmit="event.preventDefault(); document.getElementById('login').hidden=true; document.getElementById('welcome').hidden=false; document.getElementById('who').textContent=document.getElementById('email').value;">
    <label for="email">Email</label><input id="email" type="email" ${variant === "a" ? 'data-testid="email"' : 'data-testid="email-v2"'}>
    <label for="pw">Password</label><input id="pw" type="password">
    ${variant === "a" ? '<button type="submit" data-testid="submit">Sign in</button>' : variant === "b" ? '<button type="submit" class="btn-primary">Sign in</button>' : '<button type="submit">Continue</button>'}
  </form>
  <section id="welcome" hidden><p>Welcome <span id="who" data-testid="who"></span></p></section>
</main></body></html>`;

const html = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><main>${body}</main></body></html>`;

const shop = (a11yBad: boolean, secure = false) => html("APEX Fixture Store", `
<h1>Store</h1>
<nav aria-label="Account"><button id="menu" aria-haspopup="true" aria-expanded="false">Account</button>
  <ul id="menulist" hidden><li><a href="/orders">Orders</a></li></ul></nav>
<form id="order">
  <label for="size">Size</label><select id="size"><option value="s">Small</option><option value="m">Medium</option><option value="l">Large</option></select>
  <label><input id="gift" type="checkbox"> Gift wrap</label>
  <label for="doc">Attachment</label><input id="doc" type="file">
  <button type="button" id="add" data-testid="add">Add to basket</button>
</form>
<p id="summary" data-testid="summary">Basket empty</p>
<p id="prices" data-testid="prices">Loading prices…</p>
<a id="help" href="/help" target="_blank">Help centre</a>
<a id="invoice" href="/report.pdf" download="invoice.pdf">Download invoice</a>
<iframe id="pay" title="Payment" src="/frame${secure ? "?secure=1" : ""}"></iframe>
${a11yBad ? '<img src="/logo.png"><button></button><input id="nolabel">' : ""}
<script>
document.getElementById('menu').addEventListener('mouseenter', () => { document.getElementById('menulist').hidden = false; document.getElementById('menu').setAttribute('aria-expanded','true'); });
document.getElementById('add').addEventListener('click', () => {
  const f = document.getElementById('doc').files[0];
  document.getElementById('summary').textContent = 'Basket: ' + document.getElementById('size').value + (document.getElementById('gift').checked ? ' + gift' : '') + (f ? ' + ' + f.name : '');
});
fetch('/api/prices').then(r => r.json()).then(j => { document.getElementById('prices').textContent = 'Price: ' + j.price + ' ' + j.currency; }).catch(() => { document.getElementById('prices').textContent = 'Prices unavailable'; });
</script>`);

const frame = html("Payment frame", `<label for="card">Card number</label><input id="card" data-testid="card"><button id="pay" type="button" onclick="document.getElementById('ok').hidden=false">Pay</button><p id="ok" hidden>Payment accepted</p>`);
const links = html("Links", `<h1>Links</h1><a href="/">Home</a> <a href="/help">Help</a> <a href="/missing-page">Broken</a> <img src="/missing.png" alt="missing asset"> <a href="/links#top">Self</a>`);
const visual = (shade: string) => html("Visual", `<h1>Visual</h1><div id="hero" style="width:400px;height:120px;background:${shade === "b" ? "#c0392b" : "#1d4e89"}"></div><p id="clock">${new Date().toISOString()}</p>`);
const signup = html("Sign up", `<h1>Create account</h1><form method="post" action="/signup"><label for="se">Email</label><input id="se" name="email" type="email"><button type="submit">Send code</button></form>`);
const verify = (email: string) => html("Verify", `<h1>Check your email</h1><form method="post" action="/verify"><input type="hidden" name="email" value="${email}"><label for="code">Verification code</label><input id="code" name="code" inputmode="numeric"><button type="submit">Verify</button></form>`);
const mfa = html("MFA", `<h1>Two-factor authentication</h1><form method="post" action="/mfa"><label for="otp">Authenticator code</label><input id="otp" name="otp" inputmode="numeric"><button type="submit">Confirm</button></form>`);

async function readForm(req: any): Promise<Record<string, string>> { let b = ""; for await (const c of req) b += c; return Object.fromEntries(new URLSearchParams(b)); }

export function startFixture(port = 0, opts: { smtpPort?: number } = {}): Promise<{ server: Server; url: string; flakyCounter: { n: number } }> {
  const items = [{ id: 1, name: "Country Pack", price: 24 }];
  const codes = new Map<string, string>(); const flakyCounter = { n: 0 };
  const server = createServer(async (req, res) => {
    const u = new URL(req.url!, "http://x");
    const send = (status: number, body: string, type = "text/html; charset=utf-8", extra: Record<string, string> = {}) => { res.writeHead(status, { "content-type": type, ...extra }); res.end(body); };
    const secure = u.searchParams.get("secure") === "1";
    const sec: Record<string, string> = secure ? { "content-security-policy": "default-src 'self' 'unsafe-inline'; frame-ancestors 'none'", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" } : { "x-powered-by": "FixtureServer/1.0", "set-cookie": "sid=abc123; Path=/" };
    if (u.pathname === "/") return send(200, page(u.searchParams.get("variant") ?? "a"));
    if (u.pathname === "/shop") return send(200, shop(u.searchParams.get("a11y") === "bad", secure), undefined, sec);
    if (u.pathname === "/frame") return send(200, frame, undefined, secure ? sec : {});
    if (u.pathname === "/help") return send(200, html("Help", "<h1>Help centre</h1><p>How can we help?</p>"));
    if (u.pathname === "/orders") return send(200, html("Orders", "<h1>Orders</h1>"));
    if (u.pathname === "/links") return send(200, links);
    if (u.pathname === "/visual") return send(200, visual(u.searchParams.get("shade") ?? "a"));
    if (u.pathname === "/report.pdf") return send(200, makePdf([["Invoice INV-2026-001", "Customer: Blitz Creed Ltd", "Total: 24.00 GBP"], ["Page two", "Thank you for your order"]], "Invoice INV-2026-001").toString("latin1"), "application/pdf");
    if (u.pathname === "/signup" && req.method === "GET") return send(200, signup);
    if (u.pathname === "/signup" && req.method === "POST") {
      const f = await readForm(req); const code = String(100000 + Math.floor(Math.random() * 900000)); codes.set(f.email, code);
      if (opts.smtpPort) await sendMail(opts.smtpPort, "no-reply@fixture.test", f.email, "Your verification code", `Your APEX Fixture code is ${code}. It expires in 10 minutes.`);
      return send(200, verify(f.email));
    }
    if (u.pathname === "/verify" && req.method === "POST") { const f = await readForm(req); const ok = codes.get(f.email) === f.code; return send(ok ? 200 : 401, html("Result", `<h1 id="result">${ok ? "Email verified" : "Invalid code"}</h1>`)); }
    if (u.pathname === "/mfa" && req.method === "GET") return send(200, mfa);
    if (u.pathname === "/mfa" && req.method === "POST") {
      const f = await readForm(req); const now = Date.now();
      const ok = [-30000, 0, 30000].some(d => totp(MFA_SECRET, { time: now + d }) === f.otp);   // +/- one step for clock skew
      return send(ok ? 200 : 401, html("MFA result", `<h1 id="result">${ok ? "Signed in with MFA" : "Invalid authenticator code"}</h1>`));
    }
    if (u.pathname === "/api/prices") return send(200, JSON.stringify({ price: 24, currency: "GBP" }), "application/json");
    if (u.pathname === "/api/token" && req.method === "POST") return send(200, JSON.stringify({ token: "tok_live_abc123secret", expires: 3600 }), "application/json");
    if (u.pathname === "/api/slow") { await new Promise(r => setTimeout(r, Number(u.searchParams.get("ms") ?? 300))); return send(200, JSON.stringify({ ok: true }), "application/json"); }
    if (u.pathname === "/api/flaky") { flakyCounter.n++; return flakyCounter.n % 2 ? send(503, JSON.stringify({ error: "warming up" }), "application/json") : send(200, JSON.stringify({ ok: true }), "application/json"); }
    if (u.pathname === "/api/crash") return send(500, "Error: boom\n    at handler (/srv/app/server.js:10:5)\n    at process (/srv/app/server.js:2:1)", "text/plain");
    if (u.pathname === "/api/graphql" && req.method === "POST") {
      let b = ""; for await (const c of req) b += c; const q = JSON.parse(b);
      return send(200, JSON.stringify(/items/.test(q.query) ? { data: { items: items.map(i => ({ name: i.name })) } } : { errors: [{ message: "Unknown field" }] }), "application/json");
    }
    if (u.pathname === "/api/items") {
      if (req.headers.authorization !== "Bearer tok_live_abc123secret") return send(401, "{}", "application/json");
      if (req.method === "POST") { let b = ""; for await (const c of req) b += c; const it = { id: items.length + 1, ...JSON.parse(b) }; items.push(it); return send(201, JSON.stringify(it), "application/json"); }
      return send(200, JSON.stringify({ items }), "application/json");
    }
    send(404, html("Not found", "<h1>Not found</h1>"));
  });
  return new Promise(r => server.listen(port, "127.0.0.1", () => { const a = server.address() as any; r({ server, url: `http://127.0.0.1:${a.port}`, flakyCounter }); }));
}

if (import.meta.url === `file://${process.argv[1]}`) startFixture(Number(process.argv[2] ?? 4010)).then(({ url }) => console.log("fixture on", url));
