/**
 * Arabic text for the PDF writer: contextual shaping and right-to-left ordering, so a line can be
 * drawn left to right glyph by glyph in a font without layout tables.
 *
 * Shaping maps each letter to its Unicode presentation form (isolated, final, initial or medial)
 * from whether its neighbours join it, and lam followed by an alef to the lam-alef ligature. Marks
 * (harakat) are transparent: they do not break a join and stay after their letter.
 *
 * Ordering follows the Unicode bidirectional algorithm for one paragraph without explicit
 * embeddings: the first strong letter sets the line's direction; Arabic letters run right to left;
 * Latin words and numbers keep their order inside them; spaces and punctuation between two runs of
 * the same direction join them, otherwise they take the line's direction; brackets in a
 * right-to-left run are mirrored.
 */

// Joining type and presentation forms [isolated, final, initial, medial] of each letter.
// D joins on both sides, R only to the letter before it (in reading order), U to neither.
type Joining = "D" | "R" | "U" | "C";
interface Letter { readonly join: Joining; readonly forms: readonly number[] }
const LETTERS = new Map<number, Letter>();
const dual = (cp: number, isolated: number) => LETTERS.set(cp, { join: "D", forms: [isolated, isolated + 1, isolated + 2, isolated + 3] });
const right = (cp: number, isolated: number) => LETTERS.set(cp, { join: "R", forms: [isolated, isolated + 1] });
LETTERS.set(0x0621, { join: "U", forms: [0xfe80] });
right(0x0622, 0xfe81); right(0x0623, 0xfe83); right(0x0624, 0xfe85); right(0x0625, 0xfe87);
dual(0x0626, 0xfe89); right(0x0627, 0xfe8d); dual(0x0628, 0xfe8f); right(0x0629, 0xfe93);
for (const [cp, form] of [[0x062a, 0xfe95], [0x062b, 0xfe99], [0x062c, 0xfe9d], [0x062d, 0xfea1], [0x062e, 0xfea5]] as const) dual(cp, form);
for (const [cp, form] of [[0x062f, 0xfea9], [0x0630, 0xfeab], [0x0631, 0xfead], [0x0632, 0xfeaf]] as const) right(cp, form);
for (const [cp, form] of [[0x0633, 0xfeb1], [0x0634, 0xfeb5], [0x0635, 0xfeb9], [0x0636, 0xfebd], [0x0637, 0xfec1], [0x0638, 0xfec5], [0x0639, 0xfec9], [0x063a, 0xfecd],
  [0x0641, 0xfed1], [0x0642, 0xfed5], [0x0643, 0xfed9], [0x0644, 0xfedd], [0x0645, 0xfee1], [0x0646, 0xfee5], [0x0647, 0xfee9]] as const) dual(cp, form);
right(0x0648, 0xfeed); right(0x0649, 0xfeef); dual(0x064a, 0xfef1);
// Letters of Persian and Urdu names, from the Presentation Forms-A block.
right(0x0671, 0xfb50); dual(0x067e, 0xfb56); dual(0x0686, 0xfb7a); right(0x0698, 0xfb8a); dual(0x06a9, 0xfb8e); dual(0x06af, 0xfb92); dual(0x06cc, 0xfbfc);
// Tatweel joins both sides and has one form.
LETTERS.set(0x0640, { join: "C", forms: [0x0640] });

const LAM = 0x0644;
// Lam-alef ligatures [isolated, final], by the alef that follows the lam.
const LAM_ALEF = new Map<number, readonly [number, number]>([[0x0622, [0xfef5, 0xfef6]], [0x0623, [0xfef7, 0xfef8]], [0x0625, [0xfef9, 0xfefa]], [0x0627, [0xfefb, 0xfefc]]]);

/** Arabic marks (harakat, superscript alef): they sit on the letter before them and never break a join. */
const isMark = (cp: number) => (cp >= 0x064b && cp <= 0x065f) || cp === 0x0670;
const isArabicDigit = (cp: number) => (cp >= 0x0660 && cp <= 0x0669) || (cp >= 0x06f0 && cp <= 0x06f9);
const isRtl = (cp: number) => !isArabicDigit(cp) && ((cp >= 0x0590 && cp <= 0x08ff) || (cp >= 0xfb1d && cp <= 0xfdff) || (cp >= 0xfe70 && cp <= 0xfefc));
/** Whether a character is in the Arabic blocks the PDF draws in the Arabic font. */
export const isArabicScript = (cp: number) => (cp >= 0x0600 && cp <= 0x06ff) || (cp >= 0xfb50 && cp <= 0xfdff) || (cp >= 0xfe70 && cp <= 0xfefc);

/** One drawn character: what is drawn (`out`, a presentation form or the character itself) and the text it stands for (empty for a mark inside a lam-alef, which the ligature stands for). */
export interface Shaped { readonly out: string; readonly source: string }

