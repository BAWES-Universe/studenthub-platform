import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import { honourHandedOverDatabases, recordedRunDatabase } from "../src/run-database.js";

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

test("RUN_DATABASE_SETTLE_NEEDS_PROOF a run never records its database dropped without proof, and hands it over otherwise", async () => {
  const output = path.join(mkdtempSync(path.join(tmpdir(), "run-database-")), "out");
  const never = () => new Promise<void>(() => {});
  const later = (ms: number) => () => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const SERVER = "7720037829725451721", OWNER = "ab".repeat(32);
  const asked: Array<string | undefined> = [];
  const settled = async (tag: string, drop: (() => Promise<void>) | undefined, absent: (name: string, server: string | undefined) => Promise<boolean>, waitMs = 200, bind = true, gone: (name: string, server: string | undefined) => Promise<boolean> = async () => true) => {
    const record = recordedRunDatabase(output, tag, {});
    record.onCreated(`comms_x_run_${tag}`);
    if (bind) record.bindServer({ server: SERVER, owner: OWNER });
    if (drop) {
      const step = record.dropStep(drop, gone);
      // The cleanup's own bound ends its wait first; the drop stays in flight.
      await Promise.race([step().catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 20))]);
    }
    const outcome = await record.settle(waitMs, async (name, server) => { asked.push(server); return absent(name, server); });
    return { outcome, saved: read(record.file) };
  };
  const notAsked = async () => { throw new Error("the catalog is not asked once the drop is proved"); };

  const quick = await settled("q1", async () => undefined, notAsked);
  assert.deepEqual([quick.outcome.state, quick.saved.dropped, quick.saved.handoff], ["dropped", true, undefined]);

  const late = await settled("l1", later(80), notAsked);
  assert.deepEqual([late.outcome.state, late.saved.dropped, late.saved.handoff], ["dropped-late", true, undefined], "a drop that ends after the cleanup bound but within the wait is proved");

  const gone = await settled("g1", never, async () => true);
  assert.deepEqual([gone.outcome.state, gone.saved.dropped], ["verified-absent", true], "a stuck drop with the name absent from the catalog is proved");

  const left = await settled("h1", never, async () => false);
  assert.equal(left.outcome.state, "handed-over");
  assert.deepEqual([left.saved.dropped, left.saved.handoff], [false, true], "a database still there is handed over, never marked dropped");
  assert.equal(left.saved.server, SERVER, "the handover names the server bound at creation");
  assert.deepEqual(asked, [SERVER, SERVER], "every catalog check is asked against the server bound at creation");
  assert.match(left.outcome.state === "handed-over" ? left.outcome.reason : "", /the run database drop did not finish within 200 ms; the database still exists/);

  const failing = await settled("f1", async () => { throw new Error("terminating connection"); }, async () => { throw new Error("connection refused"); });
  assert.deepEqual([failing.outcome.state, failing.saved.dropped, failing.saved.handoff], ["handed-over", false, true], "a failed drop and a failed catalog check prove nothing");
  assert.equal(quick.saved.server, SERVER, "the record keeps the server bound at creation");

  // Identity missing: a fixture whose server was never bound hands over with server null, and its catalog check is
  // asked with no server (databaseAbsent then refuses, so a "true" here stands in for a wrong answer it never gives).
  const unbound = await settled("m1", never, async (_name, server) => { if (server === undefined) throw new Error("identity missing"); return true; }, 200, false);
  assert.deepEqual([unbound.outcome.state, unbound.saved.dropped, unbound.saved.handoff, unbound.saved.server], ["handed-over", false, true, null], "without a bound server nothing is proved, and the handover says server null");

  const binding = recordedRunDatabase(output, "b1", {});
  assert.throws(() => binding.bindServer({ server: SERVER, owner: OWNER }), /before the CREATE committed/);
  binding.onCreated("comms_x_run_b1");
  assert.throws(() => binding.bindServer({ server: "not-a-server", owner: OWNER }), /bad server identity/);
  assert.throws(() => binding.bindServer({ server: SERVER, owner: "short" }), /bad owner secret/);
  binding.bindServer({ server: SERVER, owner: OWNER });
  assert.deepEqual([read(binding.file).server, read(binding.file).owner], [SERVER, OWNER], "the server and the creator's secret are written into the record at once");
  assert.throws(() => binding.bindServer({ server: "1", owner: OWNER }), /already bound/, "a bound server can never be changed");

  // The drop in flight finishes while the catalog check is still closing its session: that is proof, not a handover.
  const racing = async (tag: string, answer: (resolve: (value: boolean) => void, reject: (error: Error) => void) => void) => {
    const record = recordedRunDatabase(output, tag, {});
    record.onCreated(`comms_x_run_${tag}`);
    record.bindServer({ server: SERVER, owner: OWNER });
    void record.dropStep(later(60), async () => true)().catch(() => undefined);
    const outcome = await record.settle(20, () => new Promise<boolean>((resolve, reject) => setTimeout(() => answer(resolve, reject), 120)));
    return { outcome, saved: read(record.file) };
  };
  const finishedDuringCheck = await racing("r1", (resolve) => resolve(false));
  assert.deepEqual([finishedDuringCheck.outcome.state, finishedDuringCheck.saved.dropped, finishedDuringCheck.saved.handoff], ["dropped-late", true, undefined], "a drop that finishes during the catalog check is proved");
  const finishedDuringFailedCheck = await racing("r2", (_resolve, reject) => reject(new Error("terminating connection")));
  assert.deepEqual([finishedDuringFailedCheck.outcome.state, finishedDuringFailedCheck.saved.dropped], ["dropped-late", true], "also when the catalog check itself fails");

  // A drop that returns normally is not proof: on an endpoint that moved, the helper's drop by name finds nothing and
  // returns while the run's database survives on its creating server. The check after it must find the name gone there.
  const movedAfter: Array<string | undefined> = [];
  const moved = await settled("v1", async () => undefined, async () => false, 200, true, async (_name, server) => { movedAfter.push(server); return false; });
  assert.deepEqual([moved.outcome.state, moved.saved.dropped, moved.saved.handoff], ["handed-over", false, true], "a drop that returned while the database is still there is not proof");
  assert.match(moved.outcome.state === "handed-over" ? moved.outcome.reason : "", /^the drop returned, but the database is still there on its creating server/);
  assert.deepEqual(movedAfter, [SERVER], "the check after the drop is asked against the creating server");
  const refused = await settled("v2", async () => undefined, async () => false, 200, true, async () => { throw new Error("this connection reaches server 1, not 7720037829725451721"); });
  assert.deepEqual([refused.outcome.state, refused.saved.dropped], ["handed-over", false], "a drop whose check reaches another server is not proof");

  const unstarted = await settled("u1", undefined, async () => false);
  assert.match(unstarted.outcome.state === "handed-over" ? unstarted.outcome.reason : "", /^the drop never started/);

  const none = recordedRunDatabase(output, "n1", {});
  assert.deepEqual(await none.settle(200, notAsked), { state: "none" }, "a run whose CREATE never committed has nothing to settle");
  await assert.rejects(none.settle(0, notAsked), /positive whole number/);
  assert.deepEqual(readdirSync(output).filter((file) => file.endsWith(".tmp")), [], "no temporary file is left");
});

