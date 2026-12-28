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
const directory = new URL("../dist/postgres-people-directory-store.js", import.meta.url);
const suite = fileURLToPath(built("packages/db/test/postgres-operator-reader-pages.test.js"));
const mutations = [
  ["count a revoked row as read-only admin", "A20_EVIDENCE_PERSONAS", store,
    "AND r.revoked_at IS NULL)\n          AND NOT EXISTS (SELECT 1 FROM account_pauses p", ")\n          AND NOT EXISTS (SELECT 1 FROM account_pauses p"],
  ["let anyone signed in read the people list", "A20_EVIDENCE_OFF", built("apps/gateway/src/people-directory.js"),
    "if (!readerOnly)", "if (false)"],
  ["link person pages for a read-only admin", "A20_EVIDENCE_FIELDS", built("apps/gateway/src/web-ui.js"),
    '${reader ? `<th scope="row">${e(r.name', '${false ? `<th scope="row">${e(r.name'],
  ["search the reader's full phone", "A20_EVIDENCE_SEARCH", directory, "...classified, phone: null, handle: null,", "...classified, handle: null,"],
  ["search the reader's profile handle", "A20_EVIDENCE_SEARCH", directory, "...classified, phone: null, handle: null,", "...classified, phone: null,"],
  ["search more than the four shown digits", "A20_EVIDENCE_SEARCH", directory, "classified.phoneSuffix?.length === 4 ? classified.phoneSuffix : null", "classified.phoneSuffix"],
  ["find the Universe name behind a written one", "A20_EVIDENCE_SEARCH", directory, "(NOT $15::boolean OR pp.display_name IS NULL)", "(NOT $15::boolean OR true)"],
  ["drop the Arabic name from the name search", "A20_EVIDENCE_SHOWN_NAMES", directory, "||' '||coalesce(pp.arabic_name,'')", ""],
  ["hide the shown Universe name from the reader's search", "A20_EVIDENCE_SHOWN_NAMES", directory, "(NOT $15::boolean OR pp.display_name IS NULL)", "(NOT $15::boolean)"],
  ["give a read-only admin the staff row", "A20_EVIDENCE_FIELDS", built("apps/gateway/src/people-directory.js"), "rows: rows.map(peopleReaderRow)", "rows: rows"],
  ["let a read-only admin post to the operations page", "A20_EVIDENCE_ADJACENT", built("apps/gateway/src/reports/statistics-http.js"),
    'if (readerOnly && req.method !== "GET")\n        return notFound(req, res);', ""],
];
const run = (pattern) => spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
  ...(pattern ? [`--test-name-pattern=^${pattern} `] : []), suite], { encoding: "utf8", timeout: 180_000 });
// A failing whole-suite run prints its own output, so a CI failure names the test that failed.
const whole = (label) => { const r = run(); assert.equal(r.status, 0, `${label}\n${r.stdout}${r.stderr}`); };
whole("the unmutated suite passes");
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
whole("the restored suite passes");
process.stdout.write(`${mutations.length}/${mutations.length} access A-20 read-page evidence mutations killed\n`);
