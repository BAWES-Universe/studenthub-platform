import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Synthetic acceptance evidence for C-11 (Track: clock in and out, discard, log hours) on the real gateway over PostgreSQL. Each mutation
// rewrites one built module in place, the named journey test must fail by assertion, and the module is restored
// before the next. This shows the journey would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the work track acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const store = new URL("../dist/postgres-work-store.js", import.meta.url);
const service = built("packages/work/src/sessions.js");
const pages = built("apps/gateway/src/work/pages.js");
const suite = fileURLToPath(built("packages/db/test/postgres-work-track-acceptance.test.js"));
const mutations = [
  ["clock in without a location", "WORK_TRACK_ACCEPT_NORMAL", service, "if (!location)\n            return { kind: \"refused\", code: \"location_required\" };\n        const now", "const now"],
  ["stop whatever session is running", "WORK_TRACK_ACCEPT_NORMAL", service,
    "if (open.id !== sessionId.toLowerCase())\n                return { kind: \"refused\", code: \"session_changed\" };\n            const now", "const now"],
  ["record the wrong place for clocking out", "WORK_TRACK_ACCEPT_NORMAL", service, "tx.close(open.id, endedAt, location)", "tx.close(open.id, endedAt, { latitude: 0, longitude: 0 })"],
  ["keep a discarded session running", "WORK_TRACK_ACCEPT_NORMAL", service, "await tx.softDelete(open.id, personId, \"discarded by the person\");", ""],
  ["log hours by hand without the late mark", "WORK_TRACK_ACCEPT_NORMAL", service, "flags: [\"late_entry\"]", "flags: []"],
  ["log hours that end in the future", "WORK_TRACK_ACCEPT_NORMAL", service, "if (endedAt.getTime() > this.#now().getTime())", "if (false)"],
  ["log hours that end before they start", "WORK_TRACK_ACCEPT_NORMAL", service, "if (endedAt.getTime() <= startedAt.getTime())", "if (false)"],
  ["read a typed time as UTC, not Kuwait time", "WORK_TRACK_ACCEPT_NORMAL", pages, "${value}:00+03:00", "${value}:00Z"],
  ["let a person clock in with no placement", "WORK_TRACK_ACCEPT_DENIED", service, "if (!assignment)\n            return { kind: \"refused\", code: \"not_assigned\" };", ""],
  ["let a person stop anyone's running session", "WORK_TRACK_ACCEPT_DENIED", store,
    "WHERE s.person_principal_id = $1 AND s.ended_at IS NULL AND s.deleted_at IS NULL FOR UPDATE", "WHERE $1::text IS NOT NULL AND s.ended_at IS NULL AND s.deleted_at IS NULL FOR UPDATE"],
  ["accept a cross-site post", "WORK_TRACK_ACCEPT_DENIED", pages, "if (req.headers.origin !== origin || req.headers[\"sec-fetch-site\"] === \"cross-site\")", "if (false)"],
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
  if (!failed[0].startsWith("not ok ") || !new RegExp(`^not ok \\d+ - ${pattern} `).test(failed[0])) return `the failure is not ${pattern}: ${failed[0]}`;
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
// Harness check: a fixture that fails in setup (the suite's own placement step expects a result it never gets, so
// before() fails its own assertion) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suite, "assert.equal(out.kind, \"placed\",", "assert.equal(out.kind, \"unplaced\",", () => run("WORK_TRACK_ACCEPT_NORMAL"));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, "WORK_TRACK_ACCEPT_NORMAL"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, "WORK_TRACK_ACCEPT_NORMAL").split("\n")[0]}\n`);

for (const [name, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 2$/m, "the restored suite runs both tests");
process.stdout.write(`${mutations.length}/${mutations.length} work track acceptance mutations killed\n`);