/** Logical-order shaping: presentation forms by joining, lam-alef ligatures, marks kept after their letter. */
export function shapeArabic(text: string): Shaped[] {
  const cps = [...text].map(ch => ch.codePointAt(0)!);
  const joinOf = (i: number): Joining | undefined => LETTERS.get(cps[i]!)?.join;
  // The nearest letter before or after `i`, skipping marks.
  const neighbour = (i: number, step: 1 | -1) => { let j = i + step; while (j >= 0 && j < cps.length && isMark(cps[j]!)) j += step; return j >= 0 && j < cps.length ? j : -1; };
  const joinsNext = (j: number) => j >= 0 && (joinOf(j) === "D" || joinOf(j) === "C");
  const joinsPrevious = (j: number) => j >= 0 && (joinOf(j) === "D" || joinOf(j) === "R" || joinOf(j) === "C");
  const out: Shaped[] = [];
  for (let i = 0; i < cps.length; i++) {
    const cp = cps[i]!, letter = LETTERS.get(cp), before = neighbour(i, -1);
    if (!letter) { out.push({ out: String.fromCodePoint(cp), source: String.fromCodePoint(cp) }); continue; }
    const prev = joinsNext(before);
    const after = neighbour(i, 1);
    if (cp === LAM && after >= 0 && LAM_ALEF.has(cps[after]!)) {
      // The ligature takes the lam's place and stands for lam, marks and alef as typed; marks between
      // lam and alef are drawn after it and stand for nothing more, so the text keeps the mark's place.
      const [isolated, final] = LAM_ALEF.get(cps[after]!)!;
      out.push({ out: String.fromCodePoint(prev ? final : isolated), source: String.fromCodePoint(...cps.slice(i, after + 1)) });
      for (let m = i + 1; m < after; m++) out.push({ out: String.fromCodePoint(cps[m]!), source: "" });
      i = after; continue;
    }
    const next = letter.join !== "U" && letter.join !== "R" && joinsPrevious(after);
    const joinPrev = letter.join !== "U" && prev;
    const form = letter.forms.length === 1 ? letter.forms[0]! : joinPrev && next ? letter.forms[3]! : joinPrev ? letter.forms[1]! : next ? letter.forms[2]! : letter.forms[0]!;
    out.push({ out: String.fromCodePoint(form), source: String.fromCodePoint(cp) });
  }
  return out;
}

type Bidi = "L" | "R" | "EN" | "AN" | "N" | "NSM";
/**
 * Arabic signs whose Unicode bidi class is not a strong letter: the comma is a common separator
 * and the percent sign a number terminator (both neutral here); the decimal and thousands
 * separators are part of an Arabic number. The semicolon, question mark and star stay strong
 * right-to-left letters (class AL), as Unicode has them.
 */
const ARABIC_NEUTRAL = new Set([0x060c, 0x066a]);
const ARABIC_NUMBER_SEPARATOR = new Set([0x066b, 0x066c]);
function bidiClass(cp: number): Bidi {
  if (isMark(cp)) return "NSM";
  if (ARABIC_NEUTRAL.has(cp)) return "N";
  if (ARABIC_NUMBER_SEPARATOR.has(cp)) return "AN";
  if (cp >= 0x30 && cp <= 0x39) return "EN";
  if (isArabicDigit(cp)) return "AN";
  if (isRtl(cp)) return "R";
  const ch = String.fromCodePoint(cp);
  return /[\p{L}\p{M}]/u.test(ch) ? "L" : "N";
}

/** Whether a line reads right to left: its first strong letter is Arabic (or Hebrew). */
export function isRtlLine(text: string): boolean {
  for (const ch of text) { const c = bidiClass(ch.codePointAt(0)!); if (c === "L") return false; if (c === "R") return true; }
  return false;
}

const OPENING: Readonly<Record<string, string>> = { "(": ")", "[": "]", "{": "}" };
const MIRROR: Readonly<Record<string, string>> = { "(": ")", ")": "(", "[": "]", "]": "[", "{": "}", "}": "{", "<": ">", ">": "<", "«": "»", "»": "«" };

/**
 * One line in drawing order, left to right: shaped, with right-to-left runs reversed (a letter's
 * marks still follow it) and Latin words and numbers kept in their order. The line's direction is
 * its first strong letter's unless given (a wrapped paragraph's later lines keep the paragraph's).
 */
