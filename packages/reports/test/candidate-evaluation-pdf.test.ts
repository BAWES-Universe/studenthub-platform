import assert from "node:assert/strict";
import test from "node:test";
import { A4_PORTRAIT, candidateEvaluationPdf, OTHER_SCRIPT_NOTE, textWidth, wrapText, type EvaluationDetail } from "../src/index.js";

/** The text operators of each page, decoded, in order. */
const pages = (pdf: Buffer) => pdf.toString("latin1").split(/\/Type \/Page\b/).slice(1).map(p => [...p.matchAll(/\(((?:\\.|[^\\)])*)\) Tj/g)].map(m => m[1]!.replace(/\\(.)/g, "$1")));
const pdfHasArabicFont = (pdf: Buffer) => pdf.toString("latin1").includes("/Type0");
const pageCount = (pdf: Buffer) => [...pdf.toString("latin1").matchAll(/\/Type \/Page\b/g)].length;

const EVALUATION: EvaluationDetail = {
  id: "00000000-0000-4000-8000-0000000000e1", personId: "alia", personName: "Alia Badr", department: 3, startDate: "2026-11-01", endDate: "2026-11-30",
  staffName: "Sara (HR)", createdAt: "2026-12-01 10:00", averageRating: "8.5",
  answers: [{ question: "Greets customers", rating: 9, answer: "Always warm.\nNever late." }, { question: "Knows the product range", rating: 8, answer: "Mostly" }],
};

test("EVALPDF_WRAP lines fit the width, paragraphs stay, and a word too long for a line is broken", () => {
  assert.deepEqual(wrapText("one two three", 1000, 10), ["one two three"]);
  assert.deepEqual(wrapText("first\n\nthird", 1000, 10), ["first", "", "third"], "paragraphs and blank lines kept");
  const narrow = wrapText("alpha beta gamma delta", textWidth("gamma delta", 10), 10);
  assert.deepEqual(narrow, ["alpha beta", "gamma delta"]);
  const long = wrapText("x".repeat(300), 100, 10);
  assert.ok(long.length > 1 && long.every(l => textWidth(l, 10) <= 100), "a long word is broken to fit");
  assert.equal(long.join(""), "x".repeat(300), "nothing lost when breaking");
  assert.deepEqual(wrapText("trailing\n\n", 1000, 10), ["trailing"]);
  const dashes = wrapText("—".repeat(80), A4_PORTRAIT.width - 112, 10.5);
  assert.ok(dashes.length > 1 && dashes.every(l => textWidth(l, 10.5) <= A4_PORTRAIT.width - 112), "80 em dashes wrap inside the page");
});

test("EVALPDF_WRAP a decomposed accent stays on its letter when a long word breaks: the text wrapped is the text checked, in NFC", () => {
  // 48 W, l, l: just fits the line; "i" plus a combining acute is wider as í than as i, so the break falls at that letter.
  const pdf = candidateEvaluationPdf({ ...EVALUATION, answers: [{ question: "Greets customers", rating: 9, answer: `${"W".repeat(48)}lli\u0301` }] });
  assert.ok(pdf.toString("latin1").includes("(\\355) Tj"), "the í moves to the next line whole");
});

test("EVALPDF_LAYOUT the evaluation as legacy printed it: department, person, period, writer, then each question's rating and answer", () => {
  const pdf = candidateEvaluationPdf(EVALUATION);
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  assert.match(pdf.toString("latin1"), new RegExp(`/MediaBox \\[0 0 ${A4_PORTRAIT.width} ${A4_PORTRAIT.height}\\]`), "A4 portrait");
  assert.deepEqual(pages(pdf), [["StudentHub", "Candidate evaluation", "Department: Call Centre Agent", "About: Alia Badr", "Period: 1 November 2026 to 30 November 2026",
    "Written on 1 December 2026 by Sara (HR)", "Average rating: 8.5 out of 10",
    "1. Greets customers", "Rating: 9 out of 10", "Always warm.", "Never late.", "2. Knows the product range", "Rating: 8 out of 10", "Mostly", "Page 1 of 1"]]);
});

test("EVALPDF_PAGES long answers run onto numbered pages and no line falls off the page", () => {
  const answer = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
  const pdf = candidateEvaluationPdf({ ...EVALUATION, answers: Array.from({ length: 6 }, (_, i) => ({ question: `Question ${i + 1}`, rating: 5, answer })) });
  const n = pageCount(pdf);
  assert.ok(n >= 3, `several pages (${n})`);
  const text = pages(pdf);
  assert.deepEqual(text.map(p => p.at(-1)), Array.from({ length: n }, (_, i) => `Page ${i + 1} of ${n}`), "every page numbered");
  assert.equal(text.flat().filter(t => /^\d\. Question \d$/.test(t)).length, 6, "every question printed");
  const words = text.flat().join(" ").match(/word\d+/g)!;
  assert.equal(words.length, 6 * 400, "every word of every answer printed");
  const ys = [...pdf.toString("latin1").matchAll(/[\d.]+ ([\d.]+) Td/g)].map(m => Number(m[1]));
  assert.ok(ys.length && ys.every(y => y >= 30 && y <= A4_PORTRAIT.height), "every line on the page");
});

