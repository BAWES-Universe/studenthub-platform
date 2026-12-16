import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// A-06 company admin status synthetic acceptance (postgres-company-admin-status-acceptance, #932), on the real gateway
// over PostgreSQL. Each mutation rewrites one built module in place, the named acceptance test must fail by its own
// assertion with the pinned message (the assertion this mutant targets, not any other), and the module is restored
// before the next. The suite's assertions carry no messages of their own, so the pin is a distinctive part of the
// assertion's own error text and the suite line it was raised on.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the A-06 company admin status acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const page = built("apps/gateway/src/organizations/admin-page.js");
// What @studenthub/organizations and @studenthub/db resolve to.
const decisions = new URL("../../organizations/dist/status-writes.js", import.meta.url);
const store = new URL("../dist/postgres-organization-status-store.js", import.meta.url);
const notifications = new URL("../dist/postgres-notifications-store.js", import.meta.url);
const suiteUrl = built("packages/db/test/postgres-company-admin-status-acceptance.test.js");
const suite = fileURLToPath(suiteUrl);
const SUITE_FILE = "postgres-company-admin-status-acceptance.test.js";
// [name, expected: { error, at }, journey, file, [[from, to], ...]]. `error` is part of the assertion's own error text;
// `at` is the text of the suite line it must be raised on: the first built line, after the journey's own test(, that
// holds it. Two mutants that were tried survive and are left out, because another layer refuses the same request (see
// the evidence note): a stale confirm taken by the store's state check (the safe write's own digest check still
// refuses it), and staff previewing an admin-only field (the commercial terms service still refuses it).
const mutations = [
  ["a status change records no event", { error: "0 !== 1", at: "assert.equal(stored.events.length, 1);" }, "COADMIN_ACCEPT_CONFIRM_ONCE", decisions,
    [["    if (from === to)\n        return null;\n    return { from, to };", "    return null;"]]],
  ["the event records the new status as the old one", { error: "503 !== 303", at: "assert.equal(done.status, 303);" }, "COADMIN_ACCEPT_CONFIRM_ONCE", decisions,
    [["    return { from, to };", "    return { from: to, to };"]]],
  ["the change is told to the company's staff, not its owner", { error: "+     recipient_principal_id: 'coadmin-confirm-staff-", at: "assert.deepEqual(stored.notifications," }, "COADMIN_ACCEPT_CONFIRM_ONCE", notifications,
    [["WHERE org_id=$1 AND role='org-owner'", "WHERE org_id=$1 AND role='staff'"]]],
  ["the audit row is keyed by the token, not the receipt", { error: "Expected values to be strictly equal", at: "assert.equal(stored.audit[0].request_ref, stored.events[0].receipt_ref);" }, "COADMIN_ACCEPT_CONFIRM_ONCE", store,
    [["[input.receipt.receiptRef, input.principalRef, ORGANIZATION_STATUS_OPERATION,", "[tokenRef(input.tokenId), input.principalRef, ORGANIZATION_STATUS_OPERATION,"]]],
  ["the audit row names the company, not the staff member, as actor", { error: "Expected values to be strictly equal", at: "assert.equal(stored.audit[0].actor_principal_ref, organizationStatusPrincipalRef(f.staff));" }, "COADMIN_ACCEPT_STAFF_LIMIT", store,
    [["VALUES($1,$2,$3,$2,$4::text[],$5::jsonb,$6::jsonb)`, [input.receipt.receiptRef, input.principalRef,", "VALUES($1,$2,$3,$2,$4::text[],$5::jsonb,$6::jsonb)`, [input.receipt.receiptRef, input.personRef,"]]],
  ["a confirm returns to the workspace", { error: "+ '/workspace' - '/workspace/companies/", at: "assert.equal(done.headers.get(\"location\"), f.path);" }, "COADMIN_ACCEPT_CONFIRM_ONCE", page,
    [['const location = field === "deletion" ? "/workspace" : adminPath(orgId);', 'const location = "/workspace";']]],
  ["a status is shown by its code", { error: "did not match the regular expression /<dt>New value<\\/dt><dd class=\"new-value\">Active<\\/dd>/", at: "<dd class=\"new-value\">Active" }, "COADMIN_ACCEPT_PREVIEW_STORES_NOTHING", page,
    [['const STATUS_NAMES = { active: "Active",', 'const STATUS_NAMES = { active: "active",']]],
  ["the history shows a change backwards", { error: "0 !== 1", at: "Not set → Active/g" }, "COADMIN_ACCEPT_CONFIRM_ONCE", page,
    [["${escapeHtml(status(event.from_status))} → ${escapeHtml(status(event.to_status))}", "${escapeHtml(status(event.to_status))} → ${escapeHtml(status(event.from_status))}"]]],
  ["staff are offered admin-only fields", { error: "expected to not match the regular expression /data-field=\"hourly_rate\"/", at: "assert.doesNotMatch(page, new RegExp(`data-field=" }, "COADMIN_ACCEPT_STAFF_LIMIT", page,
    [['return operator.role === "admin" || !FIELDS[field].adminOnly;', "return true;"]]],
  ["staff are not offered approved to hire", { error: "did not match the regular expression /data-field=\"approved_to_hire\"/", at: "assert.match(page, new RegExp(`data-field=" }, "COADMIN_ACCEPT_STAFF_LIMIT", page,
    [["label: ORGANIZATION_FIELD_CONTRACT.approvedToHire.label, adminOnly: false }", "label: ORGANIZATION_FIELD_CONTRACT.approvedToHire.label, adminOnly: true }"]]],
  ["staff confirm an admin-only field", { error: "409 !== 404", at: "assertUnknown(refusedConfirm.status," }, "COADMIN_ACCEPT_STAFF_LIMIT", page,
    [["    if (!mayChange(operator, values.field))\n        return refuse(ctx, 404);", ""]]],
  ["the company's owner opens the admin page", { error: "200 !== 404", at: "assertUnknown(response.status, await response.text());" }, "COADMIN_ACCEPT_DENIED_SCOPE", page,
    [['const ROLES = ["admin", "staff"];', 'const ROLES = ["admin", "staff", "org-owner"];']]],
  ["a signed-out request reads as not found", { error: "404 !== 401", at: "assert.equal(response.status, 401);" }, "COADMIN_ACCEPT_DENIED_SCOPE", page,
    [["        if (result.status === 401)\n            return { status: 401 };", "        if (result.status === 401)\n            return { status: 404 };"]]],
  ["another origin is taken", { error: "200 !== 403", at: "assert.equal(response.status, 403);" }, "COADMIN_ACCEPT_ORIGIN", page,
    [["if (ctx.request.headers.origin !== origin || ", "if ("]]],
  ["a cross-site fetch is taken", { error: "200 !== 403", at: "assert.equal(response.status, 403);" }, "COADMIN_ACCEPT_ORIGIN", page,
    [[' || ctx.request.headers["sec-fetch-site"] === "cross-site") {', ") {"]]],
];
const { isolatedImportDatabase } = await import(built("packages/db/test/helpers/isolated-import-database.js").href);
/**
 * Every run gets a new, migrated database of its own, dropped afterwards. The suite signs every write in as the
 * database's root admin, and the gateway allows one person 120 writes per 10 minutes, so runs that shared one database
 * would trip that limit part way through the harness and fail for the wrong reason (429).
 */