export function visualLine(text: string, direction?: "ltr" | "rtl"): Shaped[] {
  const shaped = shapeArabic(text);
  if (!shaped.length) return shaped;
  const base = (direction ?? (isRtlLine(text) ? "rtl" : "ltr")) === "rtl" ? 1 : 0;
  // Bidi class of each item, from the first character it stands for; a mark takes its letter's.
  const cls: Bidi[] = [];
  for (const s of shaped) { const c = bidiClass((s.source || s.out).codePointAt(0)!); cls.push(c === "NSM" ? (cls.at(-1) ?? "N") : c); }
  // Numbers (UAX #9 W2, W4, W5, W7): European digits after an Arabic letter act as Arabic numbers; one separator
  // between two numbers of a kind, and a sign such as % or a currency beside European digits, join the number;
  // European digits after a Latin letter (or at the start of a left-to-right line) act as Latin.
  // W2 looks back for an Arabic letter only: the start of the line is not one, whatever the line's direction.
  let strong: "L" | "R" | undefined;
  const resolved: Bidi[] = cls.map(c => { if (c === "L" || c === "R") strong = c; return c === "EN" && strong === "R" ? "AN" : c; });
  const sourceOf = (i: number) => shaped[i]!.source || shaped[i]!.out;
  for (let i = 1; i + 1 < resolved.length; i++) {
    const [a, b] = [resolved[i - 1], resolved[i + 1]];
    if (resolved[i] === "N" && a === b && ((a === "EN" && /^[+\-.,:/\u00a0]$/u.test(sourceOf(i))) || (a === "AN" && /^[.,:/\u060c\u00a0]$/u.test(sourceOf(i))))) resolved[i] = a!;
  }
  for (let i = 0; i < resolved.length; i++) {
    if (resolved[i] !== "N" || !/^[#$%\u00b0\u066a\p{Sc}]$/u.test(sourceOf(i))) continue;
    let j = i; while (j < resolved.length && resolved[j] === "N" && /^[#$%\u00b0\u066a\p{Sc}]$/u.test(sourceOf(j))) j++;
    if (resolved[i - 1] === "EN" || resolved[j] === "EN") for (let k = i; k < j; k++) resolved[k] = "EN";
    i = j;
  }
  strong = base ? "R" : "L";
  for (let i = 0; i < resolved.length; i++) { const c = resolved[i]!; if (c === "L" || c === "R") strong = c; else if (c === "EN" && strong === "L") resolved[i] = "L"; }
  // Paired brackets (UAX #9 N0): a pair takes the line's direction when that is inside it; else the other
  // direction when that is inside it and also before it; a pair with nothing strong inside is left to N1.
  const strongOf = (c: Bidi | undefined): "L" | "R" | undefined => c === "L" ? "L" : c === "R" || c === "AN" || c === "EN" ? "R" : undefined;
  const embedding = base ? "R" : "L", opposite = base ? "L" : "R", pairs: [number, number][] = [], open: [string, number][] = [];
  for (let i = 0; i < resolved.length; i++) {
    if (resolved[i] !== "N") continue;
    const ch = sourceOf(i);
    if (ch in OPENING) { if (open.length === 63) break; open.push([OPENING[ch]!, i]); continue; }
    let at = open.length - 1; while (at >= 0 && open[at]![0] !== ch) at--;
    if (at >= 0) { pairs.push([open[at]![1], i]); open.length = at; }
  }
  pairs.sort((a, b) => a[0] - b[0]);
  for (const [o, c] of pairs) {
    const inside = new Set(resolved.slice(o + 1, c).map(strongOf));
    let d: "L" | "R" | undefined;
    if (inside.has(embedding)) d = embedding;
    else if (inside.has(opposite)) {
      let before: "L" | "R" | undefined;
      for (let k = o - 1; k >= 0 && !before; k--) before = strongOf(resolved[k]);
      d = (before ?? embedding) === opposite ? opposite : embedding;
    }
    if (d) resolved[o] = resolved[c] = d;
  }
  // Neutrals between two runs of the same direction take it (numbers count as right to left); otherwise the line's.
  const levels = resolved.map(() => 0);
  for (let i = 0; i < resolved.length;) {
    const c = resolved[i]!;
    if (c !== "N") {
      // Latin is even (0, or 2 inside a right-to-left line), Arabic odd, numbers left to right inside it.
      levels[i] = c === "L" ? (base ? 2 : 0) : c === "R" ? 1 : 2;
      i++; continue;
    }
    let j = i; while (j < resolved.length && resolved[j] === "N") j++;
    const left = strongOf(resolved[i - 1]) ?? (base ? "R" : "L"), rightSide = strongOf(resolved[j]) ?? (base ? "R" : "L");
    const d = left === rightSide ? left : base ? "R" : "L";
    for (let k = i; k < j; k++) levels[k] = d === "R" ? 1 : base ? 2 : 0;
    i = j;
  }
  // Reverse from the highest level down to the lowest odd one, keeping each letter's marks after it.
  const items = shaped.map((s, i) => ({ s: levels[i]! % 2 && MIRROR[s.out] ? { out: MIRROR[s.out]!, source: s.source } : s, level: levels[i]!, mark: isMark(s.out.codePointAt(0)!) }));
  const clusters: { items: typeof items; level: number }[] = [];
  for (const item of items) { const last = clusters.at(-1); if (item.mark && last) last.items.push(item); else clusters.push({ items: [item], level: item.level }); }
  const max = Math.max(...clusters.map(c => c.level));
  for (let level = max; level >= 1; level--) {
    for (let i = 0; i < clusters.length;) {
      if (clusters[i]!.level < level) { i++; continue; }
      let j = i; while (j < clusters.length && clusters[j]!.level >= level) j++;
      clusters.splice(i, j - i, ...clusters.slice(i, j).reverse());
      i = j;
    }
  }
  return clusters.flatMap(c => c.items.map(x => x.s));
}
