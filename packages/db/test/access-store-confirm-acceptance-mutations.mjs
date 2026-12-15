import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// G-02 store manager access confirmed from the Access page (postgres-access-store-confirm-acceptance), on the real
// gateway over PostgreSQL. Each mutation rewrites one built module in place, the named acceptance test must fail by its
// own assertion with the pinned message (the assertion this mutant targets, not any other), and the module is restored
// before the next. The suite makes and drops a database of its own on every run.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the G-02 store confirm acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const page = built("apps/gateway/src/access/admin-access.js");
const decisions = built("packages/access/src/store-grant.js");
// What @studenthub/db resolves to.
const store = new URL("../dist/access/postgres-access-grants-store.js", import.meta.url);
const suiteUrl = built("packages/db/test/postgres-access-store-confirm-acceptance.test.js");
const suite = fileURLToPath(suiteUrl);
const USED = 'const used = await client.query("SELECT 1 FROM access_grant_events WHERE token_id = $1", [input.tokenId]);\n            if (used.rowCount) {\n                await client.query("ROLLBACK");\n                return { kind: "refused", reason: "token_already_used" };\n            }\n            const snapshot = await this.#storeSnapshot(client, callerId, request, true);';
// [name, expected assertion message, journey, file, [[from, to], ...]]
const mutations = [
  ["a used review is not looked up", "with its reason", "STORE_CONFIRM_ACCEPT_GRANT", store,
    [[USED, "const snapshot = await this.#storeSnapshot(client, callerId, request, true);"]]],
  ["the access is recorded as given by the person", "confirm: one store access row, granted by the admin", "STORE_CONFIRM_ACCEPT_GRANT", store,
    [["[randomUUID(), store.orgId, store.storeId, request.targetPrincipalId, callerId, at]", "[randomUUID(), store.orgId, store.storeId, request.targetPrincipalId, request.targetPrincipalId, at]"]]],
  ["the event names another review", "confirm: one event naming the admin, the reason, the store and the confirmed review", "STORE_CONFIRM_ACCEPT_GRANT", store,
    [["request.reason, store.storeId, input.tokenId]);", "request.reason, store.storeId, [...input.tokenId].reverse().join(\"\")]);"]]],
  ["the person page says something else was given", "the page says it was given", "STORE_CONFIRM_ACCEPT_GRANT", page,
    [['model.done === "store-granted" ? "Store manager access was given."', 'model.done === "store-granted" ? "Access was given."']]],
  ["the person page lists the store's name as its company", "the page lists the store and its company", "STORE_CONFIRM_ACCEPT_GRANT", page,
    [["<tr><th scope=\"row\">${e(store.name)}</th><td>${e(store.orgName)}</td>", "<tr><th scope=\"row\">${e(store.name)}</th><td>${e(store.name)}</td>"]]],
  // A revoke that deletes the row is refused by the table's own trigger (0403), so it is not a mutant here.
  ["a revoke names the person as the one who took it away", "revoke: the row stays, revoked by staff", "STORE_CONFIRM_ACCEPT_REVOKE", store,
    [["UPDATE store_manager_access SET revoked_at = $4, revoked_by = $5", "UPDATE store_manager_access SET revoked_at = $4, revoked_by = $2 || left($5, 0)"]]],
  ["a revoke is recorded as a grant", "revoke: one more event, by staff, with its own review", "STORE_CONFIRM_ACCEPT_REVOKE", store,
    [['[request.targetPrincipalId, store.orgId, verdict.after ? "grant" : "revoke",', '[request.targetPrincipalId, store.orgId, "grant",']]],
  ["a revoke reads as given", "revoke: back to the person's page, store access taken away", "STORE_CONFIRM_ACCEPT_REVOKE", page,
    [['outcome.after ? "store-granted" : "store-revoked"', '"store-granted"']]],
  ["the held state is not checked again", "the older review is refused", "STORE_CONFIRM_ACCEPT_STALE", store,
    [["if (snapshot.held !== input.expectedHeld) {\n                await client.query(\"ROLLBACK\");\n                return { kind: \"refused\", reason: \"state_changed\" };\n            }\n            const verdict = input.decide(snapshot);\n            if (verdict.kind !== \"apply\") {\n                await client.query(\"ROLLBACK\");\n                return verdict;\n            }\n            const store = snapshot.store;",
      "if (false) {\n                await client.query(\"ROLLBACK\");\n                return { kind: \"refused\", reason: \"state_changed\" };\n            }\n            const verdict = input.decide(snapshot);\n            if (verdict.kind !== \"apply\") {\n                await client.query(\"ROLLBACK\");\n                return verdict;\n            }\n            const store = snapshot.store;"]]],
  ["a review is taken from another caller", "other staff can't use the admin's review", "STORE_CONFIRM_ACCEPT_DENIED", decisions,
    [["if (token.callerRef !== accessCallerRef(input.callerId))", "if (false)"]]],
  ["a review is taken for another change", "the review with another store", "STORE_CONFIRM_ACCEPT_DENIED", decisions,
    [["if (token.changeDigest !== storeGrantDigest(input.request))", "if (false)"]]],
  ["a cross-site confirm is taken", "a cross-site confirm", "STORE_CONFIRM_ACCEPT_DENIED", page,
    [['if (!origin || req.headers.origin !== origin || req.headers["sec-fetch-site"] === "cross-site") {\n        req.resume();\n        write(403, "Access", renderStoreGrantRefusal("invalid_request", "/admin/access"));', 'if (!origin) {\n        req.resume();\n        write(403, "Access", renderStoreGrantRefusal("invalid_request", "/admin/access"));']]],
];
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 300_000 });

