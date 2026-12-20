import { setTimeout as sleep } from "node:timers/promises";
import type pg from "pg";
import type { WriteTarget } from "../../../../tools/legacy-import/src/m4-cli.js";

// Makes an operator CLI totals read fail through the real reader and the real writer session
// (GPT FAIL on #1133): another session of the test's own database holds `table` ACCESS EXCLUSIVE
// while the read runs, so the reader's snapshot query waits on it.
// - "recovered": the writer session's short lock_timeout ends the wait. The query fails, the
//   reader's ROLLBACK succeeds and the writer still holds its lock.
// - "lost": the writer session is terminated while it waits, so the query and the rollback both fail.
export type TotalsReadFailure = "recovered" | "lost";

/** A short lock wait for the writer session in "recovered" runs: the production limits with lock_timeout cut to 1 s. */
export const SHORT_LOCK_LIMITS_SQL = "SET lock_timeout = '1s'; SET statement_timeout = '15min'; SET idle_in_transaction_session_timeout = '15min'";

export async function readUnderLock<T>(pool: pg.Pool, table: string, mode: TotalsReadFailure, read: () => Promise<T>): Promise<T> {
  const admin = await pool.connect();
  try {
    await admin.query("BEGIN");
    await admin.query(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
    const pending = read();
    pending.catch(() => undefined);
    if (mode === "lost") {
      const pid = await lockWaiter(admin);
      const { rows: [r] } = await admin.query<{ ok: boolean }>("SELECT pg_terminate_backend($1) AS ok", [pid]);
      if (r?.ok !== true) throw new Error("the writer session was not terminated");
    }
    return await pending;
  } finally {
    try { await admin.query("ROLLBACK"); } finally { admin.release(); }
  }
}

/** The one session of this database waiting on a lock: the writer's totals read. */
async function lockWaiter(admin: pg.PoolClient): Promise<number> {
  for (let i = 0; i < 400; i++) {
    const { rows } = await admin.query<{ pid: number }>(
      "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()");
    if (rows.length === 1) return rows[0]!.pid;
    if (rows.length > 1) throw new Error("more than one session waits on a lock");
    await sleep(25);
  }
  throw new Error("the totals read never waited on the lock");
}

/** The target with one totals reader routed through readUnderLock. */
export function lockTotalsRead(pool: pg.Pool, mode: () => TotalsReadFailure | null, which: "payHistoryTotals" | "candidateWorkTotals", table: string) {
  return (target: WriteTarget): WriteTarget => ({
    ...target,
    [which]: () => {
      const real = target[which]();
      return () => {
        const m = mode();
        return m ? readUnderLock(pool, table, m, real as () => Promise<never>) : real();
      };
    },
  });
}

/**
 * Advisory locks held in this database (the writer lock included) once a run has ended. The writer's backend can hold
 * its lock briefly after the session is closed, so this polls for up to 2 s and returns the last count.
 */
export async function advisoryLocks(pool: pg.Pool, withinMs = 2_000): Promise<number> {
  const until = Date.now() + withinMs;
  for (;;) {
    const { rows: [r] } = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())");
    if (r!.n === 0 || Date.now() >= until) return r!.n;
    await sleep(50);
  }
}
