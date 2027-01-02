import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// A-02 synthetic acceptance: the person merge page, on the real gateway over PostgreSQL. Each mutation rewrites one built
// module in place, the named acceptance test must fail by its own assertion with the pinned message (the assertion this
// mutant targets, not any other), and the module is restored before the next.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the A-02 merge acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const page = built("apps/gateway/src/person-merge.js");
// The merge store the gateway loads is the package's own build (what @studenthub/db/access resolves to).
const store = new URL("../dist/access/postgres-person-merge-store.js", import.meta.url);
const suite = fileURLToPath(built("packages/db/test/postgres-person-merge-acceptance.test.js"));
// Who may open the page is decided twice (the People gate, then the store's own staff check on every read), so no single
// mutant opens it to a company person or a candidate; the suite pins the refusal.
const mutations = [
  ["the person's name is not escaped", "staff: the page names the duplicate, escaped", "A02M_ACCEPT_MERGE", page,
    "<h1>Merge or restore ${esc(person.name)}</h1>", "<h1>Merge or restore ${person.name}</h1>"],
  ["a restored merge still counts as live", "staff: the restored notice, and the merge form again", "A02M_ACCEPT_RESTORE", page,
    'merges.into.find((m) => m.state === "live")', "merges.into.find((m) => true)"],
  ["the restore is recorded under another name", "the merge is marked undone by the staff member", "A02M_ACCEPT_RESTORE", store,
    "SET undone_by = $2,", "SET undone_by = $2 || '-x',"],
  ["a restore of an earlier merge is taken", "staff: a restore of the earlier merge: status", "A02M_ACCEPT_RESTORE", store,
    'if (owner.id !== mergeId)\n                    return "stale_merge";', ""],
  ["an account can be merged into itself", "staff: into itself: status", "A02M_ACCEPT_REFUSED", store,
    'if (sourceId === destinationId)\n            return { kind: "refused", reason: "same_person" };', ""],
  ["a merged account can take merges", "staff: into a merged account: status", "A02M_ACCEPT_REFUSED", store,
    'AND resumed_at IS NULL", [destinationId]', 'AND false", [destinationId]'],
  ["an account others are merged into can be merged", "staff: an account others are merged into: status", "A02M_ACCEPT_REFUSED", store,
    "WHERE m.destination_principal_id = $1::text AND a.resumed_at IS NULL LIMIT 1", "WHERE m.destination_principal_id = $1::text AND false LIMIT 1"],
  ["any text is taken as a person id", "staff: a destination that is not an id: says why", "A02M_ACCEPT_REFUSED", page,
    "destination && PERSON_ID.test(destination)", "destination"],
  ["a merge from another origin is taken", "staff: from another origin: status", "A02M_ACCEPT_REFUSED", page,
    '!origin || ctx.request.headers.origin !== origin || ctx.request.headers["sec-fetch-site"] === "cross-site"', "false"],
  ["a merge with a query string is taken", "staff: a query string on a merge: status", "A02M_ACCEPT_REFUSED", page,
    'if (url.search !== "") {', "if (false) {"],
  ["the page takes any query", "staff: an unknown notice in the query: status", "A02M_ACCEPT_DENIED", page,
    "url.searchParams.size === 2 && done !== null && Object.hasOwn(DONE, done) && merge !== null && UUID.test(merge)", "true"],
];
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 180_000 });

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
async function mutate(file, from, to, work) {
  const original = await readFile(file, "utf8");
  assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${from}`);
  try { await writeFile(file, original.replace(from, () => to)); return await work(); } finally { await writeFile(file, original); }
}

const baseline = run();
assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
assert.match(baseline.stdout, /^# pass 4$/m);
// Harness check: a suite whose setup fails (before() throws) fails the named test as a hook failure. That must not
// count as a kill.
const control = await mutate(suite, "sessions.unknown = token();", 'throw new Error("control: setup fails");', () => run("A02M_ACCEPT_MERGE"));
assert.notEqual(control.status, 0, "the broken setup fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken setup is reported as a hook failure");
assert.notEqual(verdict(control, "A02M_ACCEPT_MERGE", "staff: the page names the duplicate, escaped"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing setup is not counted: ${verdict(control, "A02M_ACCEPT_MERGE", "staff: the page names the duplicate, escaped").split("\n")[0]}\n`);

for (const [name, expected, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
process.stdout.write(`${mutations.length}/${mutations.length} A-02 merge acceptance mutations killed\n`);