/**
 * The #934 classifier, with the expected message pinned. A mutant counts as killed only when the child ran and exited
 * normally with status 1, exactly one test failed, that failure is the named test's own assertion (its TAP record says
 * `failureType: 'testCodeFailure'`, `code: 'ERR_ASSERTION'`, `name: 'AssertionError'`), and its error line is the
 * assertion this mutant targets. A setup or hook failure, a timeout, a signal, a spawn error, another test's failure or
 * another assertion is not a kill.
 */
function verdict(result, pattern, expected) {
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
  // The error value is one quoted line, or a YAML block scalar (`error: |-`) whose lines are indented further.
  const at = lines.findIndex((line, index) => index > start && index < end && line.startsWith("  error: "));
  if (at < 0) return "no error line for the failure";
  const head = lines[at].slice("  error: ".length);
  let error = head;
  if (/^[|>]-?$/.test(head)) {
    const body = [];
    for (let index = at + 1; index < end && lines[index].startsWith("    "); index++) body.push(lines[index].trim());
    error = body.join(" ");
  }
  if (!error.includes(expected)) return `the failing assertion is not "${expected}": ${error}`;
  return "killed";
}
async function mutate(file, edits, work) {
  const original = await readFile(file, "utf8");
  let changed = original;
  for (const [from, to] of edits) {
    assert.equal(changed.split(from).length - 1, 1, `mutation binds exactly once: ${from}`);
    changed = changed.replace(from, () => to);
  }
  try { await writeFile(file, changed); return await work(); } finally { await writeFile(file, original); }
}

const baseline = run();
assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
assert.match(baseline.stdout, /^# pass 4$/m);
// Each journey must pass on its own, unmutated, exactly as the mutants run it (filtered by name). Otherwise a journey
// that depends on another test's leftovers would fail by itself and every mutant scored against it would count as a
// kill for the wrong reason.
for (const pattern of [...new Set(mutations.map(([, , p]) => p))]) {
  const alone = run(pattern);
  assert.deepEqual([alone.error, alone.signal, alone.status], [undefined, null, 0], `${pattern} passes alone, unmutated\n${alone.stdout}${alone.stderr}`);
  assert.match(alone.stdout, /^# pass 1$/m, `${pattern} runs alone as exactly one passing test`);
  assert.match(alone.stdout, /^# fail 0$/m, `${pattern} has no failure alone`);
  assert.match(alone.stdout, new RegExp(`^ok \\d+ - ${pattern} `, "m"), `the passing test is ${pattern}`);
  process.stdout.write(`ALONE ${pattern} passes unmutated\n`);
}
// Harness check: a setup that fails (before() throws) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suiteUrl, [['await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));', 'throw new Error("control: setup fails");']],
  () => run("STORE_CONFIRM_ACCEPT_GRANT"));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, "STORE_CONFIRM_ACCEPT_GRANT", "the review page"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, "STORE_CONFIRM_ACCEPT_GRANT", "the review page").split("\n")[0]}\n`);

for (const [name, expected, pattern, file, edits] of mutations) {
  const result = await mutate(file, edits, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 4$/m, "the restored suite runs all four tests");
process.stdout.write(`${mutations.length}/${mutations.length} G-02 store confirm acceptance mutations killed\n`);
