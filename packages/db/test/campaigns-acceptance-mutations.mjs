import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Comms A-22 synthetic acceptance: marketing campaigns, on the real gateway over PostgreSQL. Each mutation rewrites one
// built module in place, the named acceptance test must fail by its own assertion with the pinned message (the
// assertion this mutant targets, not any other), and the module is restored before the next.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the campaigns A-22 acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const rules = built("packages/reports/src/campaigns.js");
const page = built("apps/gateway/src/reports/campaigns-http.js");
const staffCheck = built("apps/gateway/src/wiring/profile.js");
// What @studenthub/db/reports resolves to.
const store = new URL("../dist/reports/postgres-campaigns-store.js", import.meta.url);
const suiteUrl = built("packages/db/test/postgres-campaigns-acceptance.test.js");
const suite = fileURLToPath(suiteUrl);
const ROW = "page: the row's values (escaped), investment and clicks, with an edit form";
// [name, expected assertion message, journey, file, [[from, to], ...]]
const mutations = [
  ["recent clicks include the 30th day back", ROW, "CAMPAIGN_ACCEPT_CREATE", store,
    [["c.day > $1::date - $2::int AND c.day <= $1::date), 0)::bigint AS recent", "c.day >= $1::date - $2::int AND c.day <= $1::date), 0)::bigint AS recent"]]],
  ["all-time clicks include future days", ROW, "CAMPAIGN_ACCEPT_CREATE", store,
    [["c.day <= $1::date), 0)::bigint AS total", "true), 0)::bigint AS total"]]],
  ["UTM values are shown unescaped", ROW, "CAMPAIGN_ACCEPT_CREATE", page,
    [['esc(c[f])}</td>`).join("")', 'c[f]}</td>`).join("")']]],
  ["an empty investment is stored as 1", "create bare: trimmed, nothing for the empty optional fields, investment 0", "CAMPAIGN_ACCEPT_CREATE", rules,
    [['investment: money === "" ? "0" : money', 'investment: money === "" ? "1" : money']]],
  ["retired campaigns are not listed last", "retire: retired campaigns are listed after live ones", "CAMPAIGN_ACCEPT_EDIT_RETIRE", store,
    [["ORDER BY (m.retired_at IS NOT NULL), m.utm_campaign, m.id", "ORDER BY m.utm_campaign, m.id"]]],
  ["retiring only touches the update time", "retire: the campaign is retired, at its last update", "CAMPAIGN_ACCEPT_EDIT_RETIRE", store,
    [["SET retired_at = $2, updated_at = $2 WHERE id = $1", "SET updated_at = $2 WHERE id = $1"]]],
  ["a retired row keeps its edit form", "retire: the row says Retired with no edit or retire form", "CAMPAIGN_ACCEPT_EDIT_RETIRE", page,
    [['const edit = c.retired ? "<small>Retired</small>"', 'const edit = false ? "<small>Retired</small>"']]],
  ["an edit of a retired campaign is attempted", "old edit form: refused as retired", "CAMPAIGN_ACCEPT_EDIT_RETIRE", store,
    [['if (found.rows[0].retired) {\n                await c.query("ROLLBACK");\n                return { refused: "retired" };\n            }\n            const clash', 'if (false) {\n                await c.query("ROLLBACK");\n                return { refused: "retired" };\n            }\n            const clash']]],
  ["a duplicate create is not caught", "duplicate create: refused", "CAMPAIGN_ACCEPT_DUPLICATE", store,
    [["ON CONFLICT ${CONFLICT} DO NOTHING RETURNING id", "RETURNING id"]]],
  ["a required field may be empty", "create with no source: refused with its message", "CAMPAIGN_ACCEPT_INVALID", rules,
    [['(value === "" && CAMPAIGN_REQUIRED.includes(field))', "false"]]],
  ["a field may be 101 characters", "create with a campaign of 101 characters: refused with its message", "CAMPAIGN_ACCEPT_INVALID", rules,
    [["value.length > 100", "value.length > 101"]]],
  ["control characters are taken", "create with a control character in content: refused with its message", "CAMPAIGN_ACCEPT_INVALID", rules,
    [["const CONTROL = /[\\u0000-\\u001f\\u007f-\\u009f]/;", "const CONTROL = /[\\u0000-\\u0006]/;"]]],
  ["an investment may have four decimal places", "create with four decimal places: refused with its message", "CAMPAIGN_ACCEPT_INVALID", rules,
    [["const INVESTMENT = /^\\d{1,9}(\\.\\d{1,3})?$/;", "const INVESTMENT = /^\\d{1,9}(\\.\\d{1,4})?$/;"]]],
  ["unknown form fields are taken", "an extra field: refused as a bad form", "CAMPAIGN_ACCEPT_INVALID", page,
    [["if (keys.some(k => !KEYS.has(k)) || new Set(keys).size !== keys.length)", "if (new Set(keys).size !== keys.length)"]]],
  ["a repeated field is taken", "a repeated field: refused as a bad form", "CAMPAIGN_ACCEPT_INVALID", page,
    [["if (keys.some(k => !KEYS.has(k)) || new Set(keys).size !== keys.length)", "if (keys.some(k => !KEYS.has(k)))"]]],
  ["any role over the operator's subtree counts as staff", "a recruiter over the operator's subtree read: the same not found", "CAMPAIGN_ACCEPT_DENIED", staffCheck,
    [['(grant.role === "staff" || grant.role === "admin") && grant.scope === "subtree" && DEFAULT_OPERATOR_ORG_IDS.includes(grant.orgId)', 'true && grant.scope === "subtree" && DEFAULT_OPERATOR_ORG_IDS.includes(grant.orgId)']]],
  ["a company's admin counts as staff", "a company's admin read: the same not found", "CAMPAIGN_ACCEPT_DENIED", staffCheck,
    [['(grant.role === "staff" || grant.role === "admin") && grant.scope === "subtree" && DEFAULT_OPERATOR_ORG_IDS.includes(grant.orgId)', '(grant.role === "staff" || grant.role === "admin") && grant.scope === "subtree"']]],
  ["staff without the subtree count as staff", "staff without the subtree read: the same not found", "CAMPAIGN_ACCEPT_DENIED", staffCheck,
    [['(grant.role === "staff" || grant.role === "admin") && grant.scope === "subtree" && DEFAULT_OPERATOR_ORG_IDS.includes(grant.orgId)', '(grant.role === "staff" || grant.role === "admin") && DEFAULT_OPERATOR_ORG_IDS.includes(grant.orgId)']]],
  ["another origin is taken", "another origin create: forbidden", "CAMPAIGN_ACCEPT_ORIGIN", page,
    [["|| req.headers.origin !== origin ||", "||"]]],
  ["a visit is not counted", "one visit is one click", "CAMPAIGN_ACCEPT_CLICK", page,
    [["settledWithin(() => service.campaignClick(link), waitMs)", "settledWithin(async () => false, waitMs)"]]],
  ["a visit counts twice", "one visit is one click", "CAMPAIGN_ACCEPT_CLICK", store,
    [["SELECT m.id, $1::date, 1 FROM", "SELECT m.id, $1::date, 2 FROM"]]],
  ["the tags stay on the address", "a signed-out visitor is sent on without the tags", "CAMPAIGN_ACCEPT_CLICK", page,
    [["url.searchParams.delete(key)", "void key"]]],
  ["the page's link names no campaign", "the page gives the campaign's link", "CAMPAIGN_ACCEPT_CLICK", page,
    [["/?utm_id=${c.id}", "/?utm_id="]]],
  ["a cross-site fetch is taken", "a cross-site fetch create: forbidden", "CAMPAIGN_ACCEPT_ORIGIN", page,
    [['|| req.headers["sec-fetch-site"] === "cross-site"', ""]]],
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
assert.match(baseline.stdout, /^# pass 7$/m);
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
  () => run("CAMPAIGN_ACCEPT_CREATE"));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, "CAMPAIGN_ACCEPT_CREATE", "page: status"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, "CAMPAIGN_ACCEPT_CREATE", "page: status").split("\n")[0]}\n`);

for (const [name, expected, pattern, file, edits] of mutations) {
  const result = await mutate(file, edits, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 7$/m, "the restored suite runs all six tests");
process.stdout.write(`${mutations.length}/${mutations.length} campaigns A-22 acceptance mutations killed\n`);
