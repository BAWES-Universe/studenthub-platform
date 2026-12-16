import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// U-04 notifications feed synthetic acceptance (postgres-comms-notifications-feed-acceptance), on the real gateway over
// PostgreSQL. Each mutation rewrites one built module in place, the named acceptance test must fail by its own
// assertion with the pinned message (the assertion this mutant targets, not any other), and the module is restored
// before the next. The pin is a distinctive part of the assertion's own error text and the suite line it was raised on.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the U-04 notifications feed acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const gatewayIndex = built("apps/gateway/src/index.js");
const feedHttp = built("apps/gateway/src/notifications-http.js");
const webUi = built("apps/gateway/src/web-ui.js");
const kinds = built("packages/notifications/src/notifications.js");
// What @studenthub/db resolves to.
const store = new URL("../dist/postgres-notifications-store.js", import.meta.url);
const suiteUrl = built("packages/db/test/postgres-comms-notifications-feed-acceptance.test.js");
const suite = fileURLToPath(suiteUrl);
const SUITE_FILE = "postgres-comms-notifications-feed-acceptance.test.js";
// [name, expected: { error, at }, journey, file, [[from, to], ...]]. `error` is part of the assertion's own error text;
// `at` is the text of the suite line it must be raised on: the first built line, from the journey's own test( on, that
// holds it. Every SQL mutant keeps each bind parameter in use.
const LIST_ITEMS = "assert.deepEqual(items(page.html), [";
const mutations = [
  ["the feed lists the oldest event first", { error: "Your hours for 2026-12-01 were approved.", at: LIST_ITEMS }, "FEED_ACCEPT_LIST", store,
    [["ORDER BY created_at DESC,id DESC LIMIT", "ORDER BY created_at ASC,id DESC LIMIT"]]],
  ["the feed reads every person's events", { error: "2026-12-03", at: LIST_ITEMS }, "FEED_ACCEPT_LIST", store,
    [["recipient_principal_id=$1 AND ($4", "$1::text IS NOT NULL AND ($4"]]],
  ["a company status shows without a grant there", { error: "status changed to Active.", at: LIST_ITEMS }, "FEED_ACCEPT_LIST", kinds,
    [["if (!org || !live.has(id) || !visible(grants, org, byId))", "if (!org || !live.has(id))"]]],
  ["a deleted company's status still shows", { error: "status changed to Inactive.", at: LIST_ITEMS }, "FEED_ACCEPT_LIST", kinds,
    [["if (!org || !live.has(id) || !visible(grants, org, byId))", "if (!org || !visible(grants, org, byId))"]]],
  ["a status is shown by its lower-case name", { error: "Under review", at: LIST_ITEMS }, "FEED_ACCEPT_LIST", kinds,
    [['under_review: "Under review"', 'under_review: "under review"']]],
  ["a read event keeps its mark-read form", { error: "form:", at: LIST_ITEMS }, "FEED_ACCEPT_LIST", webUi,
    [['${escapeHtml(item.text)}</a>${item.read ? "" :', '${escapeHtml(item.text)}</a>${false ? "" :']]],
  ["the bell counts read hours decisions", { error: "Notifications (4 unread)", at: 'assert.equal(bell(page.html), "Notifications (3 unread)");' }, "FEED_ACCEPT_LIST", store,
    [["IN ('work.session_approved','work.session_rejected') AND n.read_at IS NULL", "IN ('work.session_approved','work.session_rejected')"]]],
  ["the types filter is ignored", { error: "Expected values to be strictly deep-equal", at: "assert.deepEqual(json.body.items.map((item) => item.id), [rejected, approved]);" }, "FEED_ACCEPT_TYPES", kinds,
    [["return values.length ? [...new Set(values)] : [];", "return [];"]]],
  ["an unknown type is accepted", { error: "200 !== 400", at: "assert.equal(refused.status, 400);" }, "FEED_ACCEPT_TYPES", kinds,
    [["if (values.some(v => !this.#byKind.has(v)))", "if (false)"]]],
  ["pages overlap by one", { error: "Expected values to be strictly deep-equal", at: "assert.deepEqual(second.body.items.map((item) => item.id), newest.slice(25));" }, "FEED_ACCEPT_PAGES", kinds,
    [["(page - 1) * 25", "(page - 1) * 24"]]],
  ["reading again moves the read time", { error: "reading it again keeps the first read time", at: "assert.equal(await readAt(second), marked, \"reading it again keeps the first read time\");" }, "FEED_ACCEPT_READ", store,
    [["UPDATE notifications SET read_at=COALESCE(read_at,clock_timestamp()) WHERE recipient_principal_id=$1 AND id=$2", "UPDATE notifications SET read_at=clock_timestamp() WHERE recipient_principal_id=$1 AND id=$2"]]],
  ["mark all read reaches every person", { error: "another person's row stays unread", at: "assert.equal(await readAt(others), null, \"another person's row stays unread\");" }, "FEED_ACCEPT_READ", store,
    [["WHERE recipient_principal_id=$1 AND read_at IS NULL", "WHERE $1::text IS NOT NULL AND read_at IS NULL"]]],
  ["a person marks another person's event read", { error: "status: 303", at: "assert.deepEqual(await http.post(`/notifications/${theirs}/read`, reader), { status: 404, location: null });" }, "FEED_ACCEPT_DENIED", store,
    [["WHERE recipient_principal_id=$1 AND id=$2", "WHERE $1::text IS NOT NULL AND id=$2"]]],
  ["a signed-out feed reads as not found", { error: "404 !== 401", at: "assert.equal(page.status, 401);" }, "FEED_ACCEPT_DENIED", feedHttp,
    [['const personId = p.body.personId; if (!personId)\n            return { status: 401, body: { error: "not_found" } };', 'const personId = p.body.personId; if (!personId)\n            return { status: 404, body: { error: "not_found" } };']]],
  ["another origin marks an event read", { error: "status: 303", at: "assert.deepEqual(await http.post(`/notifications/${mine}/read`, reader, headers), { status: 404, location: null });" }, "FEED_ACCEPT_DENIED", gatewayIndex,
    [["/^\\/notifications\\/[^/]+\\/read$/.test(requestPath(request.url))) {\n                    if (request.headers[\"sec-fetch-site\"] === \"cross-site\" || request.headers.origin !== login?.web?.origin) {", "/^\\/notifications\\/[^/]+\\/read$/.test(requestPath(request.url))) {\n                    if (request.headers[\"sec-fetch-site\"] === \"cross-site\") {"]]],
];
const { isolatedImportDatabase } = await import(built("packages/db/test/helpers/isolated-import-database.js").href);
/**
 * Every run gets a new, migrated database of its own, dropped afterwards. The suite itself already makes its own database
 * from the one it is given; giving each child a fresh base as well keeps every run, and so every verdict, independent of
 * earlier runs.
 */
