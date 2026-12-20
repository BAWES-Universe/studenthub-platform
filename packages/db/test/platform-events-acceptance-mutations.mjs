import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { databaseExists, dropRunDatabase, runDatabaseName, ownedRun, runGroup } from "./helpers/owned-run-database.mjs";
import { assertDropSparesNeighbours } from "./helpers/owned-run-database-control.mjs";

// Mutation check for the A-29 platform events acceptance journeys (postgres-platform-events-acceptance), over the
// analytics bus: PostHog, off as committed and switched on only by the deployment's settings. Each mutation rewrites one built module in place, the named journey must fail by its pinned
// assertion, and the module is restored before the next. This shows the journeys would notice each fault; it is not
// release verification. The bus's field and consent rules are also covered by its own unit tests
// (packages/comms/test/event-bus.test.ts), because no request to the page can send a refused field or reach a sink.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the platform events acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const page = built("apps/gateway/src/platform/events-page.js");
const bus = built("packages/comms/src/event-bus.js");
const posthog = built("packages/comms/src/posthog-sink.js");
const ops = built("apps/gateway/src/wiring/ops.js");
const runtime = built("apps/gateway/src/login-runtime.js");
const suite = fileURLToPath(built("packages/db/test/postgres-platform-events-acceptance.test.js"));
const unitSuite = fileURLToPath(built("packages/comms/test/event-bus.test.js"));
const posthogSuite = fileURLToPath(built("packages/comms/test/posthog-sink.test.js"));
// Bus and adapter rules no request to the page can reach run against their own unit tests (no database, a recording
// fetch, nothing sent), one test at a time.
const unitMutations = [
  ["format a time that names no instant", "EVENT_BUS_TIME", bus, "!Number.isFinite(parsed) || ", "", "is a bad time", unitSuite],
  ["let PostHog build a person profile", "POSTHOG_CAPTURE", posthog, "properties: { $process_person_profile: false }", "properties: {}", "deepStrictEqual", posthogSuite],
  ["follow redirects to another host", "POSTHOG_CAPTURE", posthog, 'redirect: "error",', 'redirect: "follow",', "'follow'", posthogSuite],
  ["send the subject's id under another name", "POSTHOG_CAPTURE", posthog, "distinct_id: payload.subjectId,", "distinct_id: payload.event,", "deepStrictEqual", posthogSuite],
  ["treat an error answer as delivered", "POSTHOG_FAILURE", posthog, "if (!response.ok)", "if (false)", "Missing expected rejection", posthogSuite],
];
const unitRun = (pattern, file = unitSuite) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", `--test-name-pattern=^${pattern} `, file], { encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" });
const N = "EVENTS_ACCEPT_NORMAL", P = "EVENTS_ACCEPT_PREVIEW", D = "EVENTS_ACCEPT_DENIED", O = "EVENTS_ACCEPT_POSTHOG_ON", B = "EVENTS_ACCEPT_BAD_SETTING";
const OPERATOR_ADMIN = 'g.role === "admin" && DEFAULT_OPERATOR_ORG_IDS.includes(g.orgId)';
const mutations = [
  ["switch PostHog on as committed", N, bus, 'replaces: Object.freeze(["INT-17", "INT-18"]), enabled: false }', 'replaces: Object.freeze(["INT-17", "INT-18"]), enabled: true }', "the page says analytics is off"],
  ["link the Replaces cell to one entry only", N, page, "s.replaces.map(id =>", "s.replaces.slice(0, 1).map(id =>", "PostHog, off, linked to the two integrations it replaces"],
  ["let an event carry another field", N, bus, 'ANALYTICS_FIELDS = Object.freeze(["event", "occurredAt", "subjectId"])', 'ANALYTICS_FIELDS = Object.freeze(["event", "occurredAt", "subjectId", "plan"])', "exactly the identifier fields"],
  ["show an off service as on", N, page, 's.enabled ? "On" : "<strong>Off</strong>"', '"On"', "PostHog, off, linked to the two integrations it replaces"],
  ["drop the analytics-off notice", N, page, '<p class="status-warn" role="status">Analytics is off.', '<p class="status-warn" role="status">Analytics is ready.', "the page says analytics is off"],
  ["say consent records exist", N, page, "consent: { required: true, records: 0 }", "consent: { required: true, records: 1 }", "the JSON: PostHog off"],
  ["let the page JSON be cached", N, page, 'response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", vary: "Accept" });', 'response.writeHead(200, { "content-type": "application/json", vary: "Accept" });', "the JSON"],
  ["preview with a personal field in the sample", P, page, 'subjectId: "example-subject-id" })', 'subjectId: "example-subject-id", email: "person@example.invalid" })', "preview JSON"],
  ["preview with a real-looking time", P, page, 'occurredAt: "2026-01-01T00:00:00.000Z"', 'occurredAt: new Date().toISOString()', "identifiers only, PostHog off"],
  ["say an off service sent the event", P, page, 'sink_off: "Not sent: this service is off"', 'sink_off: "Sent"', "the service's result"],
  ["let operator staff read the page", D, page, OPERATOR_ADMIN, '(g.role === "admin" || g.role === "staff") && DEFAULT_OPERATOR_ORG_IDS.includes(g.orgId)', "as staff"],
  ["let any organization's admin read the page", D, page, OPERATOR_ADMIN, 'g.role === "admin"', "as companyAdmin"],
  ["let a visitor with no session read the page", D, page, "if (!session)\n                return null;", "if (!session)\n                return { sinks: [], consent: { required: true, records: 0 }, allowedFields: [], forbiddenFields: [], events: [] };", "as unknown"],
  ["answer other methods like GET", D, page, 'if (request.method !== "GET" && request.method !== "HEAD")\n        return false;', "if (false)\n        return false;", "POST"],
  ["take any query", D, page, 'if (keys.some(k => k !== "preview") || keys.length > 1)', "if (keys.length > 1)", "enable=posthog"],
  ["take several previews", D, page, 'if (keys.some(k => k !== "preview") || keys.length > 1)', 'if (keys.some(k => k !== "preview"))', "&preview=Ticket%20Added"],
  ["show the page for an event the bus refused", D, page, 'if (result.status !== "checked")\n                return null;', 'if (result.status !== "checked")\n                return view;', "preview=Test"],
  ["match event names in any case", D, bus, "!ANALYTICS_EVENTS.includes(event)", "!ANALYTICS_EVENTS.some((e) => e.toLowerCase() === event.toLowerCase())", "ticket"],
  ["answer a refused caller with 403 instead of not found", D, page, "if (!view)\n        return false;", "if (!view) {\n        response.writeHead(403);\n        response.end();\n        return true;\n    }", "as staff"],
  ["keep a person's grants after they are taken back", D, page, "const grants = await deps.authz.listGrantsForPrincipal(session.personId);", "const cache = (globalThis.__eventsGrants ??= new Map());\n            const grants = cache.get(session.personId) ?? await deps.authz.listGrantsForPrincipal(session.personId);\n            cache.set(session.personId, grants);", "after revocation"],
  ["ignore the deployment's settings in the ops wiring", O, ops, "authz: access.authzStore, sinks: analyticsSinksFromEnv(env) }", "authz: access.authzStore }", "the page says PostHog is on"],
  ["drop the settings at the runtime", O, runtime, ": [], env);", ": []);", "the page says PostHog is on"],
  ["preview as if consent were given", O, page, "consent: NO_CONSENT_RECORDS, adapter: PREVIEW_NEVER_DELIVERS", "consent: { async hasConsent() { return true; } }, adapter: PREVIEW_NEVER_DELIVERS", "no consent record"],
  ["let refused callers read the page once PostHog is on", O, page, "if (!grants.some(", "if (!sinks.some(s => s.enabled) && !grants.some(", "still gets not found"],
  ["take any switch value as on", B, posthog, 'if (flag !== "on")', "if (false)", "Missing expected exception: ANALYTICS_POSTHOG"],
  ["take a plain http host", B, posthog, 'url.protocol !== "https:" || ', "", "Missing expected exception: POSTHOG_HOST"],
  ["take any project key", B, posthog, "if (!key || !PROJECT_KEY.test(key))", "if (!key)", "Missing expected exception: POSTHOG_PROJECT_KEY"],
  ["name the host's value in its error", B, posthog, "when ${POSTHOG_ENV.switch} is on`);\n    if (!key", "when ${POSTHOG_ENV.switch} is on (${host})`);\n    if (!key", "no value in the error"],
];
const PREFIX = "events_acceptance_", LABEL = "a29";
const args = (pattern) => ["--test", "--test-reporter=tap", "--test-concurrency=1", ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite];
/**
 * One run of the suite, or of one named test. The harness names the run's database before it spawns, the runner gets a
 * process group of its own (killed and reaped on the timeout), and the database is dropped by that exact name in
 * finally: for the baseline, the controls, every mutant and the restored run.
 */
