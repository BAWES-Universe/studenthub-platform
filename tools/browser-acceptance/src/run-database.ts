import { writeFileSync } from "node:fs";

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
