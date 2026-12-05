import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Arabic in PDFs: each mutant of shaping, ordering, the font embedding and the evaluation PDF dies on its own named assertion.
const dist = new URL("../../../dist/packages/reports/", import.meta.url), hook = new URL("../../../apps/gateway/test/helpers/swap-module.mjs", import.meta.url).href;
const text = new URL("src/arabic-text.js", dist), pdf = new URL("src/pdf.js", dist), evaluation = new URL("src/candidate-evaluation-pdf.js", dist);
const suite = (name) => fileURLToPath(new URL(`test/${name}.test.js`, dist));
const cases = [
  [text, "arabic-text", "keep lam and alef apart", "ARABIC_SHAPE", "isolated lam-alef stands for both letters", "if (cp === LAM && after >= 0", "if (false && after >= 0"],
  [text, "arabic-text", "let a mark break the join", "ARABIC_SHAPE", "the fatha keeps the seen joined", "while (j >= 0 && j < cps.length && isMark(", "while (false && isMark("],
  [text, "arabic-text", "draw Arabic in reading order", "ARABIC_ORDER", "Arabic alone: reversed", "for (let level = max; level >= 1; level--)", "for (let level = max; level >= 99; level--)"],
  [text, "arabic-text", "leave brackets unmirrored", "ARABIC_ORDER", "brackets are mirrored", "levels[i] % 2 && MIRROR[s.out]", "false && MIRROR[s.out]"],
  [text, "arabic-text", "split a time at its colon", "ARABIC_ORDER", "a time keeps its order and its colon", 'if (resolved[i] === "N" && a === b &&', "if (false &&"],
  [text, "arabic-text", "split an Arabic number at its decimal separator", "ARABIC_ORDER", "an Arabic decimal separator keeps an Arabic-Indic number whole", 'if (ARABIC_NUMBER_SEPARATOR.has(cp))\n        return "AN";', 'if (false)\n        return "AN";'],
  [text, "arabic-text", "let each wrapped line pick its own direction", "ARABIC_ORDER", "a right-to-left paragraph's line that starts in Latin", '(direction ?? (isRtlLine(text) ? "rtl" : "ltr"))', '(isRtlLine(text) ? "rtl" : "ltr")'],
  [pdf, "pdf", "leave marks where the pen is", "REPORTS_PDF_ARABIC", "the fatha is moved back over its letter and the pen returns", "parts.push(num(back), hex(g), num(-back));", "parts.push(hex(g));"],
  [pdf, "pdf", "embed the Arabic font in every document", "REPORTS_PDF", "no Arabic, no embedded font", "if (!code.size)\n            continue;", "if (false)\n            continue;"],
  [text, "arabic-text", "treat the start of a right-to-left line as an Arabic letter", "ARABIC_ORDER", "a number at the start of an Arabic line is not after an Arabic letter", "let strong;\n", 'let strong = base ? "R" : "L";\n'],
  [text, "arabic-text", "leave bracket pairs to the neutral rule", "ARABIC_ORDER", "a bracket pair takes the line's direction", "if (d)\n            resolved[o] = resolved[c] = d;", "if (false)\n            resolved[o] = resolved[c] = d;"],
  [text, "arabic-text", "drop the place of a mark inside lam-alef", "ARABIC_SHAPE", "a mark typed between lam and alef stays in its place", "source: String.fromCodePoint(...cps.slice(i, after + 1))", "source: String.fromCodePoint(cp, cps[after])"],
  [pdf, "pdf", "give a shared glyph one code", "REPORTS_PDF_ARABIC", "an Arabic-Indic and an Eastern Arabic-Indic digit share a glyph", "const cid = glyphOf.has(id) ? next++ : id;", "const cid = id;"],
  [pdf, "pdf", "draw a Latin-only line left to right in a right-to-left paragraph", "REPORTS_PDF_ARABIC", "a Latin-only line in a right-to-left paragraph", 'if (!hasArabic(text) && direction !== "rtl")', "if (!hasArabic(text))"],
  [pdf, "candidate-evaluation-pdf", "break Arabic runs at spaces", "EVALPDF_SCRIPT", "an Arabic question", "between = cp === 0x20 && inArabic(i - 1) && inArabic(i + 1)", "between = false"],
  [evaluation, "candidate-evaluation-pdf", "align Arabic paragraphs left", "EVALPDF_SCRIPT", "right-aligned", 'this.#page.text(A4_PORTRAIT.width - MARGIN, this.y, line, size, fill, font, "right", "rtl")', 'this.#page.text(x, this.y, line, size, fill, font, "left", "rtl")'],
  [evaluation, "candidate-evaluation-pdf", "note Arabic as unprintable", "EVALPDF_SCRIPT", "no note: nothing was left out", "if (writable(text.replace(", "if (false && writable(text.replace("],
];
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function run(file, prefix, swaps) { const register = `import{register}from"node:module";register(${JSON.stringify(hook)},{data:${JSON.stringify(swaps)}});`; const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(register)}`, "--test", "--test-reporter=tap", `--test-name-pattern=^${escape(prefix)} `, file], { encoding: "utf8", timeout: 60000 }); assert.equal(result.error, undefined, `${prefix} runner must execute`); return { ...result, output: result.stdout + result.stderr }; }
for (const [file, test, name, prefix, message, from, to] of cases) { const original = await readFile(file, "utf8"); assert.equal(original.split(from).length - 1, 1, `${name}: needle binds exactly once in ${fileURLToPath(file)}`); const target = new URL(file.href.replace(/\.js$/, `-mutant-${process.pid}.js`)); try { const control = run(suite(test), prefix, {}); assert.equal(control.status, 0, `${name}: unmutated control passes\n${control.output}`); assert.match(control.output, new RegExp(`\\nok \\d+ - ${escape(prefix)} `), `${name}: control ran named test`); await writeFile(target, original.replace(from, to)); const mutant = run(suite(test), prefix, { [file.href]: target.href }); assert.notEqual(mutant.status, 0, `${name}: mutant survived\n${mutant.output}`); assert.match(mutant.output, new RegExp(`\\nnot ok \\d+ - ${escape(prefix)} `), `${name}: named test fails`); assert.match(mutant.output, /name: 'AssertionError'/); assert.match(mutant.output, new RegExp(`error: (?:'|\\|-\\n\\s+)${escape(message)}`), `${name}: dies on own assertion\n${mutant.output}`); assert.doesNotMatch(mutant.output, /SyntaxError|ERR_MODULE_NOT_FOUND/); } finally { await unlink(target).catch((error) => { if (error.code !== "ENOENT") throw error; }); assert.equal(await readFile(file, "utf8"), original, `${name}: dist is byte-identical`); } console.log(`KILLED ${name}`); }
console.log(`${cases.length}/${cases.length} Arabic PDF mutants killed`);
