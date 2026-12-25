import PDFDocument from "pdfkit";
import { readFileSync } from "node:fs";
import path from "node:path";

/** One piece of a land letter or statement, laid out top to bottom. */
export type PdfBlock =
  | { kind: "heading"; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "facts"; rows: Array<[string, string]> }
  | { kind: "table"; columns: string[]; rows: string[][]; right?: number[]; widths?: number[] }
  | { kind: "note"; text: string }
  | { kind: "signatures"; names: string[] };

export type LandPdf = {
  title: string; reference: string; date: string;
  organization: string; project: string; address?: string | null;
  to?: { name: string; lines: string[] };
  blocks: PdfBlock[];
};

const C = { ink: "#14233A", body: "#3F4C5E", muted: "#7B8797", line: "#DDE4EA", band: "#06294F", accent: "#0A7F78", pale: "#F4F7F9" };
const W = 595.28, H = 841.89, L = 50, R = W - 50, BOTTOM = H - 70;
const BANGLA = /[\u0980-\u09FF]/;
const fontFile = (name: string) => readFileSync(path.resolve(process.cwd(), "assets/fonts", name));

/** Taka with Indian digit grouping, as people in Bangladesh write it. */
export const taka = (n: number) => `Tk ${Math.round(n).toLocaleString("en-IN")}`;
/** 26 Dec 2026 */
export function longDate(value: string | Date) {
  const d = typeof value === "string" ? new Date(`${value.slice(0, 10)}T00:00:00Z`) : value;
  return d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" });
}

/** A plain, printable A4 letter or statement in English. Bangla names print in a Bangla font. */
export function buildLandPdf(spec: LandPdf): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 0, bufferPages: true, info: { Title: `${spec.title} ${spec.reference}`, Author: spec.organization, Creator: "Fund Nesta" } });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    doc.registerFont("Sans", fontFile("LiberationSans-Regular.ttf"));
    doc.registerFont("SansB", fontFile("LiberationSans-Bold.ttf"));
    doc.registerFont("Bn", fontFile("NotoSansBengali.ttf"));
    const face = (value: string, bold = false) => BANGLA.test(value) ? "Bn" : bold ? "SansB" : "Sans";
    let y = 0;
    const room = (height: number) => { if (y + height > BOTTOM) { doc.addPage(); y = 60; } };
    const write = (value: string, x: number, width: number, size: number, opts: { bold?: boolean; color?: string; align?: "left" | "right" | "center" } = {}) => {
      doc.font(face(value, opts.bold)).fontSize(size).fillColor(opts.color ?? C.body);
      const height = doc.heightOfString(value || " ", { width, lineGap: 2 });
      doc.text(value, x, y, { width, align: opts.align ?? "left", lineGap: 2 });
      return height;
    };

    // Letterhead
    doc.rect(0, 0, W, 8).fill(C.band);
    y = 34;
    const left = R - L - 190;
    const orgH = write(spec.organization, L, left, 15, { bold: true, color: C.ink });
    y += orgH + 2;
    write([spec.project, spec.address].filter(Boolean).join(" · "), L, left, 9, { color: C.muted });
    y = 34;
    write(spec.title, R - 190, 190, 13, { bold: true, color: C.accent, align: "right" });
    y += 20;
    write(`Ref: ${spec.reference}`, R - 190, 190, 9, { color: C.muted, align: "right" });
    y += 13;
    write(`Date: ${longDate(spec.date)}`, R - 190, 190, 9, { color: C.muted, align: "right" });
    y = Math.max(y + 22, 100);
    doc.rect(L, y, R - L, 0.8).fill(C.line);
    y += 18;

    if (spec.to) {
      write("To", L, 200, 9, { color: C.muted }); y += 13;
      y += write(spec.to.name, L, R - L, 11.5, { bold: true, color: C.ink }) + 2;
      for (const line of spec.to.lines.filter(Boolean)) y += write(line, L, R - L, 9.5) + 1;
      y += 14;
    }

    for (const block of spec.blocks) {
      if (block.kind === "heading") {
        // A heading never ends a page on its own: keep room for a few lines under it.
        room(84); y += 4;
        y += write(block.text, L, R - L, 11.5, { bold: true, color: C.ink }) + 6;
      } else if (block.kind === "paragraph" || block.kind === "note") {
        const size = block.kind === "note" ? 8.5 : 10;
        doc.font(face(block.text)).fontSize(size);
        room(doc.heightOfString(block.text, { width: R - L, lineGap: 2 }) + 8);
        y += write(block.text, L, R - L, size, { color: block.kind === "note" ? C.muted : C.body }) + 8;
      } else if (block.kind === "facts") {
        for (const [label, value] of block.rows) {
          doc.font(face(value)).fontSize(10);
          const height = Math.max(16, doc.heightOfString(value || "—", { width: R - L - 170, lineGap: 2 }) + 6);
          room(height);
          write(label, L, 160, 9.5, { color: C.muted });
          write(value || "—", L + 170, R - L - 170, 10, { bold: true, color: C.ink });
          y += height;
          doc.rect(L, y - 3, R - L, 0.5).fill(C.line);
        }
        y += 10;
      } else if (block.kind === "table") {
        const total = R - L, widths = block.widths ?? block.columns.map(() => 1);
        const sum = widths.reduce((a, b) => a + b, 0), cols = widths.map((w) => (w / sum) * total);
        const xs = cols.map((_, i) => L + cols.slice(0, i).reduce((a, b) => a + b, 0));
        const measure = (cells: string[], head: boolean) => Math.max(...cells.map((cell, i) => { doc.font(face(cell, head)).fontSize(head ? 8.5 : 9); return doc.heightOfString(cell || " ", { width: cols[i]! - 8, lineGap: 1 }); })) + 9;
        const row = (cells: string[], head: boolean) => {
          const height = measure(cells, head);
          // A row that starts a new page brings the column names with it.
          if (!head && y + height + 2 > BOTTOM) { doc.addPage(); y = 60; row(block.columns, true); }
          if (head) doc.rect(L, y, total, height).fill(C.pale);
          cells.forEach((cell, i) => {
            doc.font(face(cell, head)).fontSize(head ? 8.5 : 9).fillColor(head ? C.muted : C.ink)
              .text(cell, xs[i]! + 4, y + 4.5, { width: cols[i]! - 8, align: block.right?.includes(i) ? "right" : "left", lineGap: 1 });
          });
          y += height;
          doc.rect(L, y, total, 0.5).fill(C.line);
        };
        room(measure(block.columns, true) + (block.rows[0] ? measure(block.rows[0], false) * 2 : 0) + 4);
        row(block.columns, true);
        for (const cells of block.rows) row(cells, false);
        y += 12;
      } else if (block.kind === "signatures") {
        room(76); y += 40;
        const width = (R - L - 40 * (block.names.length - 1)) / block.names.length;
        block.names.forEach((name, i) => {
          const x = L + i * (width + 40);
          doc.rect(x, y, width, 0.8).fill(C.ink);
          doc.font(face(name)).fontSize(9).fillColor(C.body).text(name, x, y + 6, { width, align: "center" });
        });
        y += 30;
      }
    }

    // Footer on every page
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      doc.font("Sans").fontSize(7.5).fillColor(C.muted)
        .text(`${spec.organization} · ${spec.reference} · generated by Fund Nesta · page ${i - range.start + 1} of ${range.count}`, L, H - 40, { width: R - L, align: "center", lineBreak: false });
    }
    doc.end();
  });
}
