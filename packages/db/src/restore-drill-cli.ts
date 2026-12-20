#!/usr/bin/env node
import { formatRestoreDrillSummary, reconcileRestoreDrill, RestoreDrillError, runRestoreDrill, type DrillClient, type DrillStart } from "./restore-drill.js";

// X-4 restore drill (needs pg_dump, pg_restore and psql): node dist/packages/db/src/restore-drill-cli.js --scratch <name>_restore_check [--text] [--keep]
//   [--bin <dir with pg_dump and pg_restore>] [--exec "<container command prefix>" --exec-user <db user>] [--key-tables a,b]
// After an interrupted run: node dist/packages/db/src/restore-drill-cli.js --reconcile <run id> --scratch <name>_restore_check
//   (only once that run's process has exited). It drops the scratch database only if it carries that run's marker.
// The source comes from RESTORE_DRILL_SOURCE_URL (never a flag, so it stays off the command line). The report never
// holds a connection string, a password or a row value.

const VALUE_FLAGS = ["--scratch", "--reconcile", "--exec", "--exec-user", "--bin", "--key-tables"] as const;
const SWITCHES = ["--text", "--keep"] as const;
type ValueFlag = (typeof VALUE_FLAGS)[number];
type Switch = (typeof SWITCHES)[number];
interface Args { readonly values: Partial<Record<ValueFlag, string>>; readonly switches: ReadonlySet<Switch> }

/**
 * Every option, checked before anything else runs: an unknown option, a stray argument, a repeated option, a value
 * flag with no operand (or another option in its place), and an option that does not apply to the chosen mode are
 * all refused by name, so a mistyped command never starts a drill or a reconcile.
 */
function parseArgs(argv: readonly string[]): Args {
  const values: Partial<Record<ValueFlag, string>> = {};
  const switches = new Set<Switch>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if ((VALUE_FLAGS as readonly string[]).includes(arg)) {
      const flag = arg as ValueFlag;
      const operand = argv[i + 1];
      if (operand === undefined || operand.startsWith("--")) throw new Error(`${flag} needs a value`);
      if (values[flag] !== undefined) throw new Error(`${flag} is given more than once`);
      values[flag] = operand;
      i++;
    } else if ((SWITCHES as readonly string[]).includes(arg)) {
      if (switches.has(arg as Switch)) throw new Error(`${arg} is given more than once`);
      switches.add(arg as Switch);
    } else if (arg.startsWith("--")) {
      throw new Error(`unknown option ${arg}`);
    } else {
      throw new Error(`unexpected argument ${arg}`);
    }
  }
  if (values["--reconcile"] !== undefined) {
    for (const flag of ["--exec", "--exec-user", "--bin", "--key-tables", "--text", "--keep"] as const) {
      if (values[flag as ValueFlag] !== undefined || switches.has(flag as Switch)) throw new Error(`${flag} does not apply to --reconcile`);
    }
  } else {
    if (values["--exec-user"] !== undefined && values["--exec"] === undefined) throw new Error("--exec-user needs --exec");
    if (values["--exec"] !== undefined && values["--exec-user"] === undefined) throw new Error("--exec needs --exec-user");
    if (values["--exec"] !== undefined && values["--bin"] !== undefined) throw new Error("--bin does not apply with --exec");
    if (values["--exec"] !== undefined && !values["--exec"].split(" ").some(Boolean)) throw new Error("--exec needs a command prefix");
    if (values["--key-tables"] !== undefined && !values["--key-tables"].split(",").some((t) => t.trim())) throw new Error("--key-tables needs at least one table name");
  }
  return { values, switches };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const value = (flag: ValueFlag): string | undefined => args.values[flag];
  const sourceUrl = process.env.RESTORE_DRILL_SOURCE_URL;
  const scratchName = value("--scratch");
  if (!sourceUrl || !scratchName) throw new Error("set RESTORE_DRILL_SOURCE_URL and pass --scratch <name>_restore_check");
  const reconcile = value("--reconcile");
  if (reconcile !== undefined) {
    const result = await reconcileRestoreDrill({ sourceUrl, runId: reconcile, scratchName });
    console.log(JSON.stringify(result, null, 2));
    if (result.scratch === "not_owned") {
      console.error(`restore drill reconcile: ${scratchName} does not carry run ${reconcile}'s marker, so it was left alone (it may be another run's, it may have existed before, or the run stopped between creating and marking it). Do not drop it on this evidence.`);
    } else if (result.scratch === "drop_blocked") {
      console.error(`restore drill reconcile: ${scratchName} is this run's, but another session is using it, so it was not dropped. Find out whose session it is before trying again.`);
    } else if (result.scratch === "locked") {
      console.error(`restore drill reconcile: another reconcile or drill is working on ${scratchName}; try again once it has finished.`);
    } else if (result.scratch === "changed") {
      console.error(`restore drill reconcile: ${scratchName} changed between the ownership check and the drop, so it was left alone.`);
    }
    for (const error of result.errors) console.error(`restore drill reconcile: ${error}`);
    const clean = (result.scratch === "dropped" || result.scratch === "not_found") && result.errors.length === 0;
    if (!clean) process.exitCode = 1;
    return;
  }
  const exec = value("--exec");
  const client: DrillClient = exec
    ? { kind: "exec", prefix: exec.split(" ").filter(Boolean), user: value("--exec-user")! }
    : { kind: "local", ...(value("--bin") ? { bin: value("--bin")! } : {}) };
  const keyTables = value("--key-tables")?.split(",").map((t) => t.trim()).filter(Boolean);
  // The run id and the exact archive path are printed before any work, so an interrupted drill can be reconciled from
  // them (docs/runbooks/restore.md, "Reconciling leftovers"). The archive is always on this host, also with --exec.
  let start: DrillStart | undefined;
  const onStart = (s: DrillStart): void => {
    start = s;
    console.error(`restore drill run ${s.runId}: scratch database ${s.scratchName}; archive ${s.archiveFile} (on this host); sessions named ${s.applicationName}`);
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => {
    console.error(start
      ? `restore drill interrupted (${signal}): cleanup did not run; reconcile with --reconcile ${start.runId} --scratch ${start.scratchName}`
      : `restore drill interrupted (${signal}) before it started; nothing to reconcile`);
    process.exit(signal === "SIGINT" ? 130 : 143);
  });
  const report = await runRestoreDrill({ sourceUrl, scratchName, client, ...(keyTables ? { keyTables } : {}), keepScratch: args.switches.has("--keep"), onStart });
  console.log(args.switches.has("--text") ? formatRestoreDrillSummary(report) : JSON.stringify(report, null, 2));
  // The verdict and the cleanup are reported apart: a verified copy whose cleanup failed still exits 1.
  console.error(`restore drill verification ${report.verified ? "PASS" : "FAIL"}; cleanup: scratch ${report.cleanup.scratch}, archive ${report.cleanup.archive}`);
  if (!report.ok) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(`restore drill failed: ${error instanceof Error ? error.message : "unknown error"}`);
  if (error instanceof RestoreDrillError && error.cleanup) {
    console.error(`restore drill verification not reached; cleanup: scratch ${error.cleanup.scratch}, archive ${error.cleanup.archive} (run ${error.runId})`);
  }
  process.exitCode = 1;
});
