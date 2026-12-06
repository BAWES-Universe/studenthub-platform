import { deflateSync, inflateSync } from "node:zlib";
import { isArabicScript, visualLine } from "./arabic-text.js";
import { NOTO_NASKH_ARABIC_BOLD, NOTO_NASKH_ARABIC_REGULAR } from "./fonts/noto-naskh-arabic.js";

/**
 * A small PDF writer for StudentHub's own documents (ID cards, certificates): pages of filled
 * rectangles and circles, text in the PDF standard Helvetica fonts, and JPEG or PNG images. It
 * has no dependencies and writes PDF 1.4.
 *
 * Latin text is encoded in WinAnsi (Latin-1 plus a few signs), the only encoding the standard
 * fonts have without embedding a font; `encodable` tells a caller whether a string survives whole
 * in it. Arabic is drawn in an embedded Noto Naskh Arabic (regular or bold, matching the Helvetica
 * weight), shaped and ordered right to left by `arabic-text.ts`; the font is embedded only in a
 * document that uses it, so a PDF without Arabic is unchanged. `writable` tells whether a string
 * survives whole in either. Any other character is left out.
 */
export type PdfFont = "regular" | "bold";
export type Rgb = readonly [number, number, number];
export interface PdfImage {
  readonly width: number; readonly height: number; readonly bits: number;
  readonly colorSpace: string; readonly filter: "DCTDecode" | "FlateDecode"; readonly decodeParms?: string; readonly data: Buffer;
}

// Advance widths (1/1000 em) of the printable ASCII characters 32 to 126 in the standard fonts' AFM files.
const HELVETICA = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const HELVETICA_BOLD = [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
  975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
  333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584];
// Advance widths of WinAnsi 0x80 to 0xFF (0 where WinAnsi has no character), from the same AFM files.
const HELVETICA_HIGH = [556, 0, 222, 556, 333, 1000, 556, 556, 333, 1000, 667, 333, 1000, 0, 611, 0, 0, 222, 222, 333, 333, 350, 556, 1000, 333, 1000, 500, 333, 944, 0, 500, 667,
  278, 333, 556, 556, 556, 556, 260, 556, 333, 737, 370, 556, 584, 333, 737, 333, 400, 584, 333, 333, 333, 556, 537, 278, 333, 333, 365, 556, 834, 834, 834, 611,
  667, 667, 667, 667, 667, 667, 1000, 722, 667, 667, 667, 667, 278, 278, 278, 278, 722, 722, 778, 778, 778, 778, 778, 584, 778, 722, 722, 722, 722, 667, 667, 611,
  556, 556, 556, 556, 556, 556, 889, 500, 556, 556, 556, 556, 278, 278, 278, 278, 556, 556, 556, 556, 556, 556, 556, 584, 611, 556, 556, 556, 556, 500, 556, 500];
const HELVETICA_BOLD_HIGH = [556, 0, 278, 556, 500, 1000, 556, 556, 333, 1000, 667, 333, 1000, 0, 611, 0, 0, 278, 278, 500, 500, 350, 556, 1000, 333, 1000, 556, 333, 944, 0, 500, 667,
  278, 333, 556, 556, 556, 556, 280, 556, 333, 737, 370, 556, 584, 333, 737, 333, 400, 584, 333, 333, 333, 611, 556, 278, 333, 333, 365, 556, 834, 834, 834, 611,
  722, 722, 722, 722, 722, 722, 1000, 722, 667, 667, 667, 667, 278, 278, 278, 278, 722, 722, 778, 778, 778, 778, 778, 584, 778, 722, 722, 722, 722, 667, 667, 611,
  556, 556, 556, 556, 556, 556, 889, 556, 556, 556, 556, 556, 278, 278, 278, 278, 611, 611, 611, 611, 611, 611, 611, 584, 611, 611, 611, 611, 611, 556, 611, 556];
// WinAnsi's 0x80 to 0x9F signs that Unicode places elsewhere.
const WIN_ANSI_EXTRA: Readonly<Record<string, number>> = { "€": 0x80, "‚": 0x82, "ƒ": 0x83, "„": 0x84, "…": 0x85, "†": 0x86, "‡": 0x87, "ˆ": 0x88, "‰": 0x89, "Š": 0x8a, "‹": 0x8b, "Œ": 0x8c, "Ž": 0x8e,
  "‘": 0x91, "’": 0x92, "“": 0x93, "”": 0x94, "•": 0x95, "–": 0x96, "—": 0x97, "˜": 0x98, "™": 0x99, "š": 0x9a, "›": 0x9b, "œ": 0x9c, "ž": 0x9e, "Ÿ": 0x9f };

