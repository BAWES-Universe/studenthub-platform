// Access lane A-20, people list opt-in: a read-only admin reads only the list, without person or staff links, and
// only when OPERATOR_READER_PAGES switches it on. Mutants run on a copy.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const root = mkdtempSync(join(process.cwd(), ".operator-reader-people-mutations-"));
try {
  cpSync("dist", join(root, "dist"), { recursive: true });
  cpSync("packages/db/dist", join(root, "packages/db/dist"), { recursive: true });
  const run = (file, pattern) => spawnSync(process.execPath,
    ["--test", "--experimental-test-isolation=none", "--test-reporter=tap", `--test-name-pattern=^${pattern}`, join(root, `dist/apps/gateway/test/${file}`)],
    { encoding: "utf8", timeout: 60_000 });
  const people = "dist/apps/gateway/src/people-directory.js";
  const web = "dist/apps/gateway/src/web-ui.js";
  const suite = "operator-reader-people.test.js";
  const mutants = [
    ["let anyone signed in read the list", people, "if (!readerOnly)", "if (false)", suite, "A20_OPTIN_PEOPLE a read-only admin opens nothing else"],
    ["link person pages for a read-only admin", web, '${reader ? `<th scope="row">${e(r.name', '${false ? `<th scope="row">${e(r.name', suite, "A20_OPTIN_PEOPLE switched on"],
    ["show the staff links to a read-only admin", web, "result.body.active ? { ...result.body.active", '{ orgId: "root", role: "staff" } ? { orgId: "root", role: "staff"', suite, "A20_OPTIN_PEOPLE switched on"],
    ["give a read-only admin the staff row", people, "rows: rows.map(peopleReaderRow)", "rows: rows", suite, "A20_OPTIN_PEOPLE switched on"],
    ["search like staff for a read-only admin", people, "store.page(query, today, { readerSearch: true })", "store.page(query, today)", suite, "A20_OPTIN_PEOPLE switched on"],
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
  console.log(`${mutants.length}/${mutants.length} access A-20 people opt-in mutations killed`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
