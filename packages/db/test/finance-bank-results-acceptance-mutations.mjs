import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Synthetic acceptance evidence for StudentHub Finance's bank result files (F5) on the real gateway over PostgreSQL. Each
// mutation rewrites one built module in place, the named journey test must fail by its pinned assertion, and the module
// is restored before the next. This shows the journeys would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the bank result files acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
// The store is reached through @studenthub/db (packages/db/dist) and its row planning through @studenthub/billing
// (packages/billing/dist); the page and the per-transfer rule through the root build.
const store = new URL("../dist/billing/postgres-bank-result-store.js", import.meta.url);
const plan = new URL("../../billing/dist/bank-results.js", import.meta.url);
const access = built("packages/billing/src/transfer-invoice-access.js");
const http = built("apps/gateway/src/billing/bank-results-http.js");
const suite = fileURLToPath(built("packages/db/test/postgres-finance-bank-results-acceptance.test.js"));
const P = "BANK_RESULTS_ACCEPT_PREVIEW", A = "BANK_RESULTS_ACCEPT_APPLY", D = "BANK_RESULTS_ACCEPT_DENIED";
const mutations = [
  ["apply while Apply is off", P, http, "if (!service.applyEnabled) {", "if (false) {", "Apply is refused while it is off"],
  ["show the apply form while Apply is off", P, http, "decisionsTable(shown) + (applyEnabled", "decisionsTable(shown) + (true", "Apply is off"],
  ["commit a preview", P, store, "}, (result) => result.kind === \"applied\");", "}, (result) => result.kind === \"applied\" || result.kind === \"review\");", "what applying would do"],
  ["answer a repeated upload as a new file", P, http, "return json(res, result.kind === \"submitted\" ? 201 : 200, result);", "return json(res, 201, result);",
    "the same bytes again open the first upload"],
  ["answer a browser upload in JSON", P, http, "if (wantsHtml(req.headers.accept))\n                return seeOther(res, `${BANK_RESULTS_PATH}/${result.fileId}`);",
    "if (false)\n                return seeOther(res, `${BANK_RESULTS_PATH}/${result.fileId}`);", "the upload goes to the file"],
  ["apply an outcome other than the one reviewed", A, store, "if (reviewId !== review.reviewId)", "if (false)", "an apply of another outcome is refused"],
  ["apply a file twice", A, store, "if (file.status !== \"pending\")", "if (false)", "a file is applied once"],
  ["pay a line with a bank reference that already paid another", A, plan, "const replay = prior.length === 1 && prior[0].lineId === line.lineId && line.paid;", "const replay = true;",
    "a reference already used is held"],
  ["never complete a transfer", A, store, "if (locked.get(id)?.status !== \"distributing\" || await tx.hasUnpaidLines(id))", "if (true)", "the preview says October completes"],
  ["complete a transfer with an unpaid line", A, store, "if (locked.get(id)?.status !== \"distributing\" || await tx.hasUnpaidLines(id))",
    "if (locked.get(id)?.status !== \"distributing\")", "finance /finance/bank-results/"],
  ["settle a company outside StudentHub", A, access,
    "operators.includes(row.org_id)\n        && (row.org_id === orgId || (row.scope === \"subtree\" && ancestors.includes(row.org_id))));", "operators.includes(row.org_id));", "the preview is refused"],
  ["list held rows oldest first", A, store, "ORDER BY f.applied_at DESC, r.file_id, r.row_number LIMIT $1 OFFSET $2", "ORDER BY f.applied_at ASC, r.file_id, r.row_number LIMIT $1 OFFSET $2",
    "the held rows, newest first"],
  ["show a held line's paid flag inverted", A, http, "(${l.paid ? \"paid\" : \"unpaid\"})", "(${l.paid ? \"unpaid\" : \"paid\"})", "the held row, linked to both lines"],
  ["let finance on StudentHub itself through the file gate", D, store, "AND role = $2 AND scope = 'subtree' AND org_id", "AND role = $2 AND org_id", "financeSelf GET"],
  ["skip the page's own gate before an upload", D, http, "if (!await service.allowed(viewer))", "if (false)", "admin upload"],
  ["answer signed-out callers as not found", D, http, "return reply(req, res, 401, \"unauthorized\", \"Sign in\", \"Sign in to see bank result files.\");",
    "return reply(req, res, 404, \"unauthorized\", \"Sign in\", \"Sign in to see bank result files.\");", "signed out"],
  ["accept a post from another site", D, http, "if (post && (!service.origin || !sameOrigin(req, service.origin)))", "if (post && !service.origin)", "a cross-site upload is forbidden"],
  ["accept a POST on a file page", D, http, ": file || read ? \"GET\" :", ": read ? \"GET\" :", "POST /finance/bank-results/"],
  ["accept an apply without a review identity", D, http, "return typeof review === \"string\" && /^[0-9a-f]{64}$/u.test(review) ? review : undefined;",
    "return typeof review === \"string\" ? review : undefined;", "an apply without a review identity"],
];
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 300_000 });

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

const baseline = run();
assert.deepEqual([baseline.error, baseline.signal, baseline.status], [undefined, null, 0], `the unmutated suite passes\n${baseline.stdout}${baseline.stderr}`);
assert.match(baseline.stdout, /^# pass 3$/m);
// Harness check: a fixture that fails in setup (the suite's own lifecycle step expects an outcome it never gets, so
// before() fails its own assertion) fails the named test as a hook failure. That must not count as a kill.
const control = await mutate(suite, ".kind, \"changed\", action);", ".kind, \"refused\", action);", () => run(P));
assert.notEqual(control.status, 0, "the broken fixture fails the run");
assert.match(control.stdout, /failureType: 'hookFailed'/, "the broken fixture is reported as a hook failure");
assert.notEqual(verdict(control, P), "killed", "a setup failure is never counted as a kill");
process.stdout.write(`CONTROL a failing fixture is not counted: ${verdict(control, P).split("\n")[0]}\n`);

for (const [name, pattern, file, from, to, expected] of mutations) {
  const result = await mutate(file, from, to, () => run(pattern));
  const outcome = verdict(result, pattern, expected);
  assert.equal(outcome, "killed", `${name}: not killed (${outcome})\n${result.stdout}${result.stderr}`);
  process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
}
const restored = run();
assert.deepEqual([restored.error, restored.signal, restored.status], [undefined, null, 0], "the restored suite passes");
assert.match(restored.stdout, /^# pass 3$/m, "the restored suite runs all three tests");
process.stdout.write(`${mutations.length}/${mutations.length} bank result files acceptance mutations killed\n`);