function winAnsi(ch: string): number | undefined {
  const code = ch.codePointAt(0)!;
  if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff)) return code;
  return WIN_ANSI_EXTRA[ch];
}
/** Whether every character of `text` can be written in the standard fonts. */
export const encodable = (text: string): boolean => [...text.normalize("NFC")].every(ch => winAnsi(ch) !== undefined);

function encode(text: string): number[] { return [...text.normalize("NFC")].flatMap(ch => { const b = winAnsi(ch); return b === undefined ? [] : [b]; }); }

/** An embedded TrueType font: its file, glyph ids by character, advance widths and the metrics a font descriptor needs. */
interface TrueType {
  readonly name: string; readonly file: Buffer; readonly glyphs: ReadonlyMap<number, number>; readonly advances: readonly number[];
  /** The horizontal middle of each glyph's outline, to centre a mark on its letter. */
  readonly middles: readonly number[];
  readonly unitsPerEm: number; readonly ascent: number; readonly descent: number; readonly bbox: readonly [number, number, number, number];
}
function readTrueType(name: string, file: Buffer): TrueType {
  const tables = new Map<string, number>();
  for (let i = 0, n = file.readUInt16BE(4); i < n; i++) tables.set(file.toString("latin1", 12 + i * 16, 16 + i * 16), file.readUInt32BE(20 + i * 16));
  const at = (tag: string) => { const o = tables.get(tag); if (o === undefined) throw new Error(`font has no ${tag} table`); return o; };
  const head = at("head"), hhea = at("hhea"), hmtx = at("hmtx"), cmap = at("cmap");
  // The Windows Unicode BMP subtable (platform 3, encoding 1), format 4.
  let sub = -1;
  for (let i = 0, n = file.readUInt16BE(cmap + 2); i < n; i++) {
    const rec = cmap + 4 + i * 8;
    if (file.readUInt16BE(rec) === 3 && file.readUInt16BE(rec + 2) === 1) sub = cmap + file.readUInt32BE(rec + 4);
  }
  if (sub < 0 || file.readUInt16BE(sub) !== 4) throw new Error("font has no format 4 Unicode cmap");
  const segments = file.readUInt16BE(sub + 6) / 2, ends = sub + 14, starts = ends + segments * 2 + 2, deltas = starts + segments * 2, ranges = deltas + segments * 2;
  const glyphs = new Map<number, number>();
  for (let s = 0; s < segments; s++) {
    const end = file.readUInt16BE(ends + s * 2), start = file.readUInt16BE(starts + s * 2), delta = file.readInt16BE(deltas + s * 2), range = file.readUInt16BE(ranges + s * 2);
    for (let c = start; c <= end && c !== 0xffff; c++) {
      const g = range === 0 ? (c + delta) & 0xffff : file.readUInt16BE(ranges + s * 2 + range + (c - start) * 2);
      const glyph = range === 0 || g === 0 ? g : (g + delta) & 0xffff;
      if (glyph) glyphs.set(c, glyph);
    }
  }
  const metrics = file.readUInt16BE(hhea + 34), count = file.readUInt16BE(at("maxp") + 4), advances: number[] = [];
  for (let g = 0; g < count; g++) advances.push(file.readUInt16BE(hmtx + Math.min(g, metrics - 1) * 4));
  const loca = at("loca"), glyf = at("glyf"), long = file.readInt16BE(head + 50) === 1, middles: number[] = [];
  for (let g = 0; g < count; g++) {
    const start = long ? file.readUInt32BE(loca + g * 4) : file.readUInt16BE(loca + g * 2) * 2, end = long ? file.readUInt32BE(loca + g * 4 + 4) : file.readUInt16BE(loca + g * 2 + 2) * 2;
    middles.push(end > start ? (file.readInt16BE(glyf + start + 2) + file.readInt16BE(glyf + start + 6)) / 2 : 0);
  }
  return {
    name, file, glyphs, advances, middles, unitsPerEm: file.readUInt16BE(head + 18), ascent: file.readInt16BE(hhea + 4), descent: file.readInt16BE(hhea + 6),
    bbox: [file.readInt16BE(head + 36), file.readInt16BE(head + 38), file.readInt16BE(head + 40), file.readInt16BE(head + 42)],
  };
}
const ARABIC_SOURCES: Readonly<Record<PdfFont, readonly [string, string]>> = {
  regular: ["STUDHA+NotoNaskhArabic-Regular", NOTO_NASKH_ARABIC_REGULAR], bold: ["STUDHB+NotoNaskhArabic-Bold", NOTO_NASKH_ARABIC_BOLD],
};
const arabicFonts = new Map<PdfFont, TrueType>();
/** The Arabic font of a weight, read once. */
function arabicFont(font: PdfFont): TrueType {
  let found = arabicFonts.get(font);
  if (!found) { const [name, data] = ARABIC_SOURCES[font]; found = readTrueType(name, inflateSync(Buffer.from(data, "base64"))); arabicFonts.set(font, found); }
  return found;
}
const hasArabic = (text: string) => [...text].some(ch => isArabicScript(ch.codePointAt(0)!));

