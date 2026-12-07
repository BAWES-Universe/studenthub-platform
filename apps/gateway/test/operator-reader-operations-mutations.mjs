// Access lane A-20, operations page opt-in: a read-only admin reads only that page, only with GET, without the staff
// links, and only when OPERATOR_READER_PAGES switches it on. Mutants run on a copy.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const root = mkdtempSync(join(process.cwd(), ".operator-reader-operations-mutations-"));
try {
  cpSync("dist", join(root, "dist"), { recursive: true });
  cpSync("packages/db/dist", join(root, "packages/db/dist"), { recursive: true });
  const run = (file, pattern) => spawnSync(process.execPath,
    ["--test", "--experimental-test-isolation=none", "--test-reporter=tap", `--test-name-pattern=^${pattern}`, join(root, `dist/apps/gateway/test/${file}`)],
    { encoding: "utf8", timeout: 60_000 });
  const http = "dist/apps/gateway/src/reports/statistics-http.js";
  const wiring = "dist/apps/gateway/src/comms/wiring.js";
  const suite = "operator-reader-operations.test.js";
  const mutants = [
    ["let a read-only admin post", http, 'if (readerOnly && req.method !== "GET")\n        return notFound(req, res);', "", suite, "A20_OPTIN_OPERATIONS"],
    ["show the staff links to a read-only admin", http, "operationsHtml(page, readerOnly)", "operationsHtml(page)", suite, "A20_OPTIN_OPERATIONS"],
    ["wire the reader check while the page is off", wiring, "const readers = readerPages.has(\"operations\") ? new PostgresAccessGrantsStore({ pool }) : undefined;", "const readers = new PostgresAccessGrantsStore({ pool });", suite, "A20_OPTIN_WIRING"],
  ];
  for (const [, , , , file, pattern] of mutants) assert.equal(run(file, pattern).status, 0, `baseline ${pattern}`);
  for (const [name, relative, from, to, testFile, pattern] of mutants) {
    const file = join(root, relative);
    const original = readFileSync(file, "utf8");
    assert.equal(original.split(from).length - 1, 1, `${name}: unique compiled anchor`);
    writeFileSync(file, original.replace(from, to));
    const result = run(testFile, pattern);
    assert.equal(result.status, 1, `${name}: mutant survived\n${result.stdout}${result.stderr}`);
    assert.ok(result.stdout.split("\n").some((line) => line.startsWith("not ok ") && line.includes(pattern)),
      `${name}: ${pattern} did not fail\n${result.stdout}${result.stderr}`);
    assert.ok(result.stdout.includes("ERR_ASSERTION"), `${name}: failure was not an assertion\n${result.stdout}${result.stderr}`);
    writeFileSync(file, original);
    console.log(`KILLED: ${name}`);
  }
  console.log(`${mutants.length}/${mutants.length} access A-20 operations opt-in mutations killed`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
