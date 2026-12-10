import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Mutation check for the C-03 profile background acceptance journey (postgres-people-background-acceptance). Each
// mutation rewrites one built module in place, the named journey test must fail by its own assertion, and the module is
// restored before the next. This shows the journey would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the background acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const store = new URL("../dist/postgres-profile-records-store.js", import.meta.url);
const service = new URL("../../profile-records/dist/records.js", import.meta.url);
const http = built("apps/gateway/src/profile-records-http.js");
const suiteFile = built("packages/db/test/postgres-people-background-acceptance.test.js");
const suite = fileURLToPath(suiteFile);
const mutations = [
  ["drop the escape on a listed record", "BACKGROUND_ACCEPT_NORMAL", http, "`<strong>${escapeHtml(title)}</strong>${detail ?", "`<strong>${title}</strong>${detail ?"],
  ["allow fifty-one entries", "BACKGROUND_ACCEPT_NORMAL", service, "const MAX_ACTIVE_PER_KIND = 50;", "const MAX_ACTIVE_PER_KIND = 51;"],
  ["accept a skill the person already has", "BACKGROUND_ACCEPT_NORMAL", service, "assertUniqueSkills([...active.map((row) => row.fields.name), fields.name]);", "void 0;"],
  ["accept an end year before the start", "BACKGROUND_ACCEPT_NORMAL", service, "fields.endYear !== undefined && fields.endYear < fields.startYear", "false"],
  ["accept a link that is not a web address", "BACKGROUND_ACCEPT_NORMAL", service, '(url.protocol !== "https:" && url.protocol !== "http:") || ', ""],
  ["lose the draft of a refused entry", "BACKGROUND_ACCEPT_NORMAL", http, "if (recoverable(error, kind))", "if (false)"],
  ["stop auditing new entries", "BACKGROUND_ACCEPT_NORMAL", service, 'await tx.audit({ operation: "profile_record.create", ownerId, kind, activeBefore: active.length, activeAfter: active.length + 1 });', ""],
  ["list removed entries as active", "BACKGROUND_ACCEPT_NORMAL", service, '.filter((row) => row.ownerId === ownerId && row.kind === kind && row.status === "active")', ".filter((row) => row.ownerId === ownerId && row.kind === kind)"],
  ["change another person's record", "BACKGROUND_ACCEPT_DENIED", store, "WHERE id = $1 AND owner_principal_id = $2 AND kind = $3 FOR UPDATE", "WHERE id = $1 AND ($2::text IS NOT NULL) AND kind = $3 FOR UPDATE"],
  ["accept a write from any Origin", "BACKGROUND_ACCEPT_DENIED", http, "return request.headers.origin === origin && ", "return "],
  ["accept a cross-site write", "BACKGROUND_ACCEPT_DENIED", http, ' && request.headers["sec-fetch-site"] !== "cross-site";', ";"],
  ["take the last of a repeated form field", "BACKGROUND_ACCEPT_DENIED", http, "if (!allowed.includes(key) || seen.has(key))", "if (!allowed.includes(key))"],
];
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 300_000 });

/**
 * A mutant counts as killed only when the child ran and exited normally with status 1, exactly one test failed, and
 * that failure is the named test's own assertion: its TAP record says `failureType: 'testCodeFailure'` with an
 * assertion error. A setup or hook failure, a timeout, a signal, a spawn error or any other failure is not a kill.
 */
function verdict(result, pattern) {
  if (result.error) return `spawn error: ${result.error.message}`;
  if (result.signal !== null) return `killed by signal ${result.signal}`;
  if (result.status !== 1) return `exit status ${result.status}, not 1`;
  const lines = result.stdout.split("\n");
  const failed = lines.filter((line) => /^not ok \d+ - /.test(line));
  if (failed.length !== 1) return `${failed.length} failed tests, not exactly one`;
  if (!new RegExp(`^not ok \\d+ - ${pattern} `).test(failed[0])) return `the failure is not ${pattern}: ${failed[0]}`;
  if (!/^# fail 1$/m.test(result.stdout)) return "the run does not report exactly one failure";
  const start = lines.indexOf(failed[0]);
  const end = lines.indexOf("  ...", start);
  if (end < 0) return "no diagnostic block for the failure";
  const block = lines.slice(start + 1, end).join("\n");
  if (!/^  failureType: 'testCodeFailure'$/m.test(block)) return `failure type is not testCodeFailure:\n${block}`;
  if (!/^  code: 'ERR_ASSERTION'$/m.test(block) || !/^  name: 'AssertionError'$/m.test(block)) return `the failure is not an assertion:\n${block}`;
  return "killed";
}
async function mutate(file, from, to, work) {
  const original = await readFile(file, "utf8");
  assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${from}`);
  try { await writeFile(file, original.replace(from, () => to)); return await work(); } finally { await writeFile(file, original); }
}

const baseline = run();
assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
assert.match(baseline.stdout, /^# pass 2$/m);
// Harness check: a fixture that fails in setup (a session for a person who does not exist is refused, so before()
// throws) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suiteFile, "await logins.sessions.put({ id: sessions[key], personId: who[key] });", "await logins.sessions.put({ id: sessions[key], personId: `${who[key]}-missing` });",
  () => run("BACKGROUND_ACCEPT_NORMAL"));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, "BACKGROUND_ACCEPT_NORMAL"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, "BACKGROUND_ACCEPT_NORMAL").split("\n")[0]}\n`);

for (const [name, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 2$/m, "the restored suite runs both tests");
process.stdout.write(`${mutations.length}/${mutations.length} background acceptance mutations killed\n`);