/** Whether every character of `text` can be drawn: WinAnsi in Helvetica, or Arabic in the embedded font. */
export const writable = (text: string): boolean => [...text.normalize("NFC")].every(ch => winAnsi(ch) !== undefined || (isArabicScript(ch.codePointAt(0)!) && arabicFont("regular").glyphs.has(ch.codePointAt(0)!)));

/**
 * `text` with only what the PDF can draw: unchanged when all of it is drawable, otherwise the
 * characters in neither font left out and the spaces they leave closed up.
 */
export const drawable = (text: string): string => writable(text) ? text : [...text.normalize("NFC")].filter(ch => writable(ch)).join("").replace(/\s+/g, " ").trim();

/** A line with Arabic as drawn, left to right: runs of Helvetica bytes and of Arabic glyphs (with the text each glyph stands for). */
type Glyph = { readonly id: number; readonly source: string; readonly mark: boolean };
type Run = { readonly arabic: false; readonly bytes: number[] } | { readonly arabic: true; readonly glyphs: Glyph[] };
function runs(text: string, font: PdfFont, direction?: "ltr" | "rtl"): Run[] {
  const arabic = arabicFont(font), out: Run[] = [];
  const items = visualLine(text.normalize("NFC"), direction);
  const inArabic = (i: number) => { const cp = items[i]?.out.codePointAt(0); return cp !== undefined && isArabicScript(cp) && arabic.glyphs.has(cp); };
  for (const [i, item] of items.entries()) {
    // A space between two Arabic words is drawn in the Arabic font, so the words stay one run.
    const cp = item.out.codePointAt(0)!, between = cp === 0x20 && inArabic(i - 1) && inArabic(i + 1);
    const id = isArabicScript(cp) || between ? arabic.glyphs.get(cp) : undefined, last = out.at(-1);
    if (id !== undefined) {
      // A glyph that stands for several letters (lam-alef) is drawn right to left like its line, so its
      // text is stored backwards too: a reader that reorders the line (Poppler) then reads the letters as typed.
      const glyph = { id, source: [...item.source].reverse().join(""), mark: arabic.advances[id] === 0 };
      if (last?.arabic) last.glyphs.push(glyph); else out.push({ arabic: true, glyphs: [glyph] });
      continue;
    }
    const byte = winAnsi(item.out);
    if (byte === undefined) continue;
    if (last && !last.arabic) last.bytes.push(byte); else out.push({ arabic: false, bytes: [byte] });
  }
  return out;
}
const helveticaWidth = (bytes: readonly number[], font: PdfFont) => {
  const [low, high] = font === "bold" ? [HELVETICA_BOLD, HELVETICA_BOLD_HIGH] : [HELVETICA, HELVETICA_HIGH];
  return bytes.reduce((sum, b) => sum + (b >= 32 && b <= 126 ? low[b - 32]! : b >= 128 ? high[b - 128]! : 0), 0);
};
const runWidth = (run: Run, font: PdfFont) => run.arabic
  ? run.glyphs.reduce((sum, g) => sum + arabicFont(font).advances[g.id]! * 1000 / arabicFont(font).unitsPerEm, 0)
  : helveticaWidth(run.bytes, font);

