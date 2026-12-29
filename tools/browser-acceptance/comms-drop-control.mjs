/**
 * Control for a direct run's database drop: a run started directly (no supervisor naming its database) must never
 * report its database gone without proof, and must hand it over by exact name when it cannot prove the drop.
 *
 * For each runner named (default list-exports), three direct runs share one output folder, each a child under a
 * deadline with the preload controls/run-drop-delayed.mjs where it applies:
 *   1. slow: the run's DROP DATABASE is sent 3 s late, past the 1 s cleanup bound but within the 30 s settle wait. The
 *      run exits 1 (its drop step ran past the bound), its evidence says `runDatabase: "dropped-late"`, its record says
 *      `dropped: true`, and the database is gone.
 *   2. hang: the run's DROP DATABASE is never sent, and the settle wait is 3 s. The run exits 1 with the cleanup failure
 *      "the run database <name> is not proved dropped", its evidence says `runDatabase: "handed-over"`, and its record
 *      says `handoff: true`, `dropped: false` and the server identity read on the fixture's own connection at creation.
 *      The database really is still there.
 *   3. moved (identity changed between phases), on the ordinary cleanup path with nothing held back: every later
 *      maintenance connection reaches "another server" whose catalog says the database is gone. The drop's own session
 *      rechecks the binding before it changes anything, so the run must issue no backend termination and no DROP for
 *      its fixture (from a query log), hand it over, and leave it really still there.
 *   Then three decoys, real databases of the runner's prefix: one handed over on another server (identity changed), one
 *   with no server (identity missing), one whose secret does not hash to its stamp (no proof of creation). The catalog
 *   check refuses a missing or changed identity outright.
 *   4. honour: the same runner, run again directly into the same folder, passes. It honours exactly the two handed-over
 *      databases: each is dropped on a connection that first rechecked the server identity (from a query log), each is
 *      gone, and each record says `dropped: true`. Nothing at all is run against the decoys, which stay as they were.
 * The control owns what a child can strand. Every process of a run carries COMMS_DROP_CONTROL_RUN with this control's
 * token, and is found by it in /proc and killed. Databases are dropped only by the exact names in the runs' own records
 * (written with an exclusive create the moment each CREATE commits), never by prefix. Nothing in the output folder is
 * removed. A SIGINT or SIGTERM to the control stops the run it is running through the same cleanup (its processes, then
 * the recorded databases), and it exits 130 or 143, or 1 if that cleanup failed. Synthetic control only, not release
 * verification.
 *
 * Env: as the runners, plus COMMS_DROP_CONTROL_ARTIFACTS (default artifacts/comms-drop-control).
 * Usage: node tools/browser-acceptance/comms-drop-control.mjs [list-exports|error-pages|...]
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";

const RUNNERS = {
  admin: { artifacts: "COMMS_BROWSER_ARTIFACTS", prefix: "comms_browser_" },
  feed: { artifacts: "COMMS_FEED_BROWSER_ARTIFACTS", prefix: "comms_feed_browser_" },
  platform: { artifacts: "COMMS_PLATFORM_BROWSER_ARTIFACTS", prefix: "comms_platform_browser_" },
  "id-cards": { artifacts: "COMMS_ID_CARDS_BROWSER_ARTIFACTS", prefix: "comms_id_cards_browser_" },
  "list-exports": { artifacts: "COMMS_LIST_EXPORTS_BROWSER_ARTIFACTS", prefix: "comms_lists_browser_" },
  "self-edit": { artifacts: "COMMS_SELF_EDIT_BROWSER_ARTIFACTS", prefix: "comms_selfedit_browser_" },
  "error-pages": { artifacts: "COMMS_ERROR_PAGES_BROWSER_ARTIFACTS", prefix: "comms_errpages_browser_" },
  background: { artifacts: "COMMS_BACKGROUND_BROWSER_ARTIFACTS", prefix: "comms_bg_browser_" },
  "civil-id": { artifacts: "COMMS_CIVIL_ID_BROWSER_ARTIFACTS", prefix: "comms_civilid_browser_" },
  "arabic-profile": { artifacts: "COMMS_ARABIC_PROFILE_BROWSER_ARTIFACTS", prefix: "comms_arabic_browser_" },
};
const chosen = process.argv.slice(2).length ? process.argv.slice(2) : ["list-exports"];
for (const name of chosen) assert.ok(Object.hasOwn(RUNNERS, name), `unknown runner ${name}`);
const DEADLINE_MS = 600_000;
// A check of the control itself: COMMS_DROP_CONTROL_SIGNAL_AT=decoy-connect makes it send itself a SIGTERM the moment
// the first decoy's connection opens, to prove a signal there leaves nothing behind. COMMS_DROP_CONTROL_SIGNAL_AT=
// probe-created sends it right after the teardown probe's first CREATE commits, before its stamp is set.
let SIGNAL_AT = process.env.COMMS_DROP_CONTROL_SIGNAL_AT;
assert.ok(SIGNAL_AT === undefined || SIGNAL_AT === "decoy-connect" || SIGNAL_AT === "probe-created", "COMMS_DROP_CONTROL_SIGNAL_AT is decoy-connect or probe-created");

const root = process.cwd();
const output = path.resolve(process.env.COMMS_DROP_CONTROL_ARTIFACTS || "artifacts/comms-drop-control");
const base = process.env.COMMS_BROWSER_DATABASE_URL || process.env.DATABASE_URL;
const load = (file) => import(pathToFileURL(path.join(root, file)).href);
const { assertLoopbackDatabase } = await load("dist/tools/browser-acceptance/src/loopback-database.js");
assertLoopbackDatabase(base);
const { freshRunDirectory } = await load("dist/tools/browser-acceptance/src/run-directory.js");
const { databaseAbsent, serverIdentity } = await load("dist/tools/browser-acceptance/src/run-database.js");
const { onceCleanup, superviseRun, cleanupFailed, describeCleanup } = await load("dist/tools/browser-acceptance/src/supervised-run.js");
const run = await freshRunDirectory(output);
const preload = pathToFileURL(path.join(root, "tools/browser-acceptance/controls/run-drop-delayed.mjs")).href;
const token = randomBytes(8).toString("hex");

// Every process of this control's runs, Chromium included (Playwright starts it in a process group of its own).
const runProcesses = () => {
  const needle = `\0COMMS_DROP_CONTROL_RUN=${token}\0`;
  const found = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
    let environ, stat;
    try { environ = readFileSync(`/proc/${entry}/environ`, "latin1"); stat = readFileSync(`/proc/${entry}/stat`, "utf8"); } catch { continue; }
    const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
    if (state !== "Z" && state !== "X" && `\0${environ}`.includes(needle)) found.push(Number(entry));
  }
  return found;
};
const reap = async () => {
  for (const deadline = Date.now() + 10_000; ;) {
    const left = runProcesses();
    if (!left.length) return;
    if (Date.now() > deadline) throw new Error(`processes of the control still alive after SIGKILL: ${left.join(", ")}`);
    for (const pid of left) { try { process.kill(pid, "SIGKILL"); } catch (error) { if (error?.code !== "ESRCH") throw error; } }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};
// The runs' own records in a folder: exact names, each written by its run the moment its CREATE committed.
const records = (folder, prefix) => {
  let files = [];
  try { files = readdirSync(folder).filter((file) => /^run-database-[A-Za-z0-9-]{1,40}\.json$/.test(file)).sort(); } catch { return []; }
  return files.map((file) => ({ file, ...JSON.parse(readFileSync(path.join(folder, file), "utf8")) }))
    .filter((record) => typeof record.database === "string" && record.database.startsWith(`${prefix}run_`));
};
// The databases this control may drop, kept in memory and never read back from a folder: the decoys it created itself,
// and the runs' databases it verified as theirs (adopt). A record in the artifacts folder is only a lead: nothing is
// dropped because a file names it.
// name -> the stamp the database must carry when it is dropped (`null`: created by this control before its stamp was set).
const owned = new Map();
const decoyFiles = new Set(); // the control's own decoy records, which adopt never treats as a run's
const createdEver = new Set(); // every database this control's own CREATE committed, for the signal self-checks
const uncertain = new Set(); // CREATEs of this control that failed with an unknown outcome: always reported, never dropped
let realServer;
const markOf = (secret) => `comms-browser-run sha256:${createHash("sha256").update(secret).digest("hex")}`;
const maintenanceClient = () => {
  const maintenance = new URL(base); maintenance.pathname = "/postgres";
  const client = new pg.Client({ connectionString: maintenance.toString(), connectionTimeoutMillis: 10_000, query_timeout: 30_000 });
  client.on("error", () => undefined);
  return client;
};
// A verified drop: on one session, the server identity is rechecked and the database's stamp compared with the one
// expected, and only then are its backends ended and it dropped, and its absence checked on that same session.
// `expected` null accepts only a database this control created itself whose stamp was not set yet (no comment at all).
const verifiedDrop = async (database, expected) => {
  realServer ??= await serverIdentity(base);
  const client = maintenanceClient();
  await client.connect();
  try {
    const { rows: [identity] } = await client.query("SELECT system_identifier::text AS id FROM pg_control_system()");
    if (identity?.id !== realServer) throw new Error(`dropping ${database}: the session reaches server ${identity?.id}, not ${realServer}`);
    const { rows: [stamp] } = await client.query("SELECT shobj_description(oid, 'pg_database') AS mark FROM pg_database WHERE datname = $1", [database]);
    if (!stamp) return; // already gone on this server
    if (stamp.mark !== expected) throw new Error(`dropping ${database}: its stamp is not the one this control holds, so it is left in place`);
    await client.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()", [database]);
    await client.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    if ((await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [database])).rowCount) throw new Error(`dropping ${database}: it still exists after the drop`);
  } finally { await client.end().catch(() => undefined); }
};
// Verifies the runs' records in `folder`: a record whose database exists on the server this control runs against
// (identity rechecked on the same session) and carries the stamp that the record's secret hashes to was created by a
// run of this control, so it joins `owned`. Anything else (pending, unbound, another server, another stamp) is left.
const adopt = async (folder, prefix) => {
  const leads = records(folder, prefix).filter((record) => !decoyFiles.has(record.file) && !owned.has(record.database));
  if (!leads.length) return;
  realServer ??= await serverIdentity(base);
  const client = maintenanceClient();
  await client.connect();
  try {
    for (const record of leads) {
      if (record.pending === true || record.server !== realServer || typeof record.owner !== "string" || !/^[0-9a-f]{64}$/.test(record.owner)) continue;
      const { rows: [identity] } = await client.query("SELECT system_identifier::text AS id FROM pg_control_system()");
      if (identity?.id !== realServer) throw new Error(`adopting run databases: the session reaches server ${identity?.id}, not ${realServer}`);
      const { rows: [stamp] } = await client.query("SELECT shobj_description(oid, 'pg_database') AS mark FROM pg_database WHERE datname = $1", [record.database]);
      if (stamp?.mark === markOf(record.owner)) owned.set(record.database, stamp.mark);
    }
  } finally { await client.end().catch(() => undefined); }
};
const cleanupFor = (folder, prefix) => onceCleanup({
  processes: reap,
  database: async () => {
    // Every decoy setup still running settles first (each is bounded by its client's timeouts), so its database is
    // in `owned` (or `uncertain`) before anything is dropped.
    await Promise.allSettled([...decoysInFlight]);
    let adoptFailure;
    try { await adopt(folder, prefix); } catch (error) { adoptFailure = error; }
    const dropFailures = [];
    for (const [database, expected] of owned) {
      try { await verifiedDrop(database, expected); } catch (error) { dropFailures.push(String(error?.message ?? error).split("\n")[0]); }
    }
    if (adoptFailure) throw adoptFailure;
    if (dropFailures.length) throw new Error(dropFailures.join("; "));
    // A database a record names that is not proved this control's is reported, never dropped: a run killed while its
    // CREATE was pending leaves a pending record, and that database's ownership is unresolved.
    realServer ??= await serverIdentity(base);
    // A pending intent, and a CREATE of this control with an unknown outcome, stay unresolved whatever the catalog says:
    // a CREATE still running on the server can commit after any catalog check, so its absence now proves nothing.
    const unresolved = [];
    const leads = records(folder, prefix);
    const pendingNames = new Set(leads.filter((record) => record.pending === true).map((record) => record.database));
    for (const database of new Set([...leads.map((record) => record.database), ...uncertain])) {
      if (owned.has(database)) continue;
      if (pendingNames.has(database) || uncertain.has(database) || !(await databaseAbsent(base, database, realServer))) unresolved.push(database);
    }
    if (unresolved.length) throw new Error(`unresolved ownership, left in place for investigation: ${unresolved.join(", ")}`);
  },
}, 60_000);

// A SIGINT or SIGTERM stops the current run through its cleanup, as in comms-close-control.mjs; nothing new starts.
let current, stopping = false;
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  // process.on, not once: a second SIGINT or SIGTERM while the cleanup runs is ignored instead of falling through to
  // Node's default, which would kill the control before the cleanup finishes.
  process.on(signal, () => {
    if (stopping) { process.stdout.write(`Comms drop control: ${signal} again, still cleaning up\n`); return; }
    stopping = true;
    process.stdout.write(`Comms drop control: ${signal}, stopping\n`);
    (current ? current() : Promise.resolve({ processes: "ok", database: "ok" })).then(async (report) => {
      process.stdout.write(`Comms drop control: cleanup after ${signal}: ${describeCleanup(report)}\n`);
      // Under a signal self-check, also prove it: every database this control created is gone before it exits.
      if (process.env.COMMS_DROP_CONTROL_SIGNAL_AT && createdEver.size) {
        realServer ??= await serverIdentity(base);
        const left = [];
        for (const database of createdEver) if (!(await databaseAbsent(base, database, realServer))) left.push(database);
        if (left.length) { process.stdout.write(`Comms drop control: left behind after ${signal}: ${left.join(", ")}\n`); process.exit(1); }
      }
      process.exit(cleanupFailed(report) ? 1 : code);
    });
  });
}
const stopped = () => new Promise(() => {});
// A real database of the runner's prefix, created by this control, with a handover record that names another server
// (`server: "1"`) or no server at all (`undefined`).
// Decoy setups in flight: the cleanup waits for every one to settle before it reads the records, and no new one starts
// once stopping is set, so a database a setup creates is always among the records the cleanup drops.
const decoysInFlight = new Set();
const stoppingNow = () => new Error("stopping: no new decoy is set up");
// A real database of the runner's prefix, created by this control and stamped with the hash of a secret, as a run
// stamps its own (run-database.ts). Its handover record varies one thing at a time: `server` ("1" for another server,
// undefined for none) and `owner` (the stamp's own secret, or "forged": a secret that does not hash to the stamp).
const decoy = (folder, prefix, server, owner = "own") => {
  if (stopping) return Promise.reject(stoppingNow());
  const setup = (async () => {
    const database = `${prefix}run_decoy_${randomBytes(6).toString("hex")}`;
    const secret = randomBytes(32).toString("hex"), recorded = owner === "own" ? secret : randomBytes(32).toString("hex");
    const record = { database, createdAt: new Date().toISOString(), dropped: false, handoff: true, ...(server === undefined ? {} : { server }), owner: recorded };
    const file = `run-database-decoy${randomBytes(4).toString("hex")}.json`;
    writeFileSync(path.join(folder, file), JSON.stringify(record) + "\n", { flag: "wx" }); // a decoy lead, never adopted
    decoyFiles.add(file);
    const maintenance = new URL(base); maintenance.pathname = "/postgres";
    const client = new pg.Client({ connectionString: maintenance.toString(), connectionTimeoutMillis: 10_000, query_timeout: 30_000 });
    client.on("error", () => undefined);
    try {
      await client.connect();
      if (SIGNAL_AT === "decoy-connect") { SIGNAL_AT = undefined; process.kill(process.pid, "SIGTERM"); for (let i = 0; i < 200 && !stopping; i++) await new Promise((resolve) => setTimeout(resolve, 10)); }
      if (stopping) { // a signal during the connect: create nothing
        process.stdout.write(`Comms drop control: decoy setup stopped before its CREATE (${database})\n`);
        throw stoppingNow();
      }
      try { await client.query(`CREATE DATABASE "${database}"`); } catch (error) { if (error?.code !== "42P04") uncertain.add(database); throw error; }
      createdEver.add(database);
      owned.set(database, null); // created by this control: its own, so its cleanup drops it (no stamp yet)
      await client.query(`COMMENT ON DATABASE "${database}" IS 'comms-browser-run sha256:${createHash("sha256").update(secret).digest("hex")}'`);
      owned.set(database, markOf(secret)); // from now on it must carry its stamp to be dropped
    } finally { await client.end().catch(() => undefined); }
    return { database, file, text: readFileSync(path.join(folder, file), "utf8") };
  })();
  decoysInFlight.add(setup);
  return setup.finally(() => decoysInFlight.delete(setup));
};

const direct = async (name, folder, extra, preloaded) => {
  if (stopping) await stopped();
  const { artifacts } = RUNNERS[name];
  const env = { ...process.env, ...extra, [artifacts]: folder, COMMS_DROP_CONTROL_RUN: token, COMMS_BROWSER_DATABASE_URL: base };
  for (const key of ["DATABASE_URL", "COMMS_BROWSER_RUN_DATABASE", "COMMS_BROWSER_RUN_DATABASE_OWNED"]) delete env[key]; // a direct run
  const child = spawn(process.execPath, [...(preloaded ? ["--import", preload] : []), `tools/browser-acceptance/comms-${name}.mjs`], { cwd: root, stdio: ["ignore", "pipe", "pipe"], detached: true, env });
  let log = "";
  child.stdout.on("data", (chunk) => { log += chunk; });
  child.stderr.on("data", (chunk) => { log += chunk; });
  const closed = new Promise((resolve, reject) => { child.on("error", reject); child.on("close", resolve); });
  let end;
  // Whatever happens to the run, the control then verifies which databases its records name are really the run's.
  try { end = await superviseRun(closed, DEADLINE_MS, async () => { await reap(); return { processes: "ok", database: "left to the control's cleanup" }; }); }
  finally { await adopt(folder, RUNNERS[name].prefix); }
  assert.equal(end.kind, "exited", `${name}: the direct run finished within ${DEADLINE_MS} ms`);
  assert.deepEqual(runProcesses(), [], `${name}: no process of the run is left once it exits`);
  return { status: end.status, log, evidence: JSON.parse(await readFile(path.join(folder, "evidence.json"), "utf8")) };
};

const control = async (name) => {
  const { prefix } = RUNNERS[name];
  const folder = path.join(run, name);
  await mkdir(folder);
  const cleanup = cleanupFor(folder, prefix);
  current = cleanup;
  let failure;
  try {
    const held = { CONTROL_DROP_MATCH: `${prefix}run_`, COMMS_BROWSER_CLEANUP_BOUND_MS: "1000" };
    // 1. slow: the drop finishes after the bound; the run waits for it and proves it.
    const slow = await direct(name, folder, { ...held, CONTROL_DROP_MODE: "slow", CONTROL_DROP_DELAY_MS: "3000", COMMS_BROWSER_DROP_SETTLE_MS: "30000" }, true);
    assert.equal(slow.status, 1, `${name}: the slow-drop run exits 1\n${slow.log}`);
    assert.equal(slow.evidence.runDatabase, "dropped-late", `${name}: the slow drop is proved after the bound`);
    assert.match(slow.evidence.cleanupFailure ?? "", /^cleanup step \d+ did not finish within 1 s$/, `${name}: the late drop step is the cleanup failure`);
    const [first] = records(folder, prefix);
    assert.equal(first?.dropped, true, `${name}: the slow run's record says dropped`);
    assert.equal(first.handoff, undefined, `${name}: nothing is handed over`);
    assert.equal(await databaseAbsent(base, first.database, first.server), true, `${name}: the slow run's database is gone`);

    // 2. hang: the drop is never sent; the run hands its database over by exact name and never says it is gone.
    const real = await serverIdentity(base);
    const handOver = async (label, extra) => {
      const result = await direct(name, folder, { ...held, COMMS_BROWSER_DROP_SETTLE_MS: "3000", ...extra }, true);
      assert.equal(result.status, 1, `${name}: the ${label} run exits 1\n${result.log}`);
      assert.equal(result.evidence.runDatabase, "handed-over", `${name}: the ${label} run hands its database over`);
      const database = /^the run database ([a-z0-9_]+) is not proved dropped \(/.exec(result.evidence.cleanupFailure ?? "")?.[1];
      assert.ok(database, `${name}: the ${label} run's cleanup failure names the database: ${result.evidence.cleanupFailure}`);
      const handed = records(folder, prefix).find((record) => record.database === database);
      assert.deepEqual([handed?.dropped, handed?.handoff], [false, true], `${name}: the ${label} record hands it over and does not say dropped`);
      assert.equal(handed.server, real, `${name}: the ${label} record names the server bound on the fixture's own connection at creation`);
      assert.equal(await databaseAbsent(base, database, real), false, `${name}: the ${label} database really is still there`);
      return { database, result };
    };
    const hung = await handOver("hung-drop", { CONTROL_DROP_MODE: "hang" });

    // 3. moved: identity changed between phases, on the normal cleanup path (nothing held back). After the fixture is
    // created, every maintenance connection reaches "another server": the helper's ordinary drop by name returns normally
    // there, and the catalog says the name is gone. Taking either as proof would leave the real fixture behind; the run
    // must recheck the creating server and hand its database over instead.
    const movedQueries = path.join(run, `${name}-moved-queries.jsonl`);
    const moved = await handOver("moved-endpoint", { CONTROL_OTHER_SERVER: "1", CONTROL_QUERY_LOG: movedQueries });
    // The precondition held the mutation back: the drop's own session checked the identity, and no backend was ended and
    // nothing dropped for the fixture, on any connection of that run.
    const movedLog = readFileSync(movedQueries, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(movedLog.some((entry) => /system_identifier/.test(entry.sql) && entry.database === "postgres"), `${name}: the moved run's drop session read the server identity`);
    assert.deepEqual(movedLog.filter((entry) => !/system_identifier/.test(entry.sql) && (entry.sql.includes(moved.database) || entry.values.includes(moved.database))), [], `${name}: the moved run never ended a backend of, or dropped, its fixture`);
    assert.match(moved.result.evidence.cleanupFailure, /reaches server 1, not [0-9]+, where the run database was created/, `${name}: the moved run says the catalog check reached another server`);

    // Identity missing or changed on the record: decoys that only a person may resolve.
    const changed = await decoy(folder, prefix, "1");
    const missing = await decoy(folder, prefix, undefined);
    // Proof of creation missing: this server, but a secret that does not hash to the database's stamp.
    const forged = await decoy(folder, prefix, real, "forged");
    // The catalog check itself refuses without the creating server, or on another one.
    await assert.rejects(databaseAbsent(base, missing.database, undefined), /server identity is missing/, `${name}: no identity, no proof`);
    await assert.rejects(databaseAbsent(base, missing.database, "1"), /reaches server [0-9]+, not 1/, `${name}: another identity, no proof`);

    // 4. honour: the next direct run into the same folder drops exactly the two handed-over databases, each on a
    // connection that first rechecked the server, and leaves the decoys alone.
    const queries = path.join(run, `${name}-honour-queries.jsonl`);
    const honour = await direct(name, folder, { CONTROL_DROP_MATCH: `${prefix}run_`, CONTROL_QUERY_LOG: queries }, true);
    assert.equal(honour.status, 0, `${name}: the next direct run passes\n${honour.log.slice(-2000)}`);
    assert.deepEqual([...(honour.evidence.honouredHandoffs ?? [])].sort(), [hung.database, moved.database].sort(), `${name}: the next run honours exactly the handed-over names`);
    assert.equal(honour.evidence.runDatabase, "dropped", `${name}: the next run proves its own drop`);
    const log = readFileSync(queries, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    for (const database of [hung.database, moved.database]) {
      const drop = log.findIndex((entry) => entry.sql.startsWith(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`));
      assert.ok(drop >= 0, `${name}: ${database} was dropped by the honouring run`);
      const client = log[drop].client;
      const check = log.findIndex((entry) => entry.client === client && /system_identifier/.test(entry.sql));
      assert.ok(check >= 0 && check < drop, `${name}: the connection that dropped ${database} rechecked the server first`);
      assert.equal(log.filter((entry) => entry.client === client && entry.sql.startsWith("DROP DATABASE")).length, 1, `${name}: one connection per honoured drop`);
      assert.equal(await databaseAbsent(base, database, real), true, `${name}: ${database} is gone`);
    }
    for (const kept of [changed, missing, forged]) {
      assert.equal(log.some((entry) => entry.sql.includes(kept.database) || entry.values.includes(kept.database)), false, `${name}: nothing was run against the decoy ${kept.database}`);
      assert.equal(await databaseAbsent(base, kept.database, real), false, `${name}: the decoy ${kept.database} is left in place`);
      assert.equal(readFileSync(path.join(folder, kept.file), "utf8"), kept.text, `${name}: the decoy's record is untouched`);
    }
    const after = records(folder, prefix).filter((record) => ![changed, missing, forged].some((kept) => kept.database === record.database));
    assert.equal(after.length, 4, `${name}: four records, one per run`);
    assert.deepEqual(after.map((record) => record.dropped), [true, true, true, true], `${name}: every run's record now says dropped`);
    for (const record of after) assert.equal(await databaseAbsent(base, record.database, real), true, `${name}: ${record.database} is gone`);

    // 5. teardown: the control's cleanup drops only what it created or verified, never a name because a record says so.
    // In a folder of its own, two real databases the control did not adopt: one with a record bound to this server whose
    // secret does not hash to its stamp, and one with only a pending intent (a run killed while its CREATE was pending).
    // The cleanup must leave both in place and report their ownership as unresolved. A third record is a pending intent
    // whose database is absent right now: a CREATE still in flight could commit later, so it is reported too.
    const probe = path.join(run, `${name}-teardown`);
    await mkdir(probe);
    // The probe's own creations, kept apart from `owned` (the cleanup under test must not see them as the control's):
    // name -> stamp once set (null before). A signal during the probe runs the probe's cleanup first: it waits for the
    // setup to settle, and drops exactly its confirmed creations with a verified drop.
    const planted = new Map(), plantedUncertain = new Set();
    let probeCleaned;
    const probeCleanup = () => (probeCleaned ??= (async () => {
      await Promise.allSettled([probeSetup]);
      const problems = [];
      for (const [database, expected] of planted) {
        try { await verifiedDrop(database, expected); } catch (error) { problems.push(String(error?.message ?? error).split("\n")[0]); }
      }
      for (const database of plantedUncertain) problems.push(`the probe's CREATE of ${database} has an unknown outcome`);
      return problems;
    })()); // once: the signal cleanup and the probe's own finally share it
    const outer = current;
    current = async () => {
      const problems = await probeCleanup();
      const report = await outer();
      return problems.length ? { ...report, database: report.database === "ok" ? problems.join("; ") : `${report.database}; ${problems.join("; ")}` } : report;
    };
    let probeSetup;
    try {
      probeSetup = (async () => {
        const client = maintenanceClient();
        await client.connect();
        try {
          for (const kind of ["foreign", "pending"]) {
            if (stopping) throw stoppingNow();
            const database = `${prefix}run_${kind}_${randomBytes(6).toString("hex")}`;
            try { await client.query(`CREATE DATABASE "${database}"`); } catch (error) { if (error?.code !== "42P04") plantedUncertain.add(database); throw error; }
            planted.set(database, null); createdEver.add(database);
            if (SIGNAL_AT === "probe-created") { SIGNAL_AT = undefined; process.kill(process.pid, "SIGTERM"); for (let i = 0; i < 200 && !stopping; i++) await new Promise((resolve) => setTimeout(resolve, 10)); }
            if (stopping) { process.stdout.write(`Comms drop control: teardown probe stopped after creating ${database}\n`); throw stoppingNow(); }
            const mark = markOf(randomBytes(32).toString("hex"));
            await client.query(`COMMENT ON DATABASE "${database}" IS '${mark}'`);
            planted.set(database, mark);
            const record = kind === "pending" ? { database, createdAt: new Date().toISOString(), pending: true } : { database, createdAt: new Date().toISOString(), dropped: false, server: real, owner: randomBytes(32).toString("hex") };
            writeFileSync(path.join(probe, `run-database-${kind}.json`), JSON.stringify(record) + "\n", { flag: "wx" });
          }
        } finally { await client.end().catch(() => undefined); }
      })();
      await probeSetup;
      const names = [...planted.keys()];
      const absentPending = `${prefix}run_pendingabsent_${randomBytes(6).toString("hex")}`;
      writeFileSync(path.join(probe, "run-database-pendingabsent.json"), JSON.stringify({ database: absentPending, createdAt: new Date().toISOString(), pending: true }) + "\n", { flag: "wx" });
      // And a CREATE of this control whose outcome is unknown (a client-side timeout), whose name is absent right now.
      const uncertainAbsent = `${prefix}run_uncertain_${randomBytes(6).toString("hex")}`;
      uncertain.add(uncertainAbsent);
      let report;
      try { report = await cleanupFor(probe, prefix)(); } finally { uncertain.delete(uncertainAbsent); }
      assert.equal(report.processes, "ok", `${name}: the teardown probe reaped nothing unexpected`);
      assert.match(String(report.database), new RegExp(`unresolved ownership, left in place for investigation: ${names[0]}, ${names[1]}, ${absentPending}, ${uncertainAbsent}$`), `${name}: the teardown reports both databases it cannot prove its own, the pending intent and the unknown CREATE whose databases are absent`);
      // The verified drop itself refuses a database whose stamp is not the one it expects, and leaves it in place.
      await assert.rejects(verifiedDrop(names[0], markOf(randomBytes(32).toString("hex"))), /its stamp is not the one this control holds/, `${name}: a verified drop refuses another stamp`);
      for (const database of names) assert.equal(await databaseAbsent(base, database, real), false, `${name}: the teardown left ${database} in place`);
    } finally {
      // The probe's databases were made just above by this control, which drops exactly those names itself (verified).
      const problems = await probeCleanup();
      current = outer;
      if (problems.length) throw new Error(`${name}: the teardown probe's own cleanup: ${problems.join("; ")}`);
    }
  } catch (error) { failure = error; }
  const report = await cleanup();
  // After a signal, the signal's cleanup reports and exits with the signal's code; this run's failure is only its echo.
  if (stopping) await stopped();
  current = undefined;
  if (cleanupFailed(report)) throw new Error(`${name}: the control's cleanup failed (${describeCleanup(report)})${failure ? `; before it: ${String(failure?.message ?? failure).split("\n")[0]}` : ""}`);
  if (failure) throw failure;
};

const failures = [];
for (const name of chosen) {
  if (stopping) await stopped();
  try { await control(name); process.stdout.write(`PASS ${name}: a late drop is proved, a stuck or moved drop is handed over by exact name, and the next direct run honours it only on the creating server\n`); }
  catch (error) { failures.push(name); process.stdout.write(`FAIL ${name}: ${String(error?.message ?? error).split("\n")[0]}\n`); }
}
if (failures.length) { process.stdout.write(`Comms drop control: ${failures.length} of ${chosen.length} runners not controlled (${failures.join(", ")})\n`); process.exit(1); }
process.stdout.write(`Comms drop control: ${chosen.length}/${chosen.length} runners never report a direct run's database gone without proof\n`);
