import { EVALUATION_DEPARTMENTS } from "./candidate-evaluations.js";
import type { EvaluationDetail } from "./candidate-evaluation-records.js";
import { longDate } from "./id-card-pdf.js";
import { isRtlLine } from "./arabic-text.js";
import { buildPdf, PdfPage, textWidth, writable, type PdfFont, type Rgb } from "./pdf.js";

/**
 * One candidate evaluation as an A4 portrait PDF (contract A-30, slice 5; legacy
 * `CandidateEvaluationController::actionPdf`, view `candidate-evaluation-report-pdf.php`): the
 * StudentHub name, "Candidate evaluation", the department and the person, the period, when and by
 * whom it was written, then every question with its rating out of 10 and the answer. Long answers
 * wrap and run onto further pages, each page numbered.
 *
 * Arabic prints as legacy's mPDF printed it: shaped, right to left, a paragraph that starts in
 * Arabic aligned right, Latin words and numbers inside it in their order. A character in a script
 * the PDF has no font for (neither Latin nor Arabic) is not dropped silently: the PDF prints what
 * it can and says the full text is on the evaluation page.
 */
export const A4_PORTRAIT = { width: 595.28, height: 841.89 } as const;
const NAVY: Rgb = [0x1f, 0x2a, 0x6b], INK: Rgb = [0x1f, 0x23, 0x33], GREY: Rgb = [0x6b, 0x70, 0x80], RULE: Rgb = [0xd6, 0xd9, 0xe0], WHITE: Rgb = [255, 255, 255];
const MARGIN = 56, BOTTOM = 64;
export const OTHER_SCRIPT_NOTE = "(Part of this text is in a script this PDF cannot show; see the evaluation page.)";

/** `text` as lines no wider than `width`: paragraphs kept, words wrapped, a word too long for a line broken. */
export function wrapText(text: string, width: number, size: number, font: PdfFont = "regular"): string[] {
  const lines: string[] = [];
  for (const paragraph of text.replace(/\r\n?/g, "\n").split("\n")) {
    let line = "";
    for (const word of paragraph.split(/[ \t]+/).filter(Boolean)) {
      const candidate = line ? `${line} ${word}` : word;
      if (textWidth(candidate, size, font) <= width) { line = candidate; continue; }
      if (line) lines.push(line);
      line = "";
      let rest = [...word];
      while (textWidth(rest.join(""), size, font) > width) {
        let n = rest.length;
        while (n > 1 && textWidth(rest.slice(0, n).join(""), size, font) > width) n--;
        lines.push(rest.slice(0, n).join("")); rest = rest.slice(n);
      }
      line = rest.join("");
    }
    lines.push(line);
  }
  while (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines;
}

/** The text in characters the PDF can draw (Latin and Arabic), and whether anything had to be left out. */
function printable(raw: string): { readonly text: string; readonly cut: boolean } {
  // NFC first, so the text wrapped and drawn is the text checked (a decomposed accent stays with its letter).
  const text = raw.replace(/\t/g, " ").normalize("NFC");
  if (writable(text.replace(/\n/g, " "))) return { text, cut: false };
  const kept = [...text.normalize("NFC")].filter(ch => ch === "\n" || writable(ch)).join("").replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").trim();
  return { text: kept, cut: true };
}

const departmentName = (code: number) => EVALUATION_DEPARTMENTS.find(d => d.code === code)?.name ?? "Unknown department";

class Writer {
  readonly pages: PdfPage[] = [];
  #page!: PdfPage; y = 0;
  constructor() { this.newPage(); }
  get page(): PdfPage { return this.#page; }
  newPage(): void {
    this.#page = new PdfPage(A4_PORTRAIT.width, A4_PORTRAIT.height).rect(0, 0, A4_PORTRAIT.width, A4_PORTRAIT.height, WHITE);
    this.pages.push(this.#page); this.y = A4_PORTRAIT.height - MARGIN;
  }
  /** Room for `height` more points on this page, or a new page. */
  need(height: number): void { if (this.y - height < BOTTOM) this.newPage(); }
  /** Lines of one paragraph; a right-to-left paragraph is aligned to the right margin and every line keeps its direction. */
  lines(lines: readonly string[], size: number, fill: Rgb, font: PdfFont = "regular", x = MARGIN, direction: "ltr" | "rtl" = "ltr"): void {
    const lead = size * 1.35;
    for (const line of lines) {
      this.need(lead); this.y -= lead;
      if (direction === "rtl") this.#page.text(A4_PORTRAIT.width - MARGIN, this.y, line, size, fill, font, "right", "rtl");
      else this.#page.text(x, this.y, line, size, fill, font, "left", "ltr");
    }
  }
}

export function candidateEvaluationPdf(e: EvaluationDetail): Buffer {
  const w = new Writer(), width = A4_PORTRAIT.width - 2 * MARGIN;
  const paragraph = (raw: string, size: number, fill: Rgb, font: PdfFont = "regular", x = MARGIN) => {
    const p = printable(raw);
    for (const part of p.text.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n")) w.lines(wrapText(part, width - (x - MARGIN), size, font), size, fill, font, x, isRtlLine(part) ? "rtl" : "ltr");
    if (p.cut) w.lines(wrapText(OTHER_SCRIPT_NOTE, width - (x - MARGIN), size - 1.5), size - 1.5, GREY, "regular", x);
  };
  w.page.text(MARGIN, w.y - 20, "StudentHub", 22, NAVY, "bold"); w.y -= 52;
  w.page.text(MARGIN, w.y, "Candidate evaluation", 18, INK, "bold"); w.y -= 8;
  paragraph(`Department: ${departmentName(e.department)}`, 12, INK, "bold");
  paragraph(`About: ${e.personName ?? "Unnamed person"}`, 12, INK, "bold");
  paragraph(`Period: ${longDate(e.startDate)} to ${longDate(e.endDate)}`, 11, INK);
  paragraph(`Written on ${longDate(e.createdAt.slice(0, 10))} by ${e.staffName ?? "an unknown staff member"}`, 11, GREY);
  paragraph(`Average rating: ${e.averageRating} out of 10`, 11, INK);
  for (const [i, a] of e.answers.entries()) {
    w.need(70); w.y -= 14; w.page.rect(MARGIN, w.y, width, 0.8, RULE); w.y -= 4;
    paragraph(`${i + 1}. ${a.question}`, 11.5, INK, "bold");
    paragraph(`Rating: ${a.rating} out of 10`, 10.5, NAVY, "bold");
    paragraph(a.answer, 10.5, INK);
  }
  const count = w.pages.length;
  w.pages.forEach((page, i) => page.text(A4_PORTRAIT.width - MARGIN, 36, `Page ${i + 1} of ${count}`, 9, GREY, "regular", "right"));
  return buildPdf(w.pages, "StudentHub candidate evaluation");
}
