/**
 * Draws the sample cheques, deposit slips and vouchers attached to demo records.
 * Pure Node: a template and glyph set in assets/demo, written out as an indexed PNG.
 * Every image names a fictional bank and is marked as a specimen.
 */
import { readFileSync } from "node:fs";
import { crc32, deflateSync, gunzipSync } from "node:zlib";

type Glyph = [advance: number, width: number, pixels: string];
type Assets = {
  palette: number[][];
  templates: Record<"cheque" | "slip", { w: number; h: number; data: string }>;
  inks: Record<Ink, number>;
  fonts: Record<Face, { h: number; g: Record<string, Glyph> }>;
};
type Ink = "blue" | "dark" | "green" | "red" | "white";
type Face = "hand" | "sign" | "sans" | "bold" | "small";

let cached: Assets | undefined;
const assets = () => cached ??= JSON.parse(gunzipSync(readFileSync(new URL("../../../assets/demo/demo-slips.json.gz", import.meta.url))).toString()) as Assets;
const glyphPixels = new Map<string, Buffer>();

class Canvas {
  readonly w: number;
  readonly h: number;
  private readonly px: Buffer;
  constructor(template: "cheque" | "slip") {
    const t = assets().templates[template];
    this.w = t.w; this.h = t.h; this.px = Buffer.from(t.data, "base64");
  }
  text(face: Face, ink: Ink, x: number, y: number, value: string, align: "left" | "center" | "right" = "left") {
    const font = assets().fonts[face], base = assets().inks[ink];
    const chars = [...value].map(ch => font.g[ch] ? ch : "-");
    const width = chars.reduce((sum, ch) => sum + font.g[ch]![0], 0);
    let cursor = align === "left" ? x : align === "center" ? x - width / 2 : x - width;
    for (const ch of chars) {
      const [advance, gw, encoded] = font.g[ch]!, key = face + ch;
      let pixels = glyphPixels.get(key);
      if (!pixels) glyphPixels.set(key, pixels = Buffer.from(encoded, "base64"));
      const left = Math.round(cursor) - 4;
      for (let row = 0; row < font.h; row++) for (let col = 0; col < gw; col++) {
        const level = pixels[row * gw + col]!, px = left + col, py = y + row;
        if (level && px >= 0 && px < this.w && py >= 0 && py < this.h) this.px[py * this.w + px] = base + level - 1;
      }
      cursor += advance;
    }
  }
  png() {
    const raw = Buffer.alloc((this.w + 1) * this.h);
    for (let y = 0; y < this.h; y++) this.px.copy(raw, y * (this.w + 1) + 1, y * this.w, (y + 1) * this.w);
    const chunk = (type: string, data: Buffer) => {
      const body = Buffer.concat([Buffer.from(type, "latin1"), data]), out = Buffer.alloc(body.length + 8);
      out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4);
      return out;
    };
    const head = Buffer.alloc(13);
    head.writeUInt32BE(this.w, 0); head.writeUInt32BE(this.h, 4); head[8] = 8; head[9] = 3;
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("PLTE", Buffer.from(assets().palette.flat())), chunk("IDAT", deflateSync(raw, { level: 5 })), chunk("IEND", Buffer.alloc(0))]);
  }
}

const ones = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
const tens = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
/** Bangladeshi number words: crore, lakh, thousand. */
export function takaInWords(amount: number): string {
  const below100 = (n: number) => n < 20 ? ones[n]! : [tens[Math.floor(n / 10)], ones[n % 10]].filter(Boolean).join(" ");
  const words = (n: number): string => [
    [Math.floor(n / 10_000_000), "Crore"], [Math.floor(n / 100_000) % 100, "Lakh"], [Math.floor(n / 1000) % 100, "Thousand"], [Math.floor(n / 100) % 10, "Hundred"],
  ].filter(([v]) => v).map(([v, unit]) => `${(v as number) > 99 ? words(v as number) : below100(v as number)} ${unit}`).concat(n % 100 ? [below100(n % 100)] : []).join(" ");
  return amount === 0 ? "Zero" : words(amount);
}
/** 1250000 -> 12,50,000 */
export const takaFigure = (n: number) => n.toLocaleString("en-IN");

function wrap(value: string, max: number) {
  const lines = [""];
  for (const word of value.split(" ")) {
    const last = lines[lines.length - 1]!;
    if (last && last.length + word.length + 1 > max) lines.push(word); else lines[lines.length - 1] = last ? `${last} ${word}` : word;
  }
  return lines;
}

/** "Mostafizur Rahman" signs as "M. Rahman", which always fits the line. */
const signature = (name: string) => { const parts = name.split(" "); return parts.length > 1 ? `${parts[0]![0]}. ${parts[parts.length - 1]}` : name; };

export type ChequeInput = { date: string; payee: string; amount: number; accountName: string; chequeNo: string };
export function drawCheque(input: ChequeInput) {
  const c = new Canvas("cheque"), [year, month, day] = input.date.split("-");
  [...`${day}${month}${year}`].forEach((digit, i) => c.text("hand", "blue", 756 + i * 40, 24, digit, "center"));
  c.text("hand", "blue", 140, 150, input.payee);
  const lines = wrap(`${takaInWords(input.amount)} Taka only`, 44);
  c.text("hand", "blue", 140, 206, lines[0]!); if (lines[1]) c.text("hand", "blue", 40, 258, lines.slice(1).join(" "));
  c.text("bold", "blue", 935 + 24, 233, `${takaFigure(input.amount)}/-`, "center");
  c.text("sans", "dark", 150, 321, input.accountName); c.text("sans", "dark", 150, 371, input.chequeNo);
  c.text("sign", "blue", 915, 328, signature(input.accountName), "center");
  return c.png();
}

export type SlipInput = { title: string; subtitle: string; rows: Array<[label: string, value: string]>; amount: number; stamp?: string; issuer?: string };
export function drawSlip(input: SlipInput) {
  const c = new Canvas("slip");
  c.text("bold", "white", 40, 26, input.issuer ?? "Nesta Demo Bank"); c.text("small", "white", 40, 70, "Fictional name · product demonstration");
  c.text("bold", "green", 40, 140, input.title); c.text("small", "dark", 720, 150, input.subtitle, "right");
  input.rows.slice(0, 7).forEach(([label, value], i) => { c.text("small", "dark", 40, 232 + i * 68, label); c.text("sans", "blue", 720, 229 + i * 68, value.slice(0, 44), "right"); });
  c.text("sans", "dark", 62, 737, "Amount (BDT)"); c.text("bold", "green", 698, 732, `${takaFigure(input.amount)}/-`, "right");
  c.text("bold", "red", 380, 802, input.stamp ?? "RECEIVED · DEMO", "center");
  return c.png();
}
