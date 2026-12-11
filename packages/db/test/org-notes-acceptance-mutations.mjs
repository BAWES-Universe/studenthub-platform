import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Synthetic acceptance evidence for O-06 (a company's notes) on the real gateway over PostgreSQL. Each mutation
// rewrites one built module in place, the named journey test must fail by its pinned assertion, and the module is
// restored before the next. This shows the journey would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the company notes acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const rules = new URL("../../organizations/dist/organization-notes.js", import.meta.url);
const store = new URL("../dist/postgres-organization-notes-store.js", import.meta.url);
const liveness = new URL("../dist/organization-liveness.js", import.meta.url);
const http = built("apps/gateway/src/organizations/notes-page.js");
const wiring = built("apps/gateway/src/wiring/organizations.js");
const suite = fileURLToPath(built("packages/db/test/postgres-org-notes-acceptance.test.js"));
const N = "ORG_NOTES_ACCEPT_NORMAL", D = "ORG_NOTES_ACCEPT_DENIED", O = "ORG_NOTES_ACCEPT_OFF";
const mutations = [
  ["list the oldest note first", N, rules, "new Date(b.created_at).getTime() - new Date(a.created_at).getTime()", "new Date(a.created_at).getTime() - new Date(b.created_at).getTime()", "staff: the three notes, newest first, whole"],
  ["break a tie by the older id", N, rules, "Number(b.id) - Number(a.id)", "Number(a.id) - Number(b.id)", "staff: the three notes, newest first, whole"],
  ["list every company's notes", N, store, "WHERE org_id=$1 ORDER BY created_at DESC,id DESC", "WHERE (org_id=$1 OR true) ORDER BY created_at DESC,id DESC", "staff /organization/P/notes: Kids corner opening never shows"],
  ["open another note on a note's page", N, http, "candidate.noteId === noteId", "candidate.noteId !== noteId", "the phone call's page, whole"],
  ["store every note as an internal note", N, wiring, "noteType: organizationNoteTypeOf })", "noteType: () => \"internal_note\" })", "one new phone call by staff"],
  ["let a company's owner read notes", D, rules, "(row.role === \"staff\" || row.role === \"admin\")", "(row.role === \"staff\" || row.role === \"admin\" || row.role === \"org-owner\")", "owner /organization/P/notes"],
  ["let the operator's own notes be read", D, rules, "return !operators.includes(org) && rows.some", "return rows.some", "/organization/root/notes"],
  ["read a deleted company's notes", D, liveness, "return !deletion.rowCount;", "return true;", "staff /organization/D/notes"],
  ["preview a note without reading the company first", D, http, "if (visibility.status !== 200)", "if (false)", "owner /organization/P/notes/confirm: 409"],
  ["accept a cross-site note", D, http, "if (ctx.request.headers.origin !== origin || ctx.request.headers[\"sec-fetch-site\"] === \"cross-site\")", "if (false)", "/organization/P/notes/preview: 200"],
  ["accept any query string", D, http, "if (query.size > 1 || [...query.keys()].some((key) => key !== \"saved\") || saved.length > 1 || (saved.length === 1 && saved[0] !== \"note\"))", "if (false)", "/organization/P/notes?x=1"],
  ["answer signed-out callers as not found", D, http, "if (status === 401 || status === 404)\n        return error(ctx, status);", "if (status === 401 || status === 404)\n        return error(ctx, 404);", "null /organization/P/notes"],
  ["wire the notes without a safe-write key", O, wiring, "...(safeWriteKey ? { organizationNotes:", "...(true ? { organizationNotes:", "staff /organization/P/notes"],
];
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 300_000 });

/**
 * A mutant counts as killed only when the child ran and exited normally with status 1, exactly one test failed, and
 * that failure is the named test's own assertion: its TAP record says `failureType: 'testCodeFailure'` with an
 * assertion error. A setup or hook failure, a timeout, a signal, a spawn error or any other failure is not a kill.
 */
function verdict(result, pattern, expected) {
  if (result.error) return `spawn error: ${result.error.message}`;
  if (result.signal !== null) return `killed by signal ${result.signal}`;
  if (result.status !== 1) return `exit status ${result.status}, not 1`;
  const lines = result.stdout.split("\n");
  const failed = lines.filter((line) => /^not ok \d+ - /.test(line));
  if (failed.length !== 1) return `${failed.length} failed tests, not exactly one`;
  if (!failed[0].startsWith("not ok ") || !new RegExp(`^not ok \\d+ - ${pattern} `).test(failed[0])) return `the failure is not ${pattern}: ${failed[0]}`;
  if (!/^# fail 1$/m.test(result.stdout)) return "the run does not report exactly one failure";
  const start = lines.indexOf(failed[0]);
  const end = lines.indexOf("  ...", start);
  if (end < 0) return "no diagnostic block for the failure";
  const block = lines.slice(start + 1, end).join("\n");
  if (!/^  failureType: 'testCodeFailure'$/m.test(block)) return `failure type is not testCodeFailure:\n${block}`;
  if (!/^  code: 'ERR_ASSERTION'$/m.test(block) || !/^  name: 'AssertionError'$/m.test(block)) return `the failure is not an assertion:\n${block}`;
  if (expected && !block.includes(expected)) return `the failure is not the expected assertion "${expected}":\n${block}`;
  return "killed";
}
async function mutate(file, from, to, work) {
  const original = await readFile(file, "utf8");
  assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${from}`);
  try { await writeFile(file, original.replace(from, () => to)); return await work(); } finally { await writeFile(file, original); }
}

const baseline = run();
assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
assert.match(baseline.stdout, /^# pass 3$/m);
// Harness check: a fixture that fails in setup (the suite's own empty-database check expects a grant it never has, so
// before() fails its own assertion) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suite, "[{ g: 0, n: 0 }],", "[{ g: 1, n: 0 }],", () => run(N));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, N), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, N).split("\n")[0]}\n`);

for (const [name, pattern, file, from, to, expected] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 3$/m, "the restored suite runs all three tests");
process.stdout.write(`${mutations.length}/${mutations.length} company notes acceptance mutations killed\n`);
