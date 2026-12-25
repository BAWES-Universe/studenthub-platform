import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { recordedRunDatabase } from "../src/run-database.js";

const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));

test("RUN_DATABASE_RECORD_LIFECYCLE the record appears when the CREATE commits and says whether the run's own drop succeeded", () => {
  const output = path.join(mkdtempSync(path.join(tmpdir(), "run-database-")), "out");
  const dropped = recordedRunDatabase(output, "aa11", {});
  assert.equal(dropped.given, undefined, "without a supervisor the runner names its own database");
  dropped.finish();
  assert.throws(() => readFileSync(dropped.file), /ENOENT/, "no record before the CREATE commits");
  dropped.onCreated("comms_x_run_1_abc");
  assert.deepEqual(Object.keys(read(dropped.file)), ["database", "createdAt"], "the record is written at once, with no drop yet");
  assert.equal(read(dropped.file).database, "comms_x_run_1_abc");
  dropped.markDropped(); dropped.finish();
  assert.equal(read(dropped.file).dropped, true, "marked dropped after the run's own drop");

  const failed = recordedRunDatabase(output, "bb22", {});
  failed.onCreated("comms_x_run_2_def"); failed.finish();
  assert.equal(read(failed.file).dropped, false, "a failed drop leaves the record unmarked");
  assert.deepEqual(readdirSync(output).sort(), ["run-database-aa11.json", "run-database-bb22.json"], "no temporary file is left");
});

test("RUN_DATABASE_RECORD_NEVER_REUSED a record already there is never overwritten, and nothing else is touched", () => {
  const output = mkdtempSync(path.join(tmpdir(), "run-database-"));
  writeFileSync(path.join(output, "run-database-cc33.json"), "earlier");
  writeFileSync(path.join(output, "evidence.json"), "kept");
  const again = recordedRunDatabase(output, "cc33", {});
  assert.throws(() => again.onCreated("comms_x_run_3_ghi"), /EEXIST/);
  // The runner's cleanup still calls finish after the failed CREATE step: the earlier record must survive it.
  again.markDropped(); again.finish();
  assert.equal(readFileSync(path.join(output, "run-database-cc33.json"), "utf8"), "earlier");
  assert.equal(readFileSync(path.join(output, "evidence.json"), "utf8"), "kept");
  assert.throws(() => recordedRunDatabase(output, "../x", {}), /bad tag/);
});

test("RUN_DATABASE_RECORD_SUPERVISED a supervisor's name and ownership evidence pass through first", () => {
  const output = mkdtempSync(path.join(tmpdir(), "run-database-"));
  const owned = path.join(output, "owned");
  const record = recordedRunDatabase(output, "dd44", { COMMS_BROWSER_RUN_DATABASE: "comms_x_run_4_jkl", COMMS_BROWSER_RUN_DATABASE_OWNED: owned });
  assert.equal(record.given, "comms_x_run_4_jkl");
  assert.throws(() => record.onCreated("comms_other"), /not the given one/, "another name is refused before anything is recorded");
  assert.throws(() => readFileSync(record.file), /ENOENT/);
  record.onCreated("comms_x_run_4_jkl");
  assert.equal(readFileSync(owned, "utf8"), "comms_x_run_4_jkl", "the supervisor's evidence");
  assert.equal(read(record.file).database, "comms_x_run_4_jkl", "and the run's own record");
});

test("RUN_DATABASE_RECORD_REPLACED_WHOLE the status is written to a new file and renamed over the record, never in place", () => {
  const output = mkdtempSync(path.join(tmpdir(), "run-database-"));
  const record = recordedRunDatabase(output, "ee55", {});
  record.onCreated("comms_x_run_5_mno");
  const before = statSync(record.file).ino;
  record.finish();
  assert.notEqual(statSync(record.file).ino, before, "a new file took the record's place");
  assert.equal(read(record.file).dropped, false);
  assert.deepEqual(readdirSync(output), ["run-database-ee55.json"], "no temporary file is left");
});
