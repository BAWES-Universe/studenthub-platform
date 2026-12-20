#!/usr/bin/env node
import { tmpdir } from "node:os";
import { formatRestoreDrillSummary, RestoreDrillError, runRestoreDrill, type DrillClient } from "./restore-drill.js";

// X-4 restore drill (needs pg_dump, pg_restore and psql): node dist/packages/db/src/restore-drill-cli.js --scratch <name>_restore_check [--text] [--keep]
//   [--bin <dir with pg_dump and pg_restore>] [--exec "<container command prefix>" --exec-user <db user>] [--key-tables a,b]
// The source comes from RESTORE_DRILL_SOURCE_URL (never a flag, so it stays off the command line). The report never
// holds a connection string, a password or a row value.

function value(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index < 0 ? undefined : process.argv[index + 1];
}

async function main(): Promise<void> {
  const sourceUrl = process.env.RESTORE_DRILL_SOURCE_URL;
  const scratchName = value("--scratch");
  if (!sourceUrl || !scratchName) throw new Error("set RESTORE_DRILL_SOURCE_URL and pass --scratch <name>_restore_check");
  const exec = value("--exec");
  const client: DrillClient = exec
    ? { kind: "exec", prefix: exec.split(" ").filter(Boolean), user: value("--exec-user") ?? "" }
    : { kind: "local", ...(value("--bin") ? { bin: value("--bin")! } : {}) };
  const keyTables = value("--key-tables")?.split(",").map((t) => t.trim()).filter(Boolean);
  // Named up front, so an interrupted drill's leftovers can be found (docs/runbooks/restore.md, "Timed drill").
  console.error(`restore drill: scratch database ${scratchName}; temporary archive under ${tmpdir()}/restore-drill-*`);
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => {
    console.error(`restore drill interrupted (${signal}): cleanup did not run; reconcile scratch database ${scratchName} and the temporary archive per the runbook`);
    process.exit(signal === "SIGINT" ? 130 : 143);
  });
  const report = await runRestoreDrill({ sourceUrl, scratchName, client, ...(keyTables ? { keyTables } : {}), keepScratch: process.argv.includes("--keep") });
  console.log(process.argv.includes("--text") ? formatRestoreDrillSummary(report) : JSON.stringify(report, null, 2));
  // The verdict and the cleanup are reported apart: a verified copy whose cleanup failed still exits 1.
  console.error(`restore drill verification ${report.verified ? "PASS" : "FAIL"}; cleanup: scratch ${report.cleanup.scratch}, archive ${report.cleanup.archive}`);
  if (!report.ok) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(`restore drill failed: ${error instanceof Error ? error.message : "unknown error"}`);
  if (error instanceof RestoreDrillError && error.cleanup) {
    console.error(`restore drill verification not reached; cleanup: scratch ${error.cleanup.scratch}, archive ${error.cleanup.archive} (run ${error.applicationName})`);
  }
  process.exitCode = 1;
});