/** Each Arabic TJ: where its text object starts (x), and the text it stands for in drawing order, read back through the ToUnicode map. */
function arabicShown(pdf: Buffer): { x: number; text: string }[] {
  const text = pdf.toString("latin1"), map = new Map<string, string>();
  const blocks = [...text.matchAll(/beginbfchar\n([\s\S]*?)\nendbfchar/g)].map(m => m[1]!).join("\n");
  for (const m of blocks.matchAll(/<([0-9a-f]{4})> <([0-9a-f]+)>/g)) map.set(m[1]!, String.fromCharCode(...m[2]!.match(/.{4}/g)!.map(h => parseInt(h, 16))));
  return [...text.matchAll(/BT [\d. ]+ rg ([\d.]+) [\d.]+ Td ([^\n]*?) ET/g)].flatMap(bt => [...bt[2]!.matchAll(/\/A[12] [\d.]+ Tf \[([^\]]*)\] TJ/g)]
    .map(m => ({ x: Number(bt[1]), text: [...m[1]!.matchAll(/<([0-9a-f]{4})>/g)].map(g => map.get(g[1]!) ?? "?").join("") })));
}
const reversed = (text: string) => [...text].reverse().join("");

test("EVALPDF_SCRIPT Arabic prints shaped and right to left, as legacy's PDF did: Arabic-only and mixed text, no note", () => {
  const pdf = candidateEvaluationPdf({ ...EVALUATION, personName: "علياء Alia", answers: [
    { question: "هل يرحب بالعميل؟", rating: 9, answer: "ممتاز" }, { question: "Greets customers", rating: 8, answer: "يصل الساعة 8:30 ويستخدم Excel" }] });
  const text = pages(pdf).flat(), shown = arabicShown(pdf).map(a => a.text);
  assert.ok(text.includes("About: ") && text.includes(" Alia"), "the Latin of the mixed name");
  assert.ok(shown.includes(reversed("علياء")), "and its Arabic, drawn right to left");
  assert.ok(shown.includes(reversed("ممتاز")), "an Arabic-only answer prints whole");
  assert.ok(shown.includes(reversed("هل يرحب بالعميل؟")), "an Arabic question");
  assert.ok(shown.includes(reversed("يصل الساعة")) && text.includes(" 8:30 ") && text.includes("Excel ") && shown.includes(reversed("ويستخدم")), "a mixed answer: Latin and numbers in their order inside the Arabic");
  assert.ok(text.includes(" .1"), "an Arabic question's number reads first, at the right");
  assert.ok(!text.some(t => t.startsWith(OTHER_SCRIPT_NOTE.slice(0, 18))), "no note: nothing was left out");
  // A paragraph that starts in Arabic ends at the right margin; one that starts in Latin starts at the left.
  const answer = arabicShown(pdf).find(a => a.text === reversed("ممتاز"))!;
  assert.ok(Math.abs(answer.x + textWidth("ممتاز", 10.5) - (A4_PORTRAIT.width - 56)) < 0.01, "right-aligned");
  assert.equal(arabicShown(pdf).find(a => a.text === reversed("علياء"))!.x, 56, "the mixed name's line starts at the left margin");
  assert.ok(pdf.toString("latin1").includes("/FontFile2"), "the Arabic font is embedded");
});

test("EVALPDF_SCRIPT text in a script the PDF has no font for is not dropped silently: what it can print prints, with a note", () => {
  const pdf = candidateEvaluationPdf({ ...EVALUATION, answers: [{ question: "Greets customers", rating: 9, answer: "很好 Excellent" }] });
  const text = pages(pdf).flat();
  assert.ok(text.includes("Excellent"), "the Latin part of the answer");
  assert.equal(text.filter(t => t.startsWith(OTHER_SCRIPT_NOTE.slice(0, 18))).length, 1, "the note after the answer, and nowhere else");
  assert.ok(!pages(candidateEvaluationPdf(EVALUATION)).flat().some(t => t.startsWith(OTHER_SCRIPT_NOTE.slice(0, 18))), "no note for Latin text with line breaks");
  const tabbed = pages(candidateEvaluationPdf({ ...EVALUATION, answers: [{ question: "Greets customers", rating: 9, answer: "Warm\tand on time" }] })).flat();
  assert.ok(!tabbed.some(t => t.startsWith(OTHER_SCRIPT_NOTE.slice(0, 18))), "no note for a tab pasted into an answer");
  assert.ok(tabbed.includes("Warm and on time"), "the tab prints as a space");
  assert.ok(!pdfHasArabicFont(candidateEvaluationPdf(EVALUATION)), "no Arabic, no embedded font");
});