test("RUN_DATABASE_DROP_PRECONDITION the drop's session changes nothing unless the recorded binding holds on it", async () => {
  const output = path.join(mkdtempSync(path.join(tmpdir(), "run-database-")), "out");
  const SERVER = "7720037829725451721", OWNER = "cd".repeat(32);
  const MARK = `comms-browser-run sha256:${createHash("sha256").update(OWNER).digest("hex")}`;
  // A stubbed driver session: it answers the identity and stamp reads, and records every statement it is sent.
  const session = (server: string, mark: string | null | undefined) => {
    const sent: string[] = [];
    return {
      sent,
      query: async (text: string) => {
        sent.push(text);
        if (/system_identifier/.test(text)) return { rows: [{ id: server }], rowCount: 1 };
        if (/shobj_description/.test(text)) return mark === undefined ? { rows: [], rowCount: 0 } : { rows: [{ mark }], rowCount: 1 };
        throw new Error(`unexpected statement: ${text}`);
      },
    };
  };
  const mutates = (sent: string[]) => sent.filter((text) => /pg_terminate_backend|DROP DATABASE/.test(text));
  const bound = (tag: string, bind = true) => {
    const record = recordedRunDatabase(output, tag, {});
    record.onCreated(`comms_x_run_${tag}`);
    if (bind) record.bindServer({ server: SERVER, owner: OWNER });
    return record;
  };

  const ok = session(SERVER, MARK);
  await bound("p1").beforeDrop(ok as never);
  assert.deepEqual(mutates(ok.sent), [], "the precondition itself only reads");
  const gone = session(SERVER, undefined);
  await bound("p2").beforeDrop(gone as never); // already gone on its creating server: the drop may go ahead (IF EXISTS)

  const missing = session(SERVER, MARK);
  await assert.rejects(bound("p3", false).beforeDrop(missing as never), /binding is missing/);
  assert.deepEqual(missing.sent, [], "with no binding the session is sent nothing at all");
  const moved = session("1", MARK);
  await assert.rejects(bound("p4").beforeDrop(moved as never), /reaches server 1, not 7720037829725451721/);
  assert.equal(moved.sent.length, 1, "on another server only the identity is read");
  const forged = session(SERVER, "comms-browser-run sha256:" + "0".repeat(64));
  await assert.rejects(bound("p5").beforeDrop(forged as never), /creator stamp/);
  const unstamped = session(SERVER, null);
  await assert.rejects(bound("p6").beforeDrop(unstamped as never), /creator stamp/);
  for (const s of [missing, moved, forged, unstamped]) assert.deepEqual(mutates(s.sent), [], "a failed precondition never ends a backend or drops");

  // Before the CREATE committed there is nothing of the run's to guard.
  await recordedRunDatabase(output, "p7", {}).beforeDrop(session(SERVER, MARK) as never);
});

