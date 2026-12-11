import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Synthetic acceptance evidence for O-03 (a company owner's edit page) on the real gateway over PostgreSQL. Each
// mutation rewrites one built module in place, the named journey test must fail by its pinned assertion, and the module
// is restored before the next. This shows the journey would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the company edit acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const rules = new URL("../../organizations/dist/profile-writes.js", import.meta.url);
const store = new URL("../dist/postgres-organization-profile-store.js", import.meta.url);
const http = built("apps/gateway/src/organizations/edit-page.js");
const suite = fileURLToPath(built("packages/db/test/postgres-org-edit-acceptance.test.js"));
const N = "ORG_EDIT_ACCEPT_NORMAL", D = "ORG_EDIT_ACCEPT_DENIED", O = "ORG_EDIT_ACCEPT_OFF";
const mutations = [
  ["keep the old value when a profile exists", N, store, "ON CONFLICT (org_id) DO UPDATE SET ${column[field]}=EXCLUDED.${column[field]}, updated_at=clock_timestamp()", "ON CONFLICT (org_id) DO NOTHING", "only the website changed"],
  ["keep the website in the description column", N, store, "description_ar: \"description_ar\", website: \"website\",", "description_ar: \"description_ar\", website: \"description_en\",", "only the website changed"],
  ["open the page in the recruiter's context", N, http, "const role = \"org-owner\";", "const role = \"recruiter\";", "owner /organization/P/edit: 404"],
  ["show an empty saved value", N, http, "escapeHtml(readValue(fields, savedField))", "escapeHtml(\"\")", "the saved notice and the new value"],
  ["review against the wrong current value", N, http, "const current = typeof before === \"string\" ? before : readValue(owner.fields, field);", "const current = readValue(owner.fields, \"name_en\");", "the review, whole"],
  ["let an owner of any company write its details", D, rules, "row.org_id === orgId && row.role === \"org-owner\"", "row.role === \"org-owner\"", "owner /organization/C/edit/preview"],
  ["accept a cross-site change", D, http, "if (ctx.request.headers.origin !== origin || ctx.request.headers[\"sec-fetch-site\"] === \"cross-site\")", "if (false)", "/organization/P/edit/preview: 200"],
  ["accept any query string", D, http, "if (query.size > 1 || [...query.keys()].some((key) => key !== \"saved\") || saved.length > 1", "if (false", "/organization/P/edit?x=1"],
  ["take a form naming another company", D, http, "if (!values || values.orgId !== orgId || !profileField(values.field))", "if (!values || !profileField(values.field))", "a form naming another company"],
  ["answer signed-out callers as not found", D, http, "unavailable(ctx) : refuse(ctx, owner.status)", "unavailable(ctx) : refuse(ctx, 404)", "null /organization/P/edit"],
  ["leave editing on without a safe-write key", O, http, "const disabled = !ctx.login?.organizationProfile || !ctx.login.web?.origin;", "const disabled = false;", "editing is off"],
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
process.stdout.write(`${mutations.length}/${mutations.length} company edit acceptance mutations killed\n`);
