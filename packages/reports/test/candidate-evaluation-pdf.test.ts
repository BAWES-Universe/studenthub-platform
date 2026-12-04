import assert from "node:assert/strict";
import test from "node:test";
import { A4_PORTRAIT, candidateEvaluationPdf, OTHER_SCRIPT_NOTE, textWidth, wrapText, type EvaluationDetail } from "../src/index.js";

/** The text operators of each page, decoded, in order. */
const pages = (pdf: Buffer) => pdf.toString("latin1").split(/\/Type \/Page\b/).slice(1).map(p => [...p.matchAll(/\(((?:\\.|[^\\)])*)\) Tj/g)].map(m => m[1]!.replace(/\\(.)/g, "$1")));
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

test("EVALPDF_SCRIPT text in a script the PDF fonts lack is not dropped silently: the Latin part prints with a note", () => {
  const pdf = candidateEvaluationPdf({ ...EVALUATION, personName: "علياء Alia", answers: [{ question: "Greets customers", rating: 9, answer: "ممتاز Excellent" }] });
  const text = pages(pdf).flat();
  assert.ok(text.includes("About: Alia"), "the Latin part of the name");
  assert.ok(text.includes("Excellent"), "the Latin part of the answer");
  assert.equal(text.filter(t => t.startsWith(OTHER_SCRIPT_NOTE.slice(0, 18))).length, 2, "the note after the name and after the answer, and nowhere else");
  assert.ok(!pages(candidateEvaluationPdf(EVALUATION)).flat().some(t => t.startsWith(OTHER_SCRIPT_NOTE.slice(0, 18))), "no note for Latin text with line breaks");
  const tabbed = pages(candidateEvaluationPdf({ ...EVALUATION, answers: [{ question: "Greets customers", rating: 9, answer: "Warm\tand on time" }] })).flat();
  assert.ok(!tabbed.some(t => t.startsWith(OTHER_SCRIPT_NOTE.slice(0, 18))), "no note for a tab pasted into an answer");
  assert.ok(tabbed.includes("Warm and on time"), "the tab prints as a space");
});
