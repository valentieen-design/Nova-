// PDF engine: dependency-free text extraction (uncompressed + FlateDecode content streams, Tj/TJ/'/" operators),
// page count and metadata. Limits: no CID/ToUnicode font mapping, no OCR. Documents outside that report "unsupported" text.
import { inflateSync } from "node:zlib";

export interface PdfInfo { pages: number; text: string; title?: string; producer?: string; bytes: number; encrypted: boolean }

const unescapePdf = (s: string) => s.replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (_, c) =>
  ({ n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", "(": "(", ")": ")", "\\": "\\" } as Record<string, string>)[c] ?? String.fromCharCode(parseInt(c, 8)));

function textOps(content: string): string {
  const out: string[] = [];
  const re = /\((?:\\.|[^\\)])*\)\s*(?:Tj|'|")|\[((?:\((?:\\.|[^\\)])*\)|[^\]])*)\]\s*TJ|(T\*|ET)/g;
  for (const m of content.matchAll(re)) {
    if (m[2]) { out.push("\n"); continue; }
    const src = m[1] ?? m[0];
    const parts = [...src.matchAll(/\(((?:\\.|[^\\)])*)\)/g)].map(p => unescapePdf(p[1]));
    out.push(parts.join(""));
  }
  return out.join("").replace(/\n{2,}/g, "\n").trim();
}

export function parsePdf(buf: Buffer): PdfInfo {
  const raw = buf.toString("latin1");
  if (!raw.startsWith("%PDF-")) throw new Error("Not a PDF (missing %PDF- header)");
  const texts: string[] = [];
  const re = /<<([\s\S]*?)>>\s*stream\r?\n/g; let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    const start = m.index + m[0].length; const end = raw.indexOf("endstream", start);
    if (end < 0) break;
    let data = buf.subarray(start, end);
    if (/\/FlateDecode/.test(m[1])) { try { data = inflateSync(data); } catch { continue; } }
    else if (/\/Filter/.test(m[1])) continue;   // other filters (DCT images etc.) are not text
    const t = textOps(data.toString("latin1"));
    if (t) texts.push(t);
    re.lastIndex = end;
  }
  const info = (k: string) => new RegExp(`/${k}\\s*\\(((?:\\\\.|[^\\\\)])*)\\)`).exec(raw)?.[1];
  return { pages: (raw.match(/\/Type\s*\/Page(?!s)\b/g) ?? []).length, text: texts.join("\n"), title: info("Title") && unescapePdf(info("Title")!),
    producer: info("Producer") && unescapePdf(info("Producer")!), bytes: buf.length, encrypted: /\/Encrypt\b/.test(raw) };
}

/** Minimal valid PDF writer (Helvetica, one text block per page) used for fixtures and generated test documents. */
export function makePdf(pages: string[][], title = "APEX document"): Buffer {
  const esc = (s: string) => s.replace(/[\\()]/g, c => "\\" + c);
  const objs: string[] = [];
  const kids = pages.map((_, i) => `${4 + i * 2} 0 R`).join(" ");
  objs.push(`<< /Type /Catalog /Pages 2 0 R >>`, `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`, `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>`);
  pages.forEach((lines, i) => {
    const content = `BT /F1 12 Tf 72 720 Td 14 TL ${lines.map(l => `(${esc(l)}) Tj T*`).join(" ")} ET`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`);
    objs.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  });
  objs.push(`<< /Title (${esc(title)}) /Producer (APEX Quality Engine) >>`);
  let body = "%PDF-1.4\n"; const offs: number[] = [];
  objs.forEach((o, i) => { offs.push(body.length); body += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = body.length;
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map(o => String(o).padStart(10, "0") + " 00000 n \n").join("")}`;
  body += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info ${objs.length} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}