async function run(pattern) {
  // The helper hands over its drop the moment the database exists, before it migrates; it is kept and called from the
  // outer finally, so a migration or setup failure leaves no database behind either.
  let drop;
  try {
    const log = console.log;
    console.log = () => {}; // the migration runner names every file it applies
    let db;
    try { db = await isolatedImportDatabase(process.env.DATABASE_URL, "run", (d) => { drop = d; }, "feed_mutation_"); } finally { console.log = log; }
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
/** The 1-based built suite line that holds `text`: the first from the journey's own test( line on (the built suite keeps
 * several statements on that line). */
function lineOf(pattern, text) {
  const start = builtSuite.findIndex((l) => l.startsWith(`test("${pattern} `));
  assert.ok(start >= 0, `the built suite has ${pattern}`);
  const at = builtSuite.findIndex((l, i) => i >= start && l.includes(text));
  assert.ok(at >= start, `${pattern} has a line with ${text}`);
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
assert.match(baseline.stdout, /^# pass 5$/m);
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
const control = await mutate(suiteUrl, [['await authz.upsertOrganization(createOrganization({ id: OPERATOR, name: "StudentHub" }));', 'throw new Error("control: setup fails");']],
  () => run("FEED_ACCEPT_LIST"));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, "FEED_ACCEPT_LIST", { error: "" }), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, "FEED_ACCEPT_LIST", { error: "" }).split("\n")[0]}\n`);

for (const [name, expected, pattern, file, edits] of mutations) {
  const result = await mutate(file, edits, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected.error} (at ${expected.at})\n`);
}
const restored = await run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 5$/m, "the restored suite runs all five tests");
process.stdout.write(`${mutations.length}/${mutations.length} U-04 notifications feed acceptance mutations killed\n`);