/** Width of `text` at `size` points, from the fonts' own metrics. */
export function textWidth(text: string, size: number, font: PdfFont = "regular"): number {
  if (!hasArabic(text)) return helveticaWidth(encode(text), font) * size / 1000;
  return runs(text, font).reduce((sum, run) => sum + runWidth(run, font), 0) * size / 1000;
}

/** `text` at the largest size from `size` down to `minSize` that fits `width`; cut with an ellipsis if even `minSize` is too wide. */
export function fitText(text: string, width: number, size: number, minSize: number, font: PdfFont = "regular"): { readonly text: string; readonly size: number } {
  for (let s = size; s >= minSize; s -= 0.5) if (textWidth(text, s, font) <= width) return { text, size: s };
  let cut = [...text];
  while (cut.length > 1 && textWidth(`${cut.join("").trimEnd()}…`, minSize, font) > width) cut = cut.slice(0, -1);
  return { text: `${cut.join("").trimEnd()}…`, size: minSize };
}

const num = (n: number) => { if (!Number.isFinite(n)) throw new RangeError("invalid number"); return (Math.round(n * 1000) / 1000).toString(); };
const color = ([r, g, b]: Rgb) => `${num(r / 255)} ${num(g / 255)} ${num(b / 255)}`;
function pdfString(bytes: readonly number[]): string {
  return `(${bytes.map(b => b === 0x28 || b === 0x29 || b === 0x5c ? `\\${String.fromCharCode(b)}` : b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : `\\${b.toString(8).padStart(3, "0")}`).join("")})`;
}
// Four cubic Béziers approximate a circle; this is the control point distance for a unit radius.
const KAPPA = 0.5522847498;
const circlePath = (cx: number, cy: number, r: number) => {
  const k = r * KAPPA;
  return `${num(cx + r)} ${num(cy)} m ${num(cx + r)} ${num(cy + k)} ${num(cx + k)} ${num(cy + r)} ${num(cx)} ${num(cy + r)} c ${num(cx - k)} ${num(cy + r)} ${num(cx - r)} ${num(cy + k)} ${num(cx - r)} ${num(cy)} c `
    + `${num(cx - r)} ${num(cy - k)} ${num(cx - k)} ${num(cy - r)} ${num(cx)} ${num(cy - r)} c ${num(cx + k)} ${num(cy - r)} ${num(cx + r)} ${num(cy - k)} ${num(cx + r)} ${num(cy)} c h`;
};

/** The code an Arabic glyph is drawn with, for the text it stands for. */
type CidOf = (font: PdfFont, id: number, source: string) => number;

