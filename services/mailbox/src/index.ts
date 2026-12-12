// Mailbox service: an RFC 5321 SMTP receiver (subset: HELO/EHLO, MAIL, RCPT, DATA, RSET, NOOP, QUIT) feeding isolated,
// per-run inboxes. Used for email verification, magic links and email OTP in MFA journeys. Test environments only.
import { createServer, connect, type Server, type Socket } from "node:net";
import { EventEmitter } from "node:events";

export interface Email { id: number; from: string; to: string[]; subject: string; text: string; html?: string; headers: Record<string, string>; receivedAt: string; raw: string }

function decodeQP(s: string) { return s.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))); }

export function parseMessage(raw: string): Omit<Email, "id" | "from" | "to" | "receivedAt" | "raw"> {
  const [head, ...rest] = raw.split(/\r?\n\r?\n/); const body = rest.join("\n\n");
  const headers: Record<string, string> = {};
  for (const line of head.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) { const i = line.indexOf(":"); if (i > 0) headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim(); }
  let text = body, html: string | undefined;
  const boundary = /boundary="?([^";]+)"?/i.exec(headers["content-type"] ?? "")?.[1];
  if (boundary) {
    for (const part of body.split("--" + boundary)) {
      const [ph, ...pb] = part.replace(/^\r?\n/, "").split(/\r?\n\r?\n/); const pbody = pb.join("\n\n").replace(/\r?\n$/, "");
      const qp = /quoted-printable/i.test(ph); const b64 = /base64/i.test(ph);
      const dec = (s: string) => b64 ? Buffer.from(s.replace(/\s+/g, ""), "base64").toString("utf8") : qp ? decodeQP(s) : s;
      if (/text\/plain/i.test(ph)) text = dec(pbody); else if (/text\/html/i.test(ph)) html = dec(pbody);
    }
  } else if (/quoted-printable/i.test(headers["content-transfer-encoding"] ?? "")) text = decodeQP(body);
  if (!boundary && /text\/html/i.test(headers["content-type"] ?? "")) { html = text; text = text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(); }
  return { subject: headers["subject"] ?? "", text: text.replace(/\r\n/g, "\n").trim(), html, headers };
}

export class MailboxService extends EventEmitter {
  private store = new Map<string, Email[]>(); private seq = 0; server?: Server; port = 0;
  readonly domain: string;
  constructor(domain = "inbox.apex.test") { super(); this.domain = domain; }

  /** Per-run isolated address, e.g. signup+r7k2@inbox.apex.test */
  address(local: string, runNamespace: string) { return `${local}+${runNamespace}@${this.domain}`.toLowerCase(); }

  deliver(from: string, to: string[], raw: string) {
    const parsed = parseMessage(raw);
    for (const rcpt of to) {
      const e: Email = { id: ++this.seq, from, to, ...parsed, receivedAt: new Date().toISOString(), raw };
      const k = rcpt.toLowerCase(); (this.store.get(k) ?? this.store.set(k, []).get(k)!).push(e);
      this.emit("mail", k, e);
    }
  }

  list(address: string): Email[] { return this.store.get(address.toLowerCase()) ?? []; }
  purge(address: string) { this.store.delete(address.toLowerCase()); }

  waitFor(address: string, o: { timeoutMs: number; subjectContains?: string; after?: number }): Promise<Email | undefined> {
    const match = (e: Email) => (!o.subjectContains || e.subject.includes(o.subjectContains)) && e.id > (o.after ?? 0);
    const existing = this.list(address).find(match); if (existing) return Promise.resolve(existing);
    return new Promise(resolve => {
      const on = (k: string, e: Email) => { if (k === address.toLowerCase() && match(e)) { clearTimeout(timer); this.off("mail", on); resolve(e); } };
      const timer = setTimeout(() => { this.off("mail", on); resolve(undefined); }, o.timeoutMs);
      this.on("mail", on);
    });
  }

  listen(port = 0): Promise<number> {
    this.server = createServer((sock: Socket) => {
      let from = ""; let to: string[] = []; let data = false; let buf = ""; let msg: string[] = [];
      const reply = (s: string) => sock.write(s + "\r\n");
      reply(`220 ${this.domain} APEX mailbox ready`);
      sock.on("data", chunk => {
        buf += chunk.toString("utf8");
        let i: number;
        while ((i = buf.indexOf("\r\n")) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 2);
          if (data) {
            if (line === ".") { data = false; this.deliver(from, to, msg.join("\r\n")); msg = []; reply("250 2.0.0 queued"); }
            else msg.push(line.startsWith("..") ? line.slice(1) : line);
            continue;
          }
          const cmd = line.slice(0, 4).toUpperCase();
          if (cmd === "HELO" || cmd === "EHLO") reply(`250 ${this.domain}`);
          else if (cmd === "MAIL") { from = /<([^>]*)>/.exec(line)?.[1] ?? ""; to = []; reply("250 2.1.0 ok"); }
          else if (cmd === "RCPT") { const r = /<([^>]*)>/.exec(line)?.[1] ?? ""; if (!r.toLowerCase().endsWith("@" + this.domain)) reply("550 5.7.1 relaying denied"); else { to.push(r); reply("250 2.1.5 ok"); } }
          else if (cmd === "DATA") { if (!to.length) reply("503 5.5.1 no recipients"); else { data = true; reply("354 end with <CRLF>.<CRLF>"); } }
          else if (cmd === "RSET") { from = ""; to = []; reply("250 ok"); }
          else if (cmd === "NOOP") reply("250 ok");
          else if (cmd === "QUIT") { reply("221 bye"); sock.end(); }
          else reply("502 5.5.2 command not implemented");
        }
      });
      sock.on("error", () => {});
    });
    return new Promise(r => this.server!.listen(port, "127.0.0.1", () => { this.port = (this.server!.address() as any).port; r(this.port); }));
  }
  close() { this.server?.close(); }
}

/** Minimal SMTP client used by fixtures and notification tests. */
export function sendMail(port: number, from: string, to: string, subject: string, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const s = connect(port, "127.0.0.1");
    const script = [`EHLO client`, `MAIL FROM:<${from}>`, `RCPT TO:<${to}>`, `DATA`, `From: ${from}\r\nTo: ${to}\r\nSubject: ${subject}\r\nContent-Type: text/plain\r\n\r\n${text.replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..")}\r\n.`, `QUIT`];
    let step = 0; let buf = "";
    s.on("data", (d: Buffer) => {
      buf += d.toString(); if (!buf.endsWith("\r\n")) return; const code = buf.slice(0, 3); buf = "";
      if (code[0] === "4" || code[0] === "5") { s.end(); return reject(new Error("SMTP " + code)); }
      if (step < script.length) s.write(script[step++] + "\r\n"); else { s.end(); resolve(); }
    });
    s.on("error", reject);
  });
}