async function run(pattern) {
  // The helper hands over its drop the moment the database exists, before it migrates; it is kept and called from the
  // outer finally, so a migration or setup failure leaves no database behind either.
  let drop;
  try {
    const log = console.log;
    console.log = () => {}; // the migration runner names every file it applies
    let db;
    try { db = await isolatedImportDatabase(process.env.DATABASE_URL, "run", (d) => { drop = d; }, "coadmin_mutation_"); } finally { console.log = log; }
    return spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
      ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 300_000, env: { ...process.env, DATABASE_URL: db.url } });
  } finally { if (drop) await drop(); }
}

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
  if (!error.includes(expected.error)) return `the failing assertion is not "${expected.error}": ${error}`;
  // The assertion's own line: the stack (not the test's location) must pass through it.
  const stack = block.slice(block.indexOf("\n  stack: "));
  const frames = [...stack.matchAll(new RegExp(`${SUITE_FILE}:(\\d+):\\d+`, "g"))].map((m) => Number(m[1]));
  const line = lineOf(pattern, expected.at);
  if (!frames.includes(line)) return `the failing assertion is not at suite line ${line} (${expected.at}): frames ${frames.join(", ") || "none"}`;
  return "killed";
}
const builtSuite = (await readFile(suiteUrl, "utf8")).split("\n");
/** The 1-based built suite line that holds `text`: the first after the journey's own test( line. */
function lineOf(pattern, text) {
  const start = builtSuite.findIndex((l) => l.startsWith(`test("${pattern} `));
  assert.ok(start >= 0, `the built suite has ${pattern}`);
  const at = builtSuite.findIndex((l, i) => i > start && l.includes(text));
  assert.ok(at > start, `${pattern} has a line with ${text}`);
  return at + 1;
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

const baseline = await run();
assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
assert.match(baseline.stdout, /^# pass 6$/m);
// Each journey must pass on its own, unmutated, exactly as the mutants run it (filtered by name). Otherwise a journey
// that depends on another test's leftovers would fail by itself and every mutant scored against it would count as a
// kill for the wrong reason.
for (const pattern of [...new Set(mutations.map(([, , p]) => p))]) {
  const alone = await run(pattern);
  assert.deepEqual([alone.error, alone.signal, alone.status], [undefined, null, 0], `${pattern} passes alone, unmutated\n${alone.stdout}${alone.stderr}`);
  assert.match(alone.stdout, /^# pass 1$/m, `${pattern} runs alone as exactly one passing test`);
  assert.match(alone.stdout, /^# fail 0$/m, `${pattern} has no failure alone`);
  assert.match(alone.stdout, new RegExp(`^ok \\d+ - ${pattern} `, "m"), `the passing test is ${pattern}`);
  process.stdout.write(`ALONE ${pattern} passes unmutated\n`);
}
// Harness check: a setup that fails (before() throws) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suiteUrl, [["    await pool.query(\"INSERT INTO organizations(id,name,parent_org_id) VALUES($1,'StudentHub',NULL) ON CONFLICT (id) DO NOTHING\", [OPERATOR_ORG]);", 'throw new Error("control: setup fails");']],
  () => run("COADMIN_ACCEPT_PREVIEW_STORES_NOTHING"));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, "COADMIN_ACCEPT_PREVIEW_STORES_NOTHING", { error: "" }), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, "COADMIN_ACCEPT_PREVIEW_STORES_NOTHING", { error: "" }).split("\n")[0]}\n`);

for (const [name, expected, pattern, file, edits] of mutations) {
  const result = await mutate(file, edits, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected.error} (at ${expected.at})\n`);
}
const restored = await run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 6$/m, "the restored suite runs all six tests");
process.stdout.write(`${mutations.length}/${mutations.length} A-06 company admin status acceptance mutations killed\n`);
