import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Access lane A-06 synthetic acceptance: the company admin page's approved to hire, commercial terms and deletion, from
// the rendered preview to the confirm, on the real gateway over PostgreSQL. Each mutation rewrites one built module in
// place, the named acceptance test must fail by its own assertion with the pinned message (the assertion this mutant
// targets, not any other), and the module is restored before the next.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the company admin terms acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const page = built("apps/gateway/src/organizations/admin-page.js");
const deletion = built("apps/gateway/src/organization-deletion.js");
const terms = built("apps/gateway/src/organization-commercial-terms.js");
// The deletion store as @studenthub/db resolves it (the package's own dist), not dist/packages/db/src.
const store = new URL("../dist/postgres-organization-deletion-store.js", import.meta.url);
const suite = fileURLToPath(built("packages/db/test/postgres-company-admin-terms-acceptance.test.js"));
const JOURNEYS = ["COTERMS_ACCEPT_APPROVED", "COTERMS_ACCEPT_TERMS", "COTERMS_ACCEPT_DELETE", "COTERMS_ACCEPT_DENIED", "COTERMS_ACCEPT_BLOCKERS"];
const mutations = [
  ["approved to hire is admin only", "yes: preview status", "COTERMS_ACCEPT_APPROVED", page,
    "approvedToHire.label, adminOnly: false }", "approvedToHire.label, adminOnly: true }"],
  ["an empty box is not a clear", "clear: the review names the field", "COTERMS_ACCEPT_TERMS", page,
    '? "none" : value;', "? value : value;"],
  ["any currency code is known", "bad currency_code EUR: status", "COTERMS_ACCEPT_TERMS", terms,
    "currencyKnown: (code) => ports.store.currencyKnown(code),", "currencyKnown: async () => true,"],
  ["the page loses a stored term", "set: the page shows hourly_rate", "COTERMS_ACCEPT_TERMS", page,
    'value="${escapeHtml(text)}"${off}>', 'value=""${off}>'],
  ["a deleted sub-organization still blocks", "sub-organization deleted: the reasons shown", "COTERMS_ACCEPT_BLOCKERS", store,
    "AND NOT EXISTS(SELECT 1 FROM organization_deletions d WHERE d.org_id=o.id)", ""],
  ["an inactive pay contract no longer blocks", "pay contract inactive: the reasons shown", "COTERMS_ACCEPT_BLOCKERS", store,
    "p.status<>'deleted'", "p.status='active'"],
  ["a deleted store still blocks", "nothing left: the deletion is offered", "COTERMS_ACCEPT_BLOCKERS", store,
    "s.status='active'", "s.status IN ('active','deleted')"],
  ["the stores reason is not named", "all three: the reasons shown", "COTERMS_ACCEPT_BLOCKERS", page,
    'live_stores: "It still has stores.",', ""],
  ["a blocked deletion reads as a plain conflict", "used: the refusal page", "COTERMS_ACCEPT_DELETE", page,
    'if (status === 409 && body?.error === "deletion_blocked" && Array.isArray(body.blockers)) {', "if (false) {"],
  ["the confirm skips the blockers", "late: confirm status", "COTERMS_ACCEPT_DELETE", deletion,
    "if (blocked && blocked.status !== 404)\n        return blocked; const out = await writer(person, r.orgId).confirm(", "const out = await writer(person, r.orgId).confirm("],
  ["a deleted company returns to its admin page", "unused: back to the workspace", "COTERMS_ACCEPT_DELETE", page,
    'const location = field === "deletion" ? "/workspace" : adminPath(orgId);', "const location = adminPath(orgId);"],
  ["staff may confirm the admin's deletion", "staff confirm deletion: status", "COTERMS_ACCEPT_DENIED", page,
    'deletion: { service: "organizationDeletion", label: "Delete company", adminOnly: true }', 'deletion: { service: "organizationDeletion", label: "Delete company", adminOnly: false }'],
  ["a cross-site change is accepted", "cross-site: status", "COTERMS_ACCEPT_DENIED", page,
    'if (ctx.request.headers.origin !== origin || ctx.request.headers["sec-fetch-site"] === "cross-site") {', "if (ctx.request.headers.origin !== origin) {"],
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
assert.match(baseline.stdout, /^# pass 5$/m);
// Each journey passes on its own, unmutated, so no mutant is counted as killed for state an earlier journey left behind.
for (const journey of JOURNEYS) {
  const alone = run(journey);
  assert.deepEqual([alone.error, alone.signal, alone.status], [undefined, null, 0], `${journey} passes alone\n${alone.stdout}${alone.stderr}`);
  assert.match(alone.stdout, /^# pass 1$/m, `${journey} runs exactly one test alone`);
  process.stdout.write(`ALONE ${journey} passes on its own\n`);
}
// Harness check: a suite whose setup fails (before() throws) fails the named test as a hook failure. That must not
// count as a kill.
const control = await mutate(suite, 'await authz.upsertOrganization(createOrganization({ id: OPERATOR_ORG, name: "StudentHub" }));', 'throw new Error("control: setup fails");', () => run("COTERMS_ACCEPT_DENIED"));
assert.notEqual(control.status, 0, "the broken setup fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken setup is reported as a hook failure");
assert.notEqual(verdict(control, "COTERMS_ACCEPT_DENIED", "cross-site: status"), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing setup is not counted: ${verdict(control, "COTERMS_ACCEPT_DENIED", "cross-site: status").split("\n")[0]}\n`);

for (const [name, expected, pattern, file, from, to] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}: ${expected}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
process.stdout.write(`${mutations.length}/${mutations.length} company admin terms acceptance mutations killed\n`);
