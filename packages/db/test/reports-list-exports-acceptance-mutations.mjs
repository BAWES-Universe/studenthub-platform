import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Mutation check for the A-26 list exports acceptance journey (postgres-reports-list-exports-acceptance). Each mutation
// rewrites one built module in place, the named journey test must fail by assertion, and the module is restored before
// the next. This shows the journey would notice each fault; it is not release verification.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the list exports acceptance mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const lists = new URL("../dist/reports/postgres-catalogue-list-store.js", import.meta.url);
const csv = built("packages/exports/src/csv.js");
const service = built("packages/exports/src/exports.js");
const gateway = built("apps/gateway/src/index.js");
const http = built("apps/gateway/src/exports-http.js");
const page = built("apps/gateway/src/reports/list-exports-http.js");
const suite = fileURLToPath(built("packages/db/test/postgres-reports-list-exports-acceptance.test.js"));
const postGuard = 'request.headers["sec-fetch-site"] === "cross-site" || origin !== login.web?.origin || contentType !== "application/x-www-form-urlencoded"';
const mutations = [
  ["leave formulas as they are", "LIST_ACCEPT_NORMAL", csv, "const dangerous = /^[=+\\-@\\t\\r]/;", "const dangerous = /^[+\\-@\\t\\r]/;"],
  ["leave quotes unescaped", "LIST_ACCEPT_NORMAL", csv, "text.replaceAll('\"', '\"\"')", "text"],
  ["list deleted entries", "LIST_ACCEPT_NORMAL", lists, "AND c.status = 'active' ORDER BY", "ORDER BY"],
  ["count everyone with any answer", "LIST_ACCEPT_NORMAL", lists, "WHERE p.${column} = c.id) AS people", "WHERE p.${column} IS NOT NULL) AS people"],
  ["keep the link at exactly 15 minutes", "LIST_ACCEPT_NORMAL", service, "record.expiresAt.getTime() <= this.#now().getTime()", "record.expiresAt.getTime() < this.#now().getTime()"],
  ["let any staff member download another's export", "LIST_ACCEPT_NORMAL", service, "record.requesterPrincipalId !== principalId || ", ""],
  ["skip authorization at download", "LIST_ACCEPT_NORMAL", service, "!await kind.authorize(principalId, record.filters)", "false"],
  ["accept a cross-site export request", "LIST_ACCEPT_NORMAL", gateway, postGuard, postGuard.replace('request.headers["sec-fetch-site"] === "cross-site" || ', "")],
  ["accept an export request from any Origin", "LIST_ACCEPT_NORMAL", gateway, postGuard, postGuard.replace(" || origin !== login.web?.origin", "")],
  ["accept an export request that is not a form", "LIST_ACCEPT_NORMAL", gateway, postGuard, postGuard.replace(' || contentType !== "application/x-www-form-urlencoded"', "")],
  ["accept a query string on a list export", "LIST_ACCEPT_NORMAL", http, "query.keys()].length ? null : {}", "query.keys()].length ? {} : {}"],
  ["give links a longer life", "LIST_ACCEPT_NORMAL", service, "15 * 60 * 1000", "16 * 60 * 1000"],
  ["answer a browser's missed download with JSON", "LIST_ACCEPT_NORMAL", gateway, "if (wantsHtml(request.headers.accept))\n                            return writeNotFound(request, response);", "if (false)\n                            return writeNotFound(request, response);"],
  ["show the Lists page to anyone signed in", "LIST_ACCEPT_DENIED", page, "    if (!staff) {", "    if (!session) {"],
  ["stop auditing refused export requests", "LIST_ACCEPT_DENIED", service, 'await this.#save(principalId, kindId, closed, 0, "refused_authorization", null);', ""],
];
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 180_000 });
assert.equal(run().status, 0, "the unmutated suite passes");
for (const [name, pattern, file, from, to] of mutations) {
  const original = await readFile(file, "utf8");
  assert.equal(original.split(from).length - 1, 1, `mutation binds exactly once: ${name}`);
  try {
    await writeFile(file, original.replace(from, to));
    const result = run(pattern);
    const output = result.stdout + result.stderr;
    assert.notEqual(result.status, 0, `${name}: mutation survived\n${output}`);
    assert.match(output, new RegExp(`not ok \\d+ - ${pattern} `), `${name}: named test did not fail\n${output}`);
    assert.match(output, /AssertionError|ERR_ASSERTION/, `${name}: did not die by assertion\n${output}`);
    process.stdout.write(`KILLED ${name} -> ${pattern}\n`);
  } finally {
    await writeFile(file, original);
  }
}
assert.equal(run().status, 0, "the restored suite passes");
process.stdout.write(`${mutations.length}/${mutations.length} list exports acceptance mutations killed\n`);
