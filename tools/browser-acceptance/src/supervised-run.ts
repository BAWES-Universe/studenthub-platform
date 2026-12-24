/**
 * The supervisor side of a browser-runner control: waiting for a child run with a deadline, and the one cleanup that
 * every way out of the run goes through (the child's own exit, the deadline, a signal to the supervisor).
 *
 * The cleanup has two steps, the run's processes and then its database. Each step is bounded on its own, a failure or a
 * timeout of one is reported and does not skip the other, and the report names each step's result separately. The
 * cleanup never rejects and settles within the two bounds, so a deadline or a signal always ends with a verdict.
 */

export interface CleanupSteps {
  /** Kills every process of the run and waits until none is left. */
  processes: () => Promise<void>;
  /** Drops the run's database by its exact name and checks it is gone. */
  database: () => Promise<void>;
}

/** "ok", or why the step failed. */
export interface CleanupReport { processes: string; database: string }

export const cleanupFailed = (report: CleanupReport): boolean => report.processes !== "ok" || report.database !== "ok";

export const describeCleanup = (report: CleanupReport): string => `processes: ${report.processes}; database: ${report.database}`;

const reason = (error: unknown): string => String((error as { message?: unknown } | undefined)?.message ?? error).split("\n")[0]!.slice(0, 300);

/** Runs `step`, failing it when it has not settled within `boundMs`. Resolves "ok" or the failure, never rejects. */
async function bounded(step: () => Promise<void>, boundMs: number): Promise<string> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(step).then(() => "ok", reason),
      new Promise<string>((resolve) => { timer = setTimeout(() => resolve(`did not finish within ${boundMs} ms`), boundMs); }),
    ]);
  } finally { clearTimeout(timer); }
}

/**
 * One cleanup per run, shared by every caller: the first call starts it, and each later call gets the same report.
 * The database step runs whatever happened to the process step.
 */
export function onceCleanup(steps: CleanupSteps, boundMs: number): () => Promise<CleanupReport> {
  if (!Number.isSafeInteger(boundMs) || boundMs <= 0) throw new Error("cleanup bound must be a positive whole number of milliseconds");
  let started: Promise<CleanupReport> | undefined;
  return () => {
    started ??= (async () => {
      const processes = await bounded(steps.processes, boundMs);
      const database = await bounded(steps.database, boundMs);
      return { processes, database };
    })();
    return started;
  };
}

export type RunEnd =
  | { kind: "exited"; status: number | null }
  | { kind: "deadline"; cleanup: CleanupReport };

/**
 * Waits for `closed` (the child's close) or for `deadlineMs`, whichever comes first. The deadline settles the wait on
 * its own: it runs the shared cleanup and returns its report, without waiting for a close that may never come.
 */
export async function superviseRun(closed: Promise<number | null>, deadlineMs: number, cleanup: () => Promise<CleanupReport>): Promise<RunEnd> {
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0) throw new Error("deadline must be a positive whole number of milliseconds");
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<"deadline">((resolve) => { timer = setTimeout(() => resolve("deadline"), deadlineMs); });
  try {
    const first = await Promise.race([closed.then((status) => ({ status })), deadline]);
    if (first !== "deadline") return { kind: "exited", status: first.status };
  } finally { clearTimeout(timer); }
  return { kind: "deadline", cleanup: await cleanup() };
}

export interface OwnedDatabase {
  /** Positive evidence that this run created the database (for example, the marker its CREATE wrote). */
  owned: () => boolean;
  /** Whether a database of the name exists now. */
  exists: () => Promise<boolean>;
  /** Whether a backend is still running this name's CREATE DATABASE (a killed client's CREATE can still commit). */
  creating: () => Promise<boolean>;
  /** Drops it by its exact name and checks it is gone. */
  drop: () => Promise<void>;
}

/**
 * The database step of a cleanup, failing closed: the database is dropped only with positive evidence that this run
 * created it. Without that evidence nothing is dropped. A CREATE still running on the server is waited for (up to
 * `settleMs`), because a killed client's CREATE can still commit: if it is still running then, that is reported. A
 * database of the name that exists after that is left in place and reported. Only "never established" together with no
 * CREATE running and no such database is fine (the run never got that far).
 */
export function ownedDatabaseStep(database: string, steps: OwnedDatabase, settleMs = 10_000): () => Promise<void> {
  return async () => {
    if (steps.owned()) return steps.drop();
    for (const deadline = Date.now() + settleMs; await steps.creating();) {
      if (Date.now() >= deadline) throw new Error(`a CREATE of ${database} was still running after ${settleMs} ms; ownership was never established, so it was left alone`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (await steps.exists()) throw new Error(`ownership of ${database} was never established, so it was left in place`);
  };
}
