import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Mutation check for the C-02 profile self edits acceptance journey (postgres-people-self-edit-acceptance). Each
// mutation rewrites one built module in place, the named journey test must fail by its own assertion, and the module is
// restored before the next. This shows the journey would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the self edit acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const store = new URL("../dist/person-profile-store.js", import.meta.url);
const rules = new URL("../../profile/dist/self-edit.js", import.meta.url);
const http = built("apps/gateway/src/profile-browser-edit-http.js");
const suiteFile = built("packages/db/test/postgres-people-self-edit-acceptance.test.js");
const suite = fileURLToPath(suiteFile);
const mutations = [
  ["save over a value that changed since the form opened", "SELFEDIT_ACCEPT_NORMAL", store, 'if (browserBaselineDigest(baseline) !== token.baselineDigest)\n                throw new BrowserRefusal("state_changed");', 'if (false)\n                throw new BrowserRefusal("state_changed");'],
  ["treat a replayed save as a different change", "SELFEDIT_ACCEPT_NORMAL", store, "return receipt.changeSetDigest === changeSetDigest ? {", "return false ? {"],
  ["take a spent token's different change as already saved", "SELFEDIT_ACCEPT_NORMAL", store, ': { status: "token_payload_mismatch" };', ': { status: "already_committed", receipt };'],
  ["let a second person take a phone number", "SELFEDIT_ACCEPT_NORMAL", store, "SELECT NOT EXISTS (SELECT 1 FROM person_profiles WHERE ${column}=$1 AND principal_id<>$2) AS available", "SELECT true OR NOT EXISTS (SELECT 1 FROM person_profiles WHERE ${column}=$1 AND principal_id<>$2) AS available"],
  ["accept a birth date in the future", "SELFEDIT_ACCEPT_NORMAL", rules, 'if (normalized > today)\n            return { ok: false, reason: "future" };', ""],
  ["skip the field rules on save", "SELFEDIT_ACCEPT_NORMAL", http, "if (!validation.ok)", "if (false)"],
  ["keep the confirmation cookie after it is shown", "SELFEDIT_ACCEPT_NORMAL", http, "const clearCookie = `${NOTICE}=; Max-Age=0; ${attrs}`;", "const clearCookie = `${NOTICE}=; Max-Age=120; ${attrs}`;"],
  ["send the confirmation cookie cross-site", "SELFEDIT_ACCEPT_NORMAL", http, "SameSite=Strict", "SameSite=Lax"],
  ["redirect to the top of the profile", "SELFEDIT_ACCEPT_NORMAL", http, "location: `/profile#field-${token.field}`", "location: `/profile`"],
  ["accept a save from any Origin", "SELFEDIT_ACCEPT_DENIED", http, "if (request.headers.origin !== origin || ", "if ("],
  ["accept a cross-site save", "SELFEDIT_ACCEPT_DENIED", http, ' || request.headers["sec-fetch-site"] === "cross-site") {', ") {"],
  ["accept a token for another field", "SELFEDIT_ACCEPT_DENIED", http, "if (!token || token.field !== field || ", "if (!token || "],
  ["accept another person's token", "SELFEDIT_ACCEPT_DENIED", http, " || token.principalRef !== auth.actorRef)\n                return localizedFail(403", ")\n                return localizedFail(403"],
  ["save on any method", "SELFEDIT_ACCEPT_DENIED", http, 'if (request.method !== "POST" || !match[2]) {', "if (!match[2]) {"],
  ["trust a confirmation cookie without its signature", "SELFEDIT_ACCEPT_DENIED", http, "if (signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected)))\n                    return result;", "if (false)\n                    return result;"],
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
// Each journey must pass on its own, unmutated, exactly as the mutants run it (filtered by name). Otherwise a journey
// that depends on another test's leftovers would fail by itself and every mutant scored against it would count as a
// kill for the wrong reason.
for (const pattern of [...new Set(mutations.map(([, p]) => p))]) {
  const alone = run(pattern);
  assert.deepEqual([alone.error, alone.signal, alone.status], [undefined, null, 0], `${pattern} passes alone, unmutated\n${alone.stdout}${alone.stderr}`);
  assert.match(alone.stdout, /^# pass 1$/m, `${pattern} runs alone as exactly one passing test`);
  assert.match(alone.stdout, /^# fail 0$/m, `${pattern} has no failure alone`);
  assert.match(alone.stdout, new RegExp(`^ok \\d+ - ${pattern} `, "m"), `the passing test is ${pattern}`);
  process.stdout.write(`ALONE ${pattern} passes unmutated\n`);
}
// Harness check: a fixture that fails in setup (a session for a person who does not exist is refused, so before()
// throws) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suiteFile, "await logins.sessions.put({ id: sessions[key], personId: who[key] });", "await logins.sessions.put({ id: sessions[key], personId: `${who[key]}-missing` });",
  () => run("SELFEDIT_ACCEPT_NORMAL"));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, "SELFEDIT_ACCEPT_NORMAL"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, "SELFEDIT_ACCEPT_NORMAL").split("\n")[0]}\n`);

for (const [name, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 2$/m, "the restored suite runs both tests");
process.stdout.write(`${mutations.length}/${mutations.length} self edit acceptance mutations killed\n`);