test("RUN_DATABASE_INTENT the intent is published before the CREATE, only once, and the commit replaces it", () => {
  const output = path.join(mkdtempSync(path.join(tmpdir(), "run-database-")), "out");
  const record = recordedRunDatabase(output, "i1", {});
  record.hooks.beforeCreate("comms_x_run_i1");
  const pendingRecord = JSON.parse(readFileSync(record.file, "utf8"));
  assert.deepEqual([pendingRecord.database, pendingRecord.pending], ["comms_x_run_i1", true], "a pending record names the database before the CREATE");
  assert.throws(() => record.intent("comms_x_run_i1"), /already published/);
  assert.throws(() => record.onCreated("comms_x_run_other"), /not the intended one/);
  record.onCreated("comms_x_run_i1");
  const committed = JSON.parse(readFileSync(record.file, "utf8"));
  assert.equal(committed.pending, undefined, "the commit replaces the intent");
  assert.equal(committed.database, "comms_x_run_i1");

  // A file of that name already there (another writer): the intent fails, so the CREATE is never sent.
  const taken = recordedRunDatabase(output, "i1", {});
  assert.throws(() => taken.intent("comms_x_run_i1b"), /EEXIST/);
  assert.equal(JSON.parse(readFileSync(record.file, "utf8")).database, "comms_x_run_i1", "and that file is left alone");
});

test("RUN_DATABASE_PENDING_NEVER_HONOURED a pending intent is evidence only: recovery never drops on it", async () => {
  const output = path.join(mkdtempSync(path.join(tmpdir(), "run-database-")), "out");
  const record = recordedRunDatabase(output, "i2", {});
  record.intent("comms_x_run_i2");
  // No server is reached: a pending record is skipped before any connection (an unroutable base would throw otherwise).
  assert.deepEqual(await honourHandedOverDatabases(output, "postgres://u:p@127.0.0.1:1/db", "comms_x_"), []);
  assert.equal(JSON.parse(readFileSync(record.file, "utf8")).pending, true, "the pending record is left as it is");
});

test("RUN_DATABASE_UNRESOLVED a published intent with no committed record settles as unresolved, never none, and drops nothing", async () => {
  const output = path.join(mkdtempSync(path.join(tmpdir(), "run-database-")), "out");
  const record = recordedRunDatabase(output, "u1", {});
  record.intent("comms_x_run_u1");
  let asked = 0;
  const settled = await record.settle(100, async () => { asked++; return true; });
  assert.deepEqual(settled, { state: "unresolved", database: "comms_x_run_u1", reason: "the CREATE's outcome is unknown; its pending record is left for investigation" });
  assert.equal(asked, 0, "the catalog is not asked: an absence would prove nothing");
  assert.equal(JSON.parse(readFileSync(record.file, "utf8")).pending, true, "the pending record stays as evidence");
  assert.deepEqual(await recordedRunDatabase(output, "u2", {}).settle(100, async () => true), { state: "none" }, "with no intent there is nothing to report");
});

test("RUN_DATABASE_PENDING_CLEANUP_REFUSED the cleanup path before settlement issues no termination and no DROP for a pending intent", async () => {
  const output = path.join(mkdtempSync(path.join(tmpdir(), "run-database-")), "out");
  const record = recordedRunDatabase(output, "q1", {});
  // The CREATE was sent (intent published) and its outcome is unknown: no committed record, no binding.
  record.hooks.beforeCreate("comms_x_run_q1");
  const sent: string[] = [];
  const session = { query: async (text: string) => { sent.push(text); return { rows: [{ id: "7720037829725451721" }], rowCount: 1 }; } };
  // A mocked helper drop in the helper's own order: the precondition on its admin session, then terminate and DROP.
  const drop = async () => {
    await record.hooks.beforeDrop(session as never);
    await session.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'comms_x_run_q1'");
    await session.query(`DROP DATABASE IF EXISTS "comms_x_run_q1"`);
  };
  let asked = 0;
  const step = record.dropStep(drop, async () => { asked++; return true; });
  await assert.rejects(step(), /unknown outcome and no bound ownership record, so nothing is dropped/);
  assert.deepEqual(sent, [], "the session is sent nothing: no identity read, no termination, no DROP");
  assert.equal(asked, 0, "and no catalog check counts as proof");
  assert.deepEqual(await record.settle(100, async () => true), { state: "unresolved", database: "comms_x_run_q1", reason: "the CREATE's outcome is unknown; its pending record is left for investigation" });
  assert.equal(JSON.parse(readFileSync(record.file, "utf8")).pending, true, "the pending record stays");

  // Positive control: with no intent published, the same path may go ahead (nothing of the run's to guard).
  const none = recordedRunDatabase(output, "q2", {});
  const sentNone: string[] = [];
  await none.hooks.beforeDrop({ query: async (text: string) => { sentNone.push(text); return { rows: [], rowCount: 0 }; } } as never);
  assert.deepEqual(sentNone, []);
});
