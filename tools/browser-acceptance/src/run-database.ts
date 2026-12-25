import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * For a runner started by a supervisor such as comms-close-control.mjs: the exact database name the supervisor picked
 * (COMMS_BROWSER_RUN_DATABASE) and a callback that records positive evidence of ownership once this run's CREATE DATABASE
 * has committed (it writes the name to the new file COMMS_BROWSER_RUN_DATABASE_OWNED). The supervisor drops the database
 * only with that evidence. Without a supervisor both are undefined and the runner names its own database as before.
 * Spread the result after the prefix: isolatedImportDatabase(base, label, cleanup, prefix, ...supervisedRunDatabase()).
 */
export function supervisedRunDatabase(env: NodeJS.ProcessEnv = process.env): [given?: string, created?: (name: string) => void] {
  const given = env.COMMS_BROWSER_RUN_DATABASE || undefined;
  const owned = env.COMMS_BROWSER_RUN_DATABASE_OWNED || undefined;
  if (!given) {
    if (owned) throw new Error("COMMS_BROWSER_RUN_DATABASE_OWNED needs COMMS_BROWSER_RUN_DATABASE");
    return [];
  }
  if (!owned) throw new Error("COMMS_BROWSER_RUN_DATABASE needs COMMS_BROWSER_RUN_DATABASE_OWNED");
  // "wx": the file must be new, so evidence left by anything else can never be taken for this run's.
  return [given, (name: string) => { if (name !== given) throw new Error("the created database is not the given one"); writeFileSync(owned, name, { flag: "wx" }); }];
}

/** What a run's record holds: its database's exact name, when its CREATE committed, and whether its own drop succeeded. */
export interface RunDatabaseRecord { readonly database: string; readonly createdAt: string; readonly dropped?: boolean }

/**
 * The run's own record of its database, for recovery after an interrupted run. `onCreated` (pass it to
 * isolatedImportDatabase with `given`) writes `run-database-<tag>.json`, a new file (flag "wx") in the output folder,
 * the moment the run's CREATE DATABASE commits, after any supervisor's ownership evidence. `markDropped` notes that the
 * run's own drop succeeded, and `finish` (a cleanup step that runs after the drop) rewrites the record with
 * `dropped: true` or `false`. A record not marked dropped is the evidence that a database of exactly that name is the
 * run's; a database without one is not provably the run's and is reported, never dropped by its prefix. Nothing is
 * ever removed.
 *
 * The record belongs to this run only once its own exclusive write succeeded: if a file of that name already exists,
 * onCreated throws and `finish` leaves that file alone. `finish` writes a new temporary file and renames it over the
 * record, so an interruption leaves the last readable record, never a truncated one. Use:
 *
 *   const record = recordedRunDatabase(output, TAG);
 *   cleanups.push(() => record.finish());
 *   db = await isolatedImportDatabase(base, "run", (drop) => cleanups.push(async () => { await drop(); record.markDropped(); }), prefix, record.given, record.onCreated);
 */
export function recordedRunDatabase(output: string, tag: string, env: NodeJS.ProcessEnv = process.env) {
  if (!/^[A-Za-z0-9-]{1,40}$/.test(tag)) throw new Error("run database record: bad tag");
  const [given, supervisedCreated] = supervisedRunDatabase(env);
  const file = path.join(output, `run-database-${tag}.json`);
  let record: RunDatabaseRecord | undefined, dropped = false;
  return {
    given,
    file,
    onCreated(name: string): void {
      supervisedCreated?.(name);
      const candidate: RunDatabaseRecord = { database: name, createdAt: new Date().toISOString() };
      mkdirSync(output, { recursive: true });
      writeFileSync(file, JSON.stringify(candidate) + "\n", { flag: "wx" });
      record = candidate; // only once the exclusive write succeeded is the file this run's
    },
    markDropped(): void { dropped = true; },
    finish(): void {
      if (!record) return;
      const temporary = `${file}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify({ ...record, dropped }) + "\n", { flag: "wx" });
      renameSync(temporary, file);
    },
  };
}
