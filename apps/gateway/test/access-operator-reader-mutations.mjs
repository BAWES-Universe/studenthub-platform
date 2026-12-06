// Access lane A-20: read-only admin on the Access pages is routed only for
// those who may open them, offered only to operator admins, same-origin, and
// exact in its fields. Mutants run on a copy.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const root = mkdtempSync(join(process.cwd(), ".operator-reader-mutations-"));
try {
  cpSync("dist", join(root, "dist"), { recursive: true });
  cpSync("packages/db/dist", join(root, "packages/db/dist"), { recursive: true });
  const run = (file, pattern) => spawnSync(process.execPath,
    ["--test", "--experimental-test-isolation=none", "--test-reporter=tap", `--test-name-pattern=^${pattern}`, join(root, `dist/apps/gateway/test/${file}`)],
    { encoding: "utf8", timeout: 60_000 });
  const page = "dist/apps/gateway/src/access/admin-access.js";
  const suite = "access-operator-reader.test.js";
  const mutants = [
    ["leave the reader routes unrouted", page, '|| ((path === "/admin/access/reader-preview"', '|| (false && (path === "/admin/access/reader-preview"', suite, "A20_CONFIRM"],
    ["offer the change to operator staff", page, "manageable: mayManageOperatorReaders(callerGrants, ports.operatorOrgIds),", "manageable: true,", suite, "A20_PAGE"],
    ["offer changes on your own page", page, ': model.isSelf || !readers.manageable ? ""', ': !readers.manageable ? ""', suite, "A20_PAGE"],
    ["offer to give it again while held", page, ': readers.held ? form("revoke", "Review taking it away")', ': false ? form("revoke", "Review taking it away")', suite, "A20_PAGE"],
    ["accept a cross-origin post", page, 'req.resume();\n        write(403, "Access", renderOperatorReaderRefusal("invalid_request", "/admin/access"));\n        return true;', "", suite, "A20_CONFIRM"],
    ["accept extra fields", page, "if (!form || !request || !Object.keys(form).every((key) => allowed.has(key))) {", "if (!form || !request) {", suite, "A20_GUARDS"],
    ["say nothing changed after an unknown outcome", page, 'preview ? renderOperatorReaderRefusal("unavailable", back) : renderUnconfirmed(back)', 'renderOperatorReaderRefusal("unavailable", back)', suite, "A20_GUARDS"],
    ["show a reader event by its scope", page, 'event.role === "operator-reader" ? "Read only" : ', "", suite, "A20_PAGE"],
    ["promise less than it does", page, "It adds no role and lets them change nothing.", "", suite, "A20_CONFIRM"],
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
  console.log(`${mutants.length}/${mutants.length} access A-20 read-only admin page mutations killed`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