/** One page. Coordinates are points from the bottom left, as in PDF. */
export class PdfPage {
  readonly width: number; readonly height: number;
  readonly #ops: (string | ((cid: CidOf) => string))[] = []; readonly images: PdfImage[] = [];
  /** Arabic glyphs drawn on this page, by weight, in the order first drawn: each glyph with the text it stands for there. */
  readonly arabicGlyphs = new Map<PdfFont, Map<string, readonly [number, string]>>();
  constructor(width: number, height: number) {
    if (!(width > 0 && height > 0 && width <= 14400 && height <= 14400)) throw new RangeError("invalid page size");
    this.width = width; this.height = height;
  }
  rect(x: number, y: number, w: number, h: number, fill: Rgb): this { this.#ops.push(`${color(fill)} rg ${num(x)} ${num(y)} ${num(w)} ${num(h)} re f`); return this; }
  circle(cx: number, cy: number, r: number, fill: Rgb): this { this.#ops.push(`${color(fill)} rg ${circlePath(cx, cy, r)} f`); return this; }
  /**
   * Text with its baseline at `y`; `align` places it left of, centred on or right of `x`. Text with
   * Arabic is ordered by its first strong letter unless `direction` is given.
   */
  text(x: number, y: number, text: string, size: number, fill: Rgb, font: PdfFont = "regular", align: "left" | "center" | "right" = "left", direction?: "ltr" | "rtl"): this {
    const w = textWidth(text, size, font), left = align === "left" ? x : align === "center" ? x - w / 2 : x - w;
    if (!hasArabic(text) && direction !== "rtl") {
      const bytes = encode(text); if (!bytes.length) return this;
      this.#ops.push(`BT /${font === "bold" ? "F2" : "F1"} ${num(size)} Tf ${color(fill)} rg ${num(left)} ${num(y)} Td ${pdfString(bytes)} Tj ET`);
      return this;
    }
    const parts = runs(text, font, direction); if (!parts.length) return this;
    let used = this.arabicGlyphs.get(font);
    if (!used) { used = new Map(); this.arabicGlyphs.set(font, used); }
    // Glyph codes are chosen when the document is built: one glyph standing for two texts gets two codes.
    for (const run of parts) if (run.arabic) for (const g of run.glyphs) { const key = `${g.id}:${g.source}`; if (!used.has(key)) used.set(key, [g.id, g.source]); }
    const shows = (cid: CidOf) => parts.map(run => {
      if (!run.arabic) return `/${font === "bold" ? "F2" : "F1"} ${num(size)} Tf ${pdfString(run.bytes)} Tj`;
      // A mark (no advance) is drawn centred over the letter before it, then the pen returns to after that letter.
      const tt = arabicFont(font), scale = 1000 / tt.unitsPerEm, hex = (g: Glyph) => `<${cid(font, g.id, g.source).toString(16).padStart(4, "0")}>`, parts: string[] = [];
      let letter: number | undefined;
      for (const g of run.glyphs) {
        if (g.mark && letter !== undefined) {
          const back = (tt.advances[letter]! / 2 + tt.middles[g.id]!) * scale - (tt.middles[letter]! - tt.advances[letter]! / 2) * scale;
          parts.push(num(back), hex(g), num(-back));
        } else { parts.push(hex(g)); if (!g.mark) letter = g.id; }
      }
      return `/${font === "bold" ? "A2" : "A1"} ${num(size)} Tf [${parts.join(" ")}] TJ`;
    });
    this.#ops.push(cid => `BT ${color(fill)} rg ${num(left)} ${num(y)} Td ${shows(cid).join(" ")} ET`);
    return this;
  }
  /** An image scaled to cover the box (cropped, not stretched), optionally clipped to the circle inside it. */
  image(image: PdfImage, x: number, y: number, w: number, h: number, clip: "box" | "circle" = "box"): this {
    const index = this.images.push(image), scale = Math.max(w / image.width, h / image.height);
    const iw = image.width * scale, ih = image.height * scale, ix = x + (w - iw) / 2, iy = y + (h - ih) / 2;
    const path = clip === "circle" ? circlePath(x + w / 2, y + h / 2, Math.min(w, h) / 2) : `${num(x)} ${num(y)} ${num(w)} ${num(h)} re`;
    this.#ops.push(`q ${path} W n ${num(iw)} 0 0 ${num(ih)} ${num(ix)} ${num(iy)} cm /Im${index} Do Q`);
    return this;
  }
  /** Filled squares, for a QR code: `modules[row][col]` true is dark; row 0 is the top. */
  modules(modules: readonly (readonly boolean[])[], x: number, y: number, size: number, fill: Rgb): this {
    const n = modules.length, cell = size / n, parts: string[] = [];
    modules.forEach((row, r) => row.forEach((dark, c) => { if (dark) parts.push(`${num(x + c * cell)} ${num(y + size - (r + 1) * cell)} ${num(cell)} ${num(cell)} re`); }));
    if (parts.length) this.#ops.push(`${color(fill)} rg ${parts.join(" ")} f`);
    return this;
  }
  /** The page's drawing operators; `cid` gives each Arabic glyph's code (the glyph id unless the document chose another). */
  content(cid: CidOf = (_font, id) => id): string { return this.#ops.map(op => typeof op === "string" ? op : op(cid)).join("\n"); }
}

/** The whole document. `title` goes in the document information. */
export function buildPdf(pages: readonly PdfPage[], title: string): Buffer {
  if (!pages.length) throw new RangeError("no pages");
  const objects: Buffer[] = [];
  const add = (body: Buffer | string) => objects.push(typeof body === "string" ? Buffer.from(body, "latin1") : body);
  const stream = (dict: string, data: Buffer) => Buffer.concat([Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`, "latin1"), data, Buffer.from("\nendstream", "latin1")]);
  // 1 catalog, 2 pages, 3 and 4 fonts, 5 info; then the Arabic fonts if drawn; then per page: page, content, images.
  add("<< /Type /Catalog /Pages 2 0 R >>");
  add("");
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
  add(`<< /Title ${pdfString(encode(title))} /Producer (StudentHub) >>`);
  // The Arabic fonts, only when a page draws Arabic: each a Type 0 font over the embedded TrueType, with a ToUnicode map.
  const arabicResources: string[] = [], codes = new Map<PdfFont, Map<string, number>>();
  for (const font of ["regular", "bold"] as const) {
    // Each glyph is drawn with its own id as code, and stands for the text it was first drawn for. A glyph that
    // also stands for another text (an Arabic-Indic and an Eastern Arabic-Indic digit share one) gets a further
    // code past the font's last glyph, so the text map gives each back as typed.
    const tt = arabicFont(font), code = new Map<string, number>(), glyphOf = new Map<number, number>(), textOf = new Map<number, string>();
    let next = tt.advances.length;
    for (const page of pages) for (const [key, [id, source]] of page.arabicGlyphs.get(font) ?? []) {
      if (code.has(key)) continue;
      const cid = glyphOf.has(id) ? next++ : id;
      if (cid > 0xffff) throw new RangeError("too many Arabic glyph codes");
      code.set(key, cid); glyphOf.set(cid, id); textOf.set(cid, source);
    }
    if (!code.size) continue;
    codes.set(font, code);
    const type0 = objects.length + 1, scale = 1000 / tt.unitsPerEm, ids = [...textOf.keys()].sort((a, b) => a - b), identity = next === tt.advances.length;
    add(`<< /Type /Font /Subtype /Type0 /BaseFont /${tt.name} /Encoding /Identity-H /DescendantFonts [${type0 + 1} 0 R] /ToUnicode ${type0 + 4} 0 R >>`);
    add(`<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${tt.name} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${type0 + 2} 0 R /CIDToGIDMap ${identity ? "/Identity" : `${type0 + 5} 0 R`} /DW 1000 /W [${ids.map(id => `${id} [${num(tt.advances[glyphOf.get(id)!]! * scale)}]`).join(" ")}] >>`);
    add(`<< /Type /FontDescriptor /FontName /${tt.name} /Flags 4 /FontBBox [${tt.bbox.map(v => num(v * scale)).join(" ")}] /ItalicAngle 0 /Ascent ${num(tt.ascent * scale)} /Descent ${num(tt.descent * scale)} /CapHeight ${num(tt.ascent * scale)} /StemV 80 /FontFile2 ${type0 + 3} 0 R >>`);
    add(stream(`/Length1 ${tt.file.length} /Filter /FlateDecode`, deflateSync(tt.file)));
    const hex = (text: string) => [...text].flatMap(ch => { const c = ch.codePointAt(0)!; return c > 0xffff ? [0xd800 + ((c - 0x10000) >> 10), 0xdc00 + ((c - 0x10000) & 0x3ff)] : [c]; }).map(u => u.toString(16).padStart(4, "0")).join("");
    const chars: string[] = [];
    for (let i = 0; i < ids.length; i += 100) {
      const block = ids.slice(i, i + 100);
      chars.push(`${block.length} beginbfchar\n${block.map(id => `<${id.toString(16).padStart(4, "0")}> <${hex(textOf.get(id)!)}>`).join("\n")}\nendbfchar`);
    }
    add(stream("", Buffer.from(["/CIDInit /ProcSet findresource begin", "12 dict begin", "begincmap", "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
      "/CMapName /Adobe-Identity-UCS def", "/CMapType 2 def", "1 begincodespacerange", "<0000> <FFFF>", "endcodespacerange", ...chars,
      "endcmap", "CMapName currentdict /CMap defineresource pop", "end", "end"].join("\n"), "latin1")));
    if (!identity) {
      // Code to glyph, two bytes a code: a glyph's own id maps to itself, a further code to the glyph it shares.
      const map = Buffer.alloc(next * 2);
      for (let cid = 0; cid < next; cid++) map.writeUInt16BE(glyphOf.get(cid) ?? cid, cid * 2);
      add(stream("/Filter /FlateDecode", deflateSync(map)));
    }
    arabicResources.push(`/${font === "bold" ? "A2" : "A1"} ${type0} 0 R`);
  }
  const kids: number[] = [];
  for (const page of pages) {
    const pageId = objects.length + 1, contentId = pageId + 1, firstImage = pageId + 2;
    const xobjects = page.images.map((_, i) => `/Im${i + 1} ${firstImage + i} 0 R`).join(" ");
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(page.width)} ${num(page.height)}] /Contents ${contentId} 0 R /Resources << /Font << /F1 3 0 R /F2 4 0 R${arabicResources.map(r => ` ${r}`).join("")} >>${xobjects ? ` /XObject << ${xobjects} >>` : ""} >> >>`);
    add(stream("", Buffer.from(page.content((font, id, source) => codes.get(font)!.get(`${id}:${source}`)!), "latin1")));
    for (const image of page.images) add(stream(`/Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace ${image.colorSpace} /BitsPerComponent ${image.bits} /Filter /${image.filter}${image.decodeParms ? ` /DecodeParms ${image.decodeParms}` : ""}`, image.data));
    kids.push(pageId);
  }
  objects[1] = Buffer.from(`<< /Type /Pages /Kids [${kids.map(k => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`, "latin1");
  const parts: Buffer[] = [Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n", "latin1")];
  const offsets: number[] = []; let length = parts[0]!.length;
  objects.forEach((body, i) => {
    const chunk = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, "latin1"), body, Buffer.from("\nendobj\n", "latin1")]);
    offsets.push(length); parts.push(chunk); length += chunk.length;
  });
  const xref = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`, ...offsets.map(o => `${String(o).padStart(10, "0")} 00000 n \n`)].join("");
  parts.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${length}\n%%EOF\n`, "latin1"));
  return Buffer.concat(parts);
}

