import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Access lane A-20 activation evidence: the two read-page opt-ins on the real gateway over PostgreSQL. Each
// mutation rewrites one built module in place, the named evidence test must fail by assertion, and the module is
// restored before the next.
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the access A-20 read-page evidence mutations");
const built = (path) => new URL(`../../../dist/${path}`, import.meta.url);
const store = new URL("../dist/access/postgres-access-grants-store.js", import.meta.url);
const suite = fileURLToPath(built("packages/db/test/postgres-operator-reader-pages.test.js"));
const mutations = [
  ["count a revoked row as read-only admin", "A20_EVIDENCE_PERSONAS", store,
    "AND r.revoked_at IS NULL)\n          AND NOT EXISTS (SELECT 1 FROM account_pauses p", ")\n          AND NOT EXISTS (SELECT 1 FROM account_pauses p"],
  ["let anyone signed in read the people list", "A20_EVIDENCE_OFF", built("apps/gateway/src/people-directory.js"),
    "if (!readerOnly)", "if (false)"],
  ["link person pages for a read-only admin", "A20_EVIDENCE_FIELDS", built("apps/gateway/src/web-ui.js"),
    '${reader ? `<th scope="row">${e(r.name', '${false ? `<th scope="row">${e(r.name'],
  ["let a read-only admin post to the operations page", "A20_EVIDENCE_ADJACENT", built("apps/gateway/src/reports/statistics-http.js"),
    'if (readerOnly && req.method !== "GET")\n        return notFound(req, res);', ""],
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
process.stdout.write(`${mutations.length}/${mutations.length} access A-20 read-page evidence mutations killed\n`);
