import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Finance bank files (A-19), first slice: the scope, filters and links must be load-bearing. Each mutant rewrites
// the built handler, the named test must fail by assertion, and it is restored.
const handler = new URL("../../../dist/apps/gateway/src/billing/finance-bank-files-http.js", import.meta.url);
const suite = fileURLToPath(new URL("../../../dist/apps/gateway/test/billing-finance-bank-files-http.test.js", import.meta.url));
const mutations = [
  ["accept an unknown query parameter", "FINANCE_BANK_FILES_GATE", 'keys.some((k) => k !== "page" && k !== "stage")', "false"],
  ["accept a write", "FINANCE_BANK_FILES_GATE", 'if (req.method !== "GET") {', "if (false) {"],
  ["answer a path under the page", "FINANCE_BANK_FILES_GATE", "if (path !== FINANCE_BANK_FILES_PATH && !transferId)", "if (false)"],
  ["list every status, not the stage's", "FINANCE_BANK_FILES_LIST", "{ status: STAGE_STATUS[filter.stage], page: filter.page }", "{ page: filter.page }"],
  ["default to another stage", "FINANCE_BANK_FILES_LIST", '(rawStage ?? "waiting")', '(rawStage ?? "sent")'],
  ["count lines as people", "FINANCE_BANK_FILES_LIST", "<td>${t.personCount}</td><td>${t.lineCount}</td>", "<td>${t.lineCount}</td><td>${t.lineCount}</td>"],
  ["print a company name unescaped", "FINANCE_BANK_FILES_LIST", "<td>${esc(t.companyName)}</td>", "<td>${t.companyName}</td>"],
  ["link bank payments to every transfer", "FINANCE_BANK_FILES_LIST", "`${BANK_RESULTS_PATH}/transfers/${id}`", "`${BANK_RESULTS_PATH}`"],
  ["show another transfer's prepared files", "FINANCE_BANK_FILES_PREPARED", "await service.manifests(viewer, transferId, cursor.after)", 'await service.manifests(viewer, "t:nov.1", cursor.after)'],
  ["accept a query on the prepared files", "FINANCE_BANK_FILES_PREPARED", 'keys.length > 1 || keys.some((k) => k !== "after")', "false"],
  ["always read the newest page", "FINANCE_BANK_FILES_PREPARED", "await service.manifests(viewer, transferId, cursor.after)", "await service.manifests(viewer, transferId, undefined)"],
  ["accept any cursor", "FINANCE_BANK_FILES_PREPARED", "return BATCH_ID.test(raw) ? { after: raw } : undefined;", "return { after: raw };"],
  ["show dates in UTC", "FINANCE_BANK_FILES_PREPARED", 'timeZone: "Asia/Kuwait"', 'timeZone: "UTC"'],
  ["hide that a transfer was deleted", "FINANCE_BANK_FILES_PREPARED", "(result.transferDeleted ?", "(false ?"],
  ["offer no older page", "FINANCE_BANK_FILES_PREPARED", "result.next ? `<a href=", "false ? `<a href="],
  ["accept a write on the prepared files", "FINANCE_BANK_FILES_PREPARED", 'if (req.method !== "GET") {', "if (path === FINANCE_BANK_FILES_PATH && req.method !== \"GET\") {"],
  ["show a voided file as live", "FINANCE_BANK_FILES_PREPARED", "const state = m.voided ?", "const state = false ?"],
  ["date the payee freeze by the manifest", "FINANCE_BANK_FILES_PREPARED", "Frozen on ${when(m.payees.frozenAt)}", "Frozen on ${when(m.preparedAt)}"],
  ["give the prepare date as the effective date", "FINANCE_BANK_FILES_PREPARED", "effective ${esc(longDate(m.facts.effectiveDate))}", "effective ${esc(longDate(m.preparedAt.slice(0, 10)))}"],
  ["print a format id unescaped", "FINANCE_BANK_FILES_PREPARED", "${esc(m.facts.formatId)}", "${m.facts.formatId}"],
  ["link every transfer's prepared files to the list", "FINANCE_BANK_FILES_PREPARED", "esc(preparedHref(t.transferId))", "esc(FINANCE_BANK_FILES_PATH)"],
];
const original = await readFile(handler, "utf8");
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 120_000 });
let killed = 0;
try {
  assert.equal(run().status, 0, "the unmutated suite passes");
  for (const [name, pattern, from, to] of mutations) {
    assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${name}`);
    await writeFile(handler, original.replace(from, () => to));
    const result = run(pattern);
    const output = result.stdout + result.stderr;
    assert.equal(result.error, undefined, `${name}: runner error`);
    assert.notEqual(result.status, 0, `${name}: mutation survived\n${output}`);
    assert.match(output, new RegExp(`not ok \\d+ - ${pattern} `), `${name}: named test did not fail\n${output}`);
    assert.doesNotMatch(output, /SyntaxError|ERR_MODULE_NOT_FOUND/, `${name}: infrastructure failure\n${output}`);
    assert.match(output, /AssertionError|ERR_ASSERTION/, `${name}: did not die by assertion\n${output}`);
    killed++;
    process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
    await writeFile(handler, original);
  }
} finally { await writeFile(handler, original); }
assert.equal(run().status, 0, "the restored suite passes");
process.stdout.write(`${killed}/${mutations.length} finance bank file page mutations killed\n`);
