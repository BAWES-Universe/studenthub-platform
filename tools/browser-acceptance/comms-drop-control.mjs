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
 *      says `handoff: true` and `dropped: false`. The database really is still there.
 *   3. honour: the same runner, run again directly into the same folder with nothing held back, passes. It names the
 *      handed-over database in `honouredHandoffs`, that database is gone, and its record now says `dropped: true`.
 *      Beside it the control puts a decoy: a real database of the runner's prefix with a handover record that names
 *      another server. The run must leave both untouched, since a handover is honoured only on the server it was made on.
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
import { randomBytes } from "node:crypto";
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

const root = process.cwd();
const output = path.resolve(process.env.COMMS_DROP_CONTROL_ARTIFACTS || "artifacts/comms-drop-control");
const base = process.env.COMMS_BROWSER_DATABASE_URL || process.env.DATABASE_URL;
const load = (file) => import(pathToFileURL(path.join(root, file)).href);
const { assertLoopbackDatabase } = await load("dist/tools/browser-acceptance/src/loopback-database.js");
assertLoopbackDatabase(base);
const { freshRunDirectory } = await load("dist/tools/browser-acceptance/src/run-directory.js");
const { databaseAbsent, serverIdentity } = await load("dist/tools/browser-acceptance/src/run-database.js");
const { onceCleanup, superviseRun, cleanupFailed, describeCleanup } = await load("dist/tools/browser-acceptance/src/supervised-run.js");
const { dropRunDatabase } = await load("packages/db/test/helpers/owned-run-database.mjs");
process.env.DATABASE_URL = base; // the admin connection of dropRunDatabase (bounded on the client side)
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
const cleanupFor = (folder, prefix) => onceCleanup({
  processes: reap,
  database: async () => { for (const record of records(folder, prefix)) await dropRunDatabase(record.database); },
}, 60_000);

// A SIGINT or SIGTERM stops the current run through its cleanup, as in comms-close-control.mjs; nothing new starts.
let current, stopping = false;
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  process.once(signal, () => {
    stopping = true;
    process.stdout.write(`Comms drop control: ${signal}, stopping\n`);
    (current ? current() : Promise.resolve({ processes: "ok", database: "ok" })).then((report) => {
      process.stdout.write(`Comms drop control: cleanup after ${signal}: ${describeCleanup(report)}\n`);
      process.exit(cleanupFailed(report) ? 1 : code);
    });
  });
}
const stopped = () => new Promise(() => {});
// A real database of the runner's prefix, created by this control, with a handover record that names another server.
const decoy = async (folder, prefix) => {
  const database = `${prefix}run_decoy_${randomBytes(6).toString("hex")}`;
  const record = { database, createdAt: new Date().toISOString(), dropped: false, handoff: true, server: "1" };
  const file = `run-database-decoy${randomBytes(4).toString("hex")}.json`;
  writeFileSync(path.join(folder, file), JSON.stringify(record) + "\n", { flag: "wx" }); // recorded first, so the cleanup owns it
  const maintenance = new URL(base); maintenance.pathname = "/postgres";
  const client = new pg.Client({ connectionString: maintenance.toString(), connectionTimeoutMillis: 10_000, query_timeout: 30_000 });
  client.on("error", () => undefined);
  await client.connect();
  try { await client.query(`CREATE DATABASE "${database}"`); } finally { await client.end().catch(() => undefined); }
  return { database, file, text: readFileSync(path.join(folder, file), "utf8") };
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
  const end = await superviseRun(closed, DEADLINE_MS, async () => { await reap(); return { processes: "ok", database: "ok" }; });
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
    assert.equal(await databaseAbsent(base, first.database), true, `${name}: the slow run's database is gone`);

    // 2. hang: the drop is never sent; the run hands its database over by exact name and never says it is gone.
    const hang = await direct(name, folder, { ...held, CONTROL_DROP_MODE: "hang", COMMS_BROWSER_DROP_SETTLE_MS: "3000" }, true);
    assert.equal(hang.status, 1, `${name}: the hung-drop run exits 1\n${hang.log}`);
    assert.equal(hang.evidence.runDatabase, "handed-over", `${name}: the hung drop is handed over`);
    const named = /^the run database ([a-z0-9_]+) is not proved dropped \(/.exec(hang.evidence.cleanupFailure ?? "")?.[1];
    assert.ok(named, `${name}: the cleanup failure names the handed-over database: ${hang.evidence.cleanupFailure}`);
    const handed = records(folder, prefix).find((record) => record.database === named);
    assert.deepEqual([handed?.dropped, handed?.handoff], [false, true], `${name}: its record hands it over and does not say dropped`);
    assert.equal(await databaseAbsent(base, named), false, `${name}: the handed-over database really is still there`);
    assert.equal(handed.server, await serverIdentity(base), `${name}: the handover names this server`);
    const other = await decoy(folder, prefix);

    // 3. honour: the next direct run into the same folder drops exactly that database, and passes.
    const honour = await direct(name, folder, {}, false);
    assert.equal(honour.status, 0, `${name}: the next direct run passes\n${honour.log.slice(-2000)}`);
    assert.deepEqual(honour.evidence.honouredHandoffs, [named], `${name}: the next run honours exactly the handed-over name`);
    assert.equal(honour.evidence.runDatabase, "dropped", `${name}: the next run proves its own drop`);
    assert.equal(await databaseAbsent(base, named), true, `${name}: the handed-over database is gone`);
    assert.equal(await databaseAbsent(base, other.database), false, `${name}: the decoy handed over on another server is left in place`);
    assert.equal(readFileSync(path.join(folder, other.file), "utf8"), other.text, `${name}: the decoy's record is untouched`);
    const after = records(folder, prefix).filter((record) => record.database !== other.database);
    assert.equal(after.length, 3, `${name}: three records, one per run`);
    assert.deepEqual(after.map((record) => record.dropped), [true, true, true], `${name}: every record now says dropped`);
    for (const record of after) assert.equal(await databaseAbsent(base, record.database), true, `${name}: ${record.database} is gone`);
  } catch (error) { failure = error; }
  const report = await cleanup();
  current = undefined;
  if (cleanupFailed(report)) throw new Error(`${name}: the control's cleanup failed (${describeCleanup(report)})${failure ? `; before it: ${String(failure?.message ?? failure).split("\n")[0]}` : ""}`);
  if (failure) throw failure;
};

const failures = [];
for (const name of chosen) {
  if (stopping) await stopped();
  try { await control(name); process.stdout.write(`PASS ${name}: a late drop is proved, a stuck drop is handed over by exact name, and the next direct run honours it\n`); }
  catch (error) { failures.push(name); process.stdout.write(`FAIL ${name}: ${String(error?.message ?? error).split("\n")[0]}\n`); }
}
if (failures.length) { process.stdout.write(`Comms drop control: ${failures.length} of ${chosen.length} runners not controlled (${failures.join(", ")})\n`); process.exit(1); }
process.stdout.write(`Comms drop control: ${chosen.length}/${chosen.length} runners never report a direct run's database gone without proof\n`);