const run = (pattern, timeoutMs = 300_000) => ownedRun({ prefix: PREFIX, label: LABEL, args: args(pattern), timeoutMs });

/**
 * A mutant counts as killed only when the child ran and exited normally with status 1, exactly one test failed, and
 * that failure is the named test's own assertion: its TAP record says `failureType: 'testCodeFailure'` with an
 * assertion error carrying the mutant's pinned text. A setup or hook failure, a timeout, a signal, a spawn error or any
 * other failure is not a kill.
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
  if (expected && !block.includes(expected)) return `the failure is not the expected assertion "${expected}":\n${block}`;
  return "killed";
}
async function mutate(file, from, to, work) {
  const original = await readFile(file, "utf8");
  assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${from}`);
  try { await writeFile(file, original.replace(from, () => to)); return await work(); } finally { await writeFile(file, original); }
}

const baseline = await run();
assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
assert.match(baseline.stdout, /^# pass 5$/m);
// Each journey passes on its own, so a mutant is never killed by state an earlier journey left.
for (const pattern of [N, P, D, O, B]) {
  const alone = await run(pattern);
  assert.deepEqual([alone.error, alone.signal, alone.status], [undefined, null, 0], `${pattern} passes alone\n${alone.stdout}${alone.stderr}`);
  assert.match(alone.stdout, /^# pass 1$/m, `${pattern} runs alone`);
}
process.stdout.write("CONTROL each journey passes alone\n");
// Harness check: a fixture that fails in setup (the suite's own empty-database check expects a root admin that is not
// there, so before() fails its own assertion) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suite, "role = 'admin'\")).rows[0].n, 0,", "role = 'admin'\")).rows[0].n, 1,", () => run(N));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, N), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, N).split("\n")[0]}\n`);
// Harness check of the cleanup: a run whose fixture hangs once its database exists is killed at a short timeout. Its
// database must have been created by the run, must be gone after the exact drop, and no process of its group may be left.
const hung = await mutate(suite, "pool = db.pool;", "pool = db.pool; await new Promise(() => { setInterval(() => undefined, 1_000); });", async () => {
  const database = runDatabaseName(PREFIX, LABEL);
  let created = false, result;
  try {
    const running = runGroup(args(N), { ...process.env, ACCEPTANCE_RUN_DATABASE: database }, 30_000);
    let ended = false; running.finally(() => { ended = true; }).catch(() => undefined);
    while (!ended && !created) { created = await databaseExists(database); if (!created) await new Promise((resolve) => setTimeout(resolve, 200)); }
    result = await running;
  } finally { await dropRunDatabase(database); }
  return { ...result, database, created };
});
assert.equal(hung.created, true, "the hanging run created its database");
assert.equal(hung.timedOut, true, "the hanging run is stopped at its timeout");
assert.notEqual(verdict(hung, N), "killed", "a timeout is never counted as a kill");
assert.equal(await databaseExists(hung.database), false, "the hanging run's database is dropped");
process.stdout.write(`CONTROL a hanging run is stopped, reaped and its database dropped: ${verdict(hung, N).split("\n")[0]}\n`);
await assertDropSparesNeighbours(PREFIX, LABEL);
process.stdout.write("CONTROL the exact drop spares a neighbouring database and idle sessions that named the target\n");

for (const [name, pattern, file, from, to, expected] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
for (const [name, pattern, file, from, to, expected, unitFile] of unitMutations) {
  const alone = unitRun(pattern, unitFile);
  assert.deepEqual([alone.error, alone.signal, alone.status], [undefined, null, 0], `${pattern} passes alone\n${alone.stdout}${alone.stderr}`);
  assert.match(alone.stdout, /^# pass 1$/m, `${pattern} runs alone`);
  const result = await mutate(file, from, to, async () => unitRun(pattern, unitFile));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = await run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 5$/m, "the restored suite runs all five tests");
const total = mutations.length + unitMutations.length;
process.stdout.write(`${total}/${total} platform events acceptance mutations killed\n`);
