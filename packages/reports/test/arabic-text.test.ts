import assert from "node:assert/strict";
import test from "node:test";
import { isRtlLine, shapeArabic, visualLine } from "../src/arabic-text.js";

/** The drawn characters as code points in hex, left to right. */
const drawn = (text: string, direction?: "ltr" | "rtl") => visualLine(text, direction).map(s => s.out.codePointAt(0)!.toString(16));
/** The drawn line as text, left to right (Latin and digits as typed, Arabic by the letters it stands for). */
const seen = (text: string, direction?: "ltr" | "rtl") => visualLine(text, direction).map(s => s.source).join("");

test("ARABIC_SHAPE each letter takes its joined form; alef and other right-joining letters break the join after them", () => {
  assert.deepEqual(shapeArabic("ب").map(s => s.out.codePointAt(0)), [0xfe8f], "alone: isolated");
  assert.deepEqual(shapeArabic("ببب").map(s => s.out.codePointAt(0)), [0xfe91, 0xfe92, 0xfe90], "initial, medial, final");
  assert.deepEqual(shapeArabic("ابن").map(s => s.out.codePointAt(0)), [0xfe8d, 0xfe91, 0xfee6], "alef does not join the ba after it");
  assert.deepEqual(shapeArabic("ء").map(s => s.out.codePointAt(0)), [0xfe80], "hamza never joins");
  assert.deepEqual(shapeArabic("پگ").map(s => s.out.codePointAt(0)), [0xfb58, 0xfb93], "Persian letters from Presentation Forms-A");
});

test("ARABIC_SHAPE lam and alef make one ligature; marks never break a join and stay with their letter", () => {
  assert.deepEqual(shapeArabic("لا").map(s => [s.out.codePointAt(0), s.source]), [[0xfefb, "لا"]], "isolated lam-alef stands for both letters");
  assert.deepEqual(shapeArabic("سلام").map(s => s.out.codePointAt(0)), [0xfeb3, 0xfefc, 0xfee1], "seen initial, lam-alef final, meem isolated");
  assert.deepEqual(shapeArabic("سَلام").map(s => s.out.codePointAt(0)), [0xfeb3, 0x064e, 0xfefc, 0xfee1], "the fatha keeps the seen joined");
  assert.deepEqual(shapeArabic("بـب").map(s => s.out.codePointAt(0)), [0xfe91, 0x0640, 0xfe90], "tatweel joins both sides");
  assert.deepEqual(shapeArabic("لَا").map(s => [s.out.codePointAt(0), s.source]), [[0xfefb, "لَا"], [0x064e, ""]], "a mark typed between lam and alef stays in its place in the text");
  assert.deepEqual(shapeArabic("لاَ").map(s => [s.out.codePointAt(0), s.source]), [[0xfefb, "لا"], [0x064e, "َ"]], "a mark typed after the alef stays after it");
});

test("ARABIC_ORDER a line runs in its first strong letter's direction; Latin and numbers keep their order inside Arabic", () => {
  assert.equal(isRtlLine("1. هل"), true, "digits are not strong: the Arabic sets the direction");
  assert.equal(isRtlLine("Ali علي"), false);
  assert.equal(isRtlLine("، Ali علي"), false, "an Arabic comma is punctuation, not a strong letter");
  assert.equal(seen("Ali، Sara"), "Ali، Sara", "an Arabic comma between Latin words stays between them");
  assert.equal(seen("سلام"), "ملاس", "Arabic alone: reversed");
  assert.equal(seen("Ali علي"), "Ali يلع", "Latin first, then the Arabic reversed");
  assert.equal(seen("علي Ali"), "Ali يلع", "Arabic first: the Latin word is at the left end, in its order");
  assert.equal(seen("الساعة 8:30 مساء"), "ءاسم 8:30 ةعاسلا", "a time keeps its order and its colon");
  assert.equal(seen("١٢٫٥"), "١٢٫٥", "an Arabic decimal separator keeps an Arabic-Indic number whole: twelve and a half, not 5.12");
  assert.equal(seen("١٬٢٣٤"), "١٬٢٣٤", "an Arabic thousands separator keeps the number whole: one thousand two hundred and thirty-four");
  assert.equal(seen("الدرجة ١٢٫٥ من ٢٠"), "٢٠ نم ١٢٫٥ ةجردلا", "an Arabic decimal number inside Arabic text reads left to right in its place");
  assert.equal(seen("المبلغ ١٬٢٣٤ دينار"), "رانيد ١٬٢٣٤ غلبملا", "an Arabic grouped number inside Arabic text reads left to right in its place");
  assert.equal(seen("المعدل 12.5"), "12.5 لدعملا", "a European decimal number inside Arabic text stays whole");
  assert.equal(seen("عمره 25 سنة"), "ةنس 25 هرمع", "a number inside Arabic keeps its order");
  assert.equal(seen("خصم 50%"), "%50 مصخ", "after Arabic a number is an Arabic number: the sign is read after it, at its left (as UAX #9 does)");
  assert.equal(seen("Discount 50% off"), "Discount 50% off");
  assert.equal(seen("50% جيد"), "ديج 50%", "a number at the start of an Arabic line is not after an Arabic letter: it stays European, with its sign");
  assert.equal(seen("a (ب) ت"), "a (ب) ت", "a bracket pair takes the line's direction from the Latin before it, so both brackets stay around the word");
  assert.equal(seen("يستخدم Excel و Word كل يوم"), "موي لك Word و Excel مدختسي", "Latin words separated by Arabic read right to left between them");
  assert.deepEqual(visualLine("(تقريبا)").map(s => s.out).filter(ch => /[()]/.test(ch)), ["(", ")"], "brackets are mirrored in a right-to-left run, so they still open towards the word");
  assert.equal(seen("Mostly, يعرف 2024"), "Mostly, 2024 فرعي", "a number after Arabic belongs to it in a left-to-right line");
  assert.equal(seen("Plain text 2024 (ok)"), "Plain text 2024 (ok)", "no Arabic: unchanged");
});

test("ARABIC_ORDER a wrapped paragraph's later lines keep the paragraph's direction; marks follow their letter when reversed", () => {
  assert.equal(seen("Excel جيد", "rtl"), "ديج Excel", "a right-to-left paragraph's line that starts in Latin");
  assert.equal(seen("Excel جيد", "ltr"), "Excel ديج");
  assert.deepEqual(drawn("سَلام"), ["fee1", "fefc", "feb3", "64e"], "the fatha after its seen in drawing order");
});
