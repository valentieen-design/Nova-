# ADR-0003: Inject axe-core via CDP evaluate, not a script tag

Status: ACCEPTED (v4)

Context: `page.addScriptTag` inserts a `<script>` element; pages with a strict Content-Security-Policy (no inline / no unlisted sources) block it. Found by dogfooding: the APEX web console itself (strict CSP) could not be scanned (defect D10).

Decision: inject `axe.source` with `page.evaluate(source)`, which runs through the DevTools protocol and is not subject to page CSP.

Consequences: accessibility scans work on hardened pages; the scanner must never be pointed at untrusted pages with elevated privileges (it runs in page context only).
