import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { freshRunDirectory } from "../src/run-directory.js";

test("RUN_DIRECTORY_KEEPS_EXISTING a run directory is new and beneath the output, and everything already there survives", async () => {
  const output = mkdtempSync(path.join(tmpdir(), "run-directory-"));
  writeFileSync(path.join(output, "earlier-evidence.json"), "kept");
  mkdirSync(path.join(output, "runner"));
  writeFileSync(path.join(output, "runner", "evidence.json"), "kept too");
  const first = await freshRunDirectory(output), second = await freshRunDirectory(output);
  for (const dir of [first, second]) {
    assert.equal(path.dirname(dir), output, "beneath the output");
    assert.match(path.basename(dir), /^run-[A-Za-z0-9]{6}$/);
    assert.ok(statSync(dir).isDirectory());
    assert.deepEqual(readdirSync(dir), [], "new and empty");
  }
  assert.notEqual(first, second, "each run gets its own directory");
  assert.equal(readFileSync(path.join(output, "earlier-evidence.json"), "utf8"), "kept");
  assert.equal(readFileSync(path.join(output, "runner", "evidence.json"), "utf8"), "kept too");
  assert.deepEqual(readdirSync(output).sort(), ["earlier-evidence.json", path.basename(first), path.basename(second), "runner"].sort());
});

test("RUN_DIRECTORY_CREATES_OUTPUT a missing output is created, and a bad prefix is refused", async () => {
  const output = path.join(mkdtempSync(path.join(tmpdir(), "run-directory-")), "a", "b");
  const dir = await freshRunDirectory(output, "close-control-");
  assert.equal(path.dirname(dir), output);
  await assert.rejects(freshRunDirectory(output, "../escape-"), /bad prefix/);
  await assert.rejects(freshRunDirectory(output, ""), /bad prefix/);
});