/** A baseline or progressive JPEG as a PDF image, or null when it is not one this writer can place (8-bit gray, RGB or CMYK). */
export function readJpeg(bytes: Buffer): PdfImage | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let i = 2;
  while (i + 4 <= bytes.length) {
    if (bytes[i] !== 0xff) return null;
    const marker = bytes[i + 1]!;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    const size = bytes.readUInt16BE(i + 2);
    if (size < 2 || i + 2 + size > bytes.length) return null;
    // A start-of-frame marker (SOF0 to SOF15, except DHT, JPG and DAC, which share the range).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (size < 8) return null;
      const bits = bytes[i + 4]!, height = bytes.readUInt16BE(i + 5), width = bytes.readUInt16BE(i + 7), components = bytes[i + 9]!;
      const space = components === 1 ? "/DeviceGray" : components === 3 ? "/DeviceRGB" : components === 4 ? "/DeviceCMYK" : undefined;
      // Baseline, extended and progressive JPEGs only: those are what DCTDecode reads.
      if (bits !== 8 || !space || !width || !height || marker > 0xc2) return null;
      // Adobe CMYK JPEGs are stored inverted.
      return { width, height, bits: 8, colorSpace: space === "/DeviceCMYK" ? "/DeviceCMYK /Decode [1 0 1 0 1 0 1 0]" : space, filter: "DCTDecode", data: bytes };
    }
    if (marker === 0xda || marker === 0xd9) return null;
    i += 2 + size;
  }
  return null;
}

/** The most pixels a PNG may declare; checked in IHDR before anything is inflated. */
export const PNG_MAX_PIXELS = 1_000_000;
/** The longest side, in pixels, a PNG photo is kept at: the card photo is 27 mm across, about 320 px at 300 dpi. */
export const PHOTO_MAX_SIDE = 320;

/**
 * A PNG as a small PDF image. Every PNG is decoded here, flattened onto white (alpha channels, and
 * palette alpha from tRNS) and box-downscaled so its longest side is at most PHOTO_MAX_SIDE; only
 * that small RGB image is kept, so a batch of cards never holds full-size photos. The decoded size
 * is bounded before inflating: at most PNG_MAX_PIXELS, and the inflate may not produce one byte
 * more than the declared rows. Interlaced PNGs, 16-bit samples and a colour-key tRNS on gray or RGB
 * are not placed (null).
 */
export function readPng(bytes: Buffer): PdfImage | null {
  const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(SIGNATURE)) return null;
  let i = 8, width = 0, height = 0, bits = 0, type = -1, interlace = 0, palette: Buffer | null = null, alpha: Buffer | null = null;
  const idat: Buffer[] = [];
  while (i + 12 <= bytes.length) {
    const size = bytes.readUInt32BE(i), kind = bytes.toString("latin1", i + 4, i + 8), data = bytes.subarray(i + 8, i + 8 + size);
    if (i + 12 + size > bytes.length) return null;
    if (kind === "IHDR") { if (size !== 13) return null; width = data.readUInt32BE(0); height = data.readUInt32BE(4); bits = data[8]!; type = data[9]!; interlace = data[12]!; }
    else if (kind === "PLTE") palette = Buffer.from(data);
    else if (kind === "tRNS") alpha = Buffer.from(data);
    else if (kind === "IDAT") idat.push(data);
    else if (kind === "IEND") break;
    i += 12 + size;
  }
  const channels = type === 0 || type === 3 ? 1 : type === 2 ? 3 : type === 4 ? 2 : type === 6 ? 4 : 0;
  if (!channels || !width || !height || width * height > PNG_MAX_PIXELS || interlace !== 0 || bits !== 8 || !idat.length) return null;
  if (alpha && type !== 3) return null;
  let colours: Buffer | null = null;
  if (type === 3) {
    if (!palette || palette.length % 3 || palette.length > 768 || (alpha && alpha.length > palette.length / 3)) return null;
    // Palette transparency: blend each entry onto white, as the alpha path does per pixel.
    colours = palette;
    for (let e = 0; alpha && e < alpha.length; e++) for (let k = 0; k < 3; k++) colours[e * 3 + k] = Math.round(colours[e * 3 + k]! * alpha[e]! / 255 + 255 * (1 - alpha[e]! / 255));
  }
  const stride = width * channels, expected = (stride + 1) * height;
  let raw: Buffer;
  try { raw = inflateSync(Buffer.concat(idat), { maxOutputLength: expected }); } catch { return null; }
  if (raw.length !== expected) return null;
  // Box-downscale while undoing the PNG filters row by row: only the previous row and the small output are held.
  const scale = Math.min(1, PHOTO_MAX_SIDE / Math.max(width, height));
  const outW = Math.max(1, Math.round(width * scale)), outH = Math.max(1, Math.round(height * scale));
  const sums = new Float64Array(outW * outH * 3), counts = new Uint32Array(outW * outH);
  let prev = Buffer.alloc(stride), line = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!, src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? line[x - channels]! : 0, b = prev[x]!, c = x >= channels ? prev[x - channels]! : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      const predictor = filter === 0 ? 0 : filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : filter === 4 ? (pa <= pb && pa <= pc ? a : pb <= pc ? b : c) : -1;
      if (predictor < 0) return null;
      line[x] = (src[x]! + predictor) & 0xff;
    }
    const oy = Math.min(outH - 1, Math.floor(y * outH / height));
    for (let x = 0; x < width; x++) {
      const o = oy * outW + Math.min(outW - 1, Math.floor(x * outW / width)), at = x * channels;
      let rgb: [number, number, number];
      if (colours) { const e = line[at]!; if (e * 3 + 2 >= colours.length) return null; rgb = [colours[e * 3]!, colours[e * 3 + 1]!, colours[e * 3 + 2]!]; }
      else {
        const opacity = channels === 2 || channels === 4 ? line[at + channels - 1]! / 255 : 1;
        const flat = (v: number) => v * opacity + 255 * (1 - opacity);
        rgb = channels <= 2 ? [flat(line[at]!), flat(line[at]!), flat(line[at]!)] : [flat(line[at]!), flat(line[at + 1]!), flat(line[at + 2]!)];
      }
      sums[o * 3] += rgb[0]; sums[o * 3 + 1] += rgb[1]; sums[o * 3 + 2] += rgb[2]; counts[o]!++;
    }
    [prev, line] = [line, prev];
  }
  const out = Buffer.alloc(outW * outH * 3);
  for (let o = 0; o < outW * outH; o++) for (let k = 0; k < 3; k++) out[o * 3 + k] = Math.round(sums[o * 3 + k]! / counts[o]!);
  return { width: outW, height: outH, bits: 8, colorSpace: "/DeviceRGB", filter: "FlateDecode", data: deflateSync(out) };
}

/** A JPEG or PNG photo as a PDF image, or null. */
export const readImage = (bytes: Buffer, mime: string): PdfImage | null => mime === "image/jpeg" ? readJpeg(bytes) : mime === "image/png" ? readPng(bytes) : null;
