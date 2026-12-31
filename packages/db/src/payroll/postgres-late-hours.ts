import type pg from "pg";
import type { PayLineWritePolicy } from "./postgres-pay-lines-store.js";

/**
 * F2 late hours (migration 0563). A generation claim covers a person's contract for a whole period, so hours
 * approved in that period after it was generated (a session created, or approved, later) are paid by no line,
 * and the claim keeps any later generation of that period from paying them. Industry practice is to carry such
 * hours as a prior-period exception that blocks the next pay run until it is reconciled; that is the rule here:
 * every generation of the company lists them and holds until Finance records what became of each lineage: an
 * amount of a line Finance added for that person, or waived with a reason.
 *
 * A decision is bound to the version of the Work it reviewed (`pay_late_hours_work_version`, the whole session
 * chain and its state), and is immutable. A decision for another version than the current one is refused as
 * stale. Work that changes after a decision (corrected, re-decided, rejected, removed, moved) no longer matches it:
 * the lineage is listed again with the earlier decision beside it, every generation holds on it as changed after
 * settlement, and Finance records a new decision for the new version. The paid period is never reopened.
 */
export interface LateHours {
  /** The claim the hours fall behind: its line, person, contract and period. */
  readonly claimLineId: string; readonly personId: string; readonly personName: string | null; readonly contractId: string;
  readonly period: { readonly start: string; readonly end: string };
  /** The currency of the claimed transfer. Late hours are paid only in KWD, from a KWD line, for a KWD claim; there is no conversion. */
  readonly currencyCode: string;
  /** The session lineage (its first session's id), and the version of its Work that a decision must name. */
  readonly rootId: string; readonly version: string;
  /** The session in force now, or null when the chain was discarded. */
  readonly session: { readonly id: string; readonly workDate: string; readonly durationSeconds: number | null; readonly status: string } | null;
  /** The latest decision, made for an earlier version of the Work: the hours changed after they were settled. */
  readonly previous: LateHoursRecord | null;
}
export interface LateHoursRecord {
  readonly command: string; readonly rootId: string; readonly version: string; readonly personId: string; readonly personName: string | null;
  readonly kind: "paid" | "waived"; readonly lineId: string | null; readonly amount: string | null; readonly reason: string | null;
  /** The paying line's currency (always KWD, which 0563 enforces); null when waived. */
  readonly currencyCode: string | null;
  readonly decidedBy: string; readonly decidedAt: string;
}
/** A line Finance added for a person at the company, and how much of it is not yet allocated to late hours. */
export interface LateHoursPayingLine {
  readonly lineId: string; readonly personId: string; readonly transferId: string;
  readonly period: { readonly start: string; readonly end: string }; readonly currencyCode: typeof LATE_HOURS_CURRENCY;
  readonly candidateTotal: string; readonly unallocated: string;
}
/** The only currency late hours are paid in: a paying line and the claim it settles are both in it (0563 checks the same). */
export const LATE_HOURS_CURRENCY = "KWD";
export type LateHoursInput = { readonly rootId: string; readonly version: string; readonly command: string } &
  ({ readonly kind: "paid"; readonly lineId: string; readonly amount: string } | { readonly kind: "waived"; readonly reason: string });
export type LateHoursDecision =
  | { readonly kind: "decided"; readonly rootId: string; readonly disposition: "paid" | "waived" }
  | { readonly kind: "refused"; readonly code: "not_found" | "invalid_input" | "not_late" | "stale" | "invalid_line" | "over_allocated" | "command_conflict" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const VERSION = /^lhv1:[0-9a-f]{32}$/u;
/** A KWD amount above zero with at most three decimals, written with exactly three. */
export function lateHoursAmount(value: string): string | undefined {
  const m = /^(\d{1,9})(?:\.(\d{1,3}))?$/u.exec(value);
  if (!m) return undefined;
  const fixed = `${Number(m[1])}.${(m[2] ?? "").padEnd(3, "0")}`;
  return /^0\.000$/u.test(fixed) ? undefined : fixed;
}

/**
 * The company's late hours, each at the current version of its Work, that no decision covers at that version:
 * - approved, closed, in-force hours of a claimed person and contract inside the claim's period, whose lineage no
 *   generated line pays;
 * - every lineage Finance decided for one of the company's claims, whatever its Work is now.
 * `root` narrows it to one lineage.
 */
export async function lateHoursOf(client: Pick<pg.PoolClient, "query">, companyId: string, root?: string): Promise<readonly LateHours[]> {
  const { rows } = await client.query<{ claim_line_id: string; person_id: string; person_name: string | null; contract_id: string; period_start: string; period_end: string; currency_code: string;
    root_id: string; version: string; session: { id: string; work_date: string; duration_seconds: number | null; status: string } | null; previous: Record<string, string> | null }>(
    `WITH behind AS (
       SELECT c.line_id, c.person_id, c.contract_id, c.period_start, c.period_end, t.currency_code, root.id AS root_id, 0 AS rank
       FROM pay_generation_claims c JOIN pay_transfers t ON t.id = c.transfer_id
       JOIN work_sessions s ON s.person_principal_id = c.person_id AND s.org_id = t.company_id AND s.work_date BETWEEN c.period_start AND c.period_end
       JOIN work_assignments a ON a.id = s.assignment_id AND a.pay_contract_id::text = c.contract_id
       CROSS JOIN LATERAL (WITH RECURSIVE up(id, parent) AS (
           SELECT s.id, s.corrects_session_id
           UNION ALL SELECT p.id, p.corrects_session_id FROM work_sessions p JOIN up ON p.id = up.parent)
         SELECT id FROM up WHERE parent IS NULL) root
       WHERE t.company_id = $1 AND s.status = 'approved' AND s.ended_at IS NOT NULL AND s.deleted_at IS NULL AND work_session_in_force(s.id)
         AND NOT EXISTS (SELECT 1 FROM pay_generation_roots r WHERE r.root_id = root.id::text)
       UNION ALL
       SELECT c.line_id, c.person_id, c.contract_id, c.period_start, c.period_end, t.currency_code, d.root_id::uuid, 1
       FROM pay_late_hours_dispositions d JOIN pay_generation_claims c ON c.line_id = d.claim_line_id JOIN pay_transfers t ON t.id = c.transfer_id
       WHERE t.company_id = $1),
     lineages AS (
       SELECT DISTINCT ON (root_id) *, pay_late_hours_work_version(root_id) AS version FROM behind
       WHERE $2::text IS NULL OR root_id::text = $2 ORDER BY root_id, rank, period_start, line_id)
     SELECT l.line_id AS claim_line_id, l.person_id, (SELECT p.display_name FROM principals p WHERE p.id = l.person_id) AS person_name, l.contract_id, to_char(l.period_start,'YYYY-MM-DD') AS period_start,
       to_char(l.period_end,'YYYY-MM-DD') AS period_end, l.currency_code, l.root_id::text AS root_id, l.version,
       (WITH RECURSIVE chain(id) AS (SELECT l.root_id UNION ALL SELECT n.id FROM work_sessions n JOIN chain ON n.corrects_session_id = chain.id)
        SELECT jsonb_build_object('id', s.id, 'work_date', to_char(s.work_date,'YYYY-MM-DD'), 'duration_seconds', s.duration_seconds, 'status', s.status)
        FROM chain JOIN work_sessions s ON s.id = chain.id WHERE s.deleted_at IS NULL AND work_session_in_force(s.id)) AS session,
       (SELECT jsonb_build_object('command', d.command_id, 'root', d.root_id, 'version', d.work_version, 'person', l.person_id, 'name', (SELECT p.display_name FROM principals p WHERE p.id = l.person_id), 'kind', d.kind,
          'line', d.paid_line_id, 'amount', d.amount::text, 'currency', (SELECT pl.currency_code FROM pay_transfer_lines pl WHERE pl.id = d.paid_line_id), 'reason', d.reason, 'by', d.decided_by, 'at', d.decided_at)
        FROM pay_late_hours_dispositions d WHERE d.root_id = l.root_id::text ORDER BY d.decided_at DESC, d.command_id LIMIT 1) AS previous
     FROM lineages l
     WHERE NOT EXISTS (SELECT 1 FROM pay_late_hours_dispositions d WHERE d.root_id = l.root_id::text AND d.work_version = l.version)
     ORDER BY l.period_start, l.person_id, l.contract_id, l.root_id`, [companyId, root ?? null]);
  // In the order Finance reads them: by claim, then by the day worked (a discarded chain last), then by lineage.
  const day = (r: (typeof rows)[number]) => r.session?.work_date ?? "9999-12-31";
  rows.sort((x, y) => x.period_start.localeCompare(y.period_start) || x.person_id.localeCompare(y.person_id) || x.contract_id.localeCompare(y.contract_id)
    || day(x).localeCompare(day(y)) || x.root_id.localeCompare(y.root_id));
  return rows.map(r => Object.freeze({ claimLineId: r.claim_line_id, personId: r.person_id, personName: r.person_name, contractId: r.contract_id,
    period: Object.freeze({ start: r.period_start, end: r.period_end }), currencyCode: r.currency_code, rootId: r.root_id, version: r.version,
    session: r.session ? Object.freeze({ id: r.session.id, workDate: r.session.work_date, durationSeconds: r.session.duration_seconds, status: r.session.status }) : null,
    previous: r.previous ? record(r.previous) : null }));
}
const record = (r: Record<string, string>): LateHoursRecord => Object.freeze({ command: r.command!, rootId: r.root!, version: r.version!, personId: r.person!, personName: r.name ?? null,
  kind: r.kind as "paid" | "waived", lineId: r.line ?? null, amount: r.amount ?? null, reason: r.reason ?? null, currencyCode: r.currency ?? null, decidedBy: r.by!, decidedAt: r.at! });

/** Finance's list of a company's late hours and its record of what became of each, under the A-18 write rule. */
/** The insert check's named refusals (migration 0563), each the refusal decide gives when it checked the same thing first. */
const TRIGGER_REFUSALS: ReadonlyMap<string, Extract<LateHoursDecision, { kind: "refused" }>["code"]> = new Map([
  ["pay_late_hours_generated", "not_late"],
  ["pay_late_hours_stale", "stale"],
  ["pay_late_hours_invalid_line", "invalid_line"],
  ["pay_late_hours_over_allocated", "over_allocated"],
]);

export class PostgresLateHoursDispositions {
  readonly #pool: pg.Pool;
  readonly #policy: PayLineWritePolicy;
  constructor(pool: pg.Pool, policy: PayLineWritePolicy) { this.#pool = pool; this.#policy = policy; }

  /** The company's late hours; null when the company is not the actor's to generate. */
  async list(actorId: string, companyId: string): Promise<readonly LateHours[] | null> {
    return this.#transaction(async (c) => await this.#policy(c, actorId, companyId) ? lateHoursOf(c, companyId) : null, true);
  }

  /** The lines that could pay these people's late hours (Finance's own, standing, in KWD, paying something), with what is left of each. */
  async payingLines(actorId: string, companyId: string, personIds: readonly string[]): Promise<readonly LateHoursPayingLine[] | null> {
    return this.#transaction(async (c) => {
      if (!await this.#policy(c, actorId, companyId)) return null;
      const { rows } = await c.query<{ id: string; person_id: string; transfer_id: string; period_start: string; period_end: string; candidate_total: string; unallocated: string }>(
        `SELECT l.id, l.person_id, l.transfer_id, to_char(t.period_start,'YYYY-MM-DD') AS period_start, to_char(t.period_end,'YYYY-MM-DD') AS period_end,
           l.candidate_total::text, (l.candidate_total - COALESCE((SELECT sum(d.amount) FROM pay_late_hours_dispositions d WHERE d.paid_line_id = l.id), 0))::numeric(12,3)::text AS unallocated
         FROM pay_transfer_lines l JOIN pay_transfers t ON t.id = l.transfer_id
         WHERE t.company_id = $1 AND l.person_id = ANY($2::text[]) AND l.candidate_total > 0 AND NOT t.deleted AND t.status <> 'cancelled'
           AND l.currency_code = $3 AND t.currency_code = $3
           AND NOT EXISTS (SELECT 1 FROM pay_generation_claims g WHERE g.line_id = l.id)
         ORDER BY l.person_id, t.period_start, l.id`, [companyId, [...new Set(personIds)].sort(), LATE_HOURS_CURRENCY]);
      return rows.map(r => Object.freeze({ lineId: r.id, personId: r.person_id, transferId: r.transfer_id, period: Object.freeze({ start: r.period_start, end: r.period_end }), currencyCode: LATE_HOURS_CURRENCY,
        candidateTotal: r.candidate_total, unallocated: r.unallocated }));
    }, true);
  }

  /** The decision a command recorded, for the actor who recorded it at this company: the receipt. */
  async receipt(actorId: string, companyId: string, command: string): Promise<LateHoursRecord | null> {
    if (!UUID.test(command ?? "")) return null;
    return this.#transaction(async (c) => {
      if (!await this.#policy(c, actorId, companyId)) return null;
      const { rows } = await c.query<{ r: Record<string, string> }>(
        `SELECT jsonb_build_object('command', d.command_id, 'root', d.root_id, 'version', d.work_version, 'person', g.person_id, 'name', (SELECT p.display_name FROM principals p WHERE p.id = g.person_id), 'kind', d.kind,
           'line', d.paid_line_id, 'amount', d.amount::text, 'currency', (SELECT pl.currency_code FROM pay_transfer_lines pl WHERE pl.id = d.paid_line_id), 'reason', d.reason, 'by', d.decided_by, 'at', d.decided_at) AS r
         FROM pay_late_hours_dispositions d JOIN pay_generation_claims g ON g.line_id = d.claim_line_id JOIN pay_transfers t ON t.id = g.transfer_id
         WHERE d.command_id = $1 AND d.decided_by = $2 AND t.company_id = $3`, [command, actorId, companyId]);
      return rows[0] ? record(rows[0].r) : null;
    }, true);
  }

  /**
   * Records what became of one late lineage at the version of its Work Finance reviewed: `paid` by an amount of a
   * line Finance added for that person at that company (never a generated line, never more than the line has left),
   * or `waived` with a reason. The same command id with the same decision returns the same answer.
   */
  async decide(actorId: string, companyId: string, input: LateHoursInput): Promise<LateHoursDecision> {
    const amount = input.kind === "paid" && typeof input.amount === "string" ? lateHoursAmount(input.amount) : undefined;
    if (!actorId || !companyId || !UUID.test(input.rootId ?? "") || !UUID.test(input.command ?? "") || !VERSION.test(input.version ?? "")
      || (input.kind === "paid" ? !input.lineId || typeof input.lineId !== "string" || !amount
        : input.kind !== "waived" || typeof input.reason !== "string" || !input.reason.trim() || input.reason.length > 500)) {
      return { kind: "refused", code: "invalid_input" };
    }
    try { return await this.#decide(actorId, companyId, input, amount ?? null); }
    catch (error) {
      // The command lock makes this unreachable; should a command id still meet its unique index, it is a conflict, not an outage.
      const e = error as { code?: string; constraint?: string };
      if (e.code === "23505" && e.constraint === "pay_late_hours_dispositions_pkey") return { kind: "refused", code: "command_conflict" };
      // The insert check (0563) names each refusal. The transaction is rolled back by now, so nothing was recorded.
      const refused = e.code === "23514" && e.constraint ? TRIGGER_REFUSALS.get(e.constraint) : undefined;
      if (refused) return { kind: "refused", code: refused };
      throw error;
    }
  }

  async #decide(actorId: string, companyId: string, input: LateHoursInput, amount: string | null): Promise<LateHoursDecision> {
    return this.#transaction(async (c): Promise<LateHoursDecision> => {
      if (!await this.#policy(c, actorId, companyId)) return { kind: "refused", code: "not_found" };
      // One use of a command id at a time, then one decision at a time per lineage (the lock generation's root
      // reservation also takes, migration 0563). A replay is answered from the stored row, and only when it is the
      // same decision in every detail.
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 5631))", [input.command]);
      await c.query("SELECT pay_late_hours_lineage_lock($1::text)", [input.rootId]);
      const reason = input.kind === "waived" ? input.reason.trim() : null, lineId = input.kind === "paid" ? input.lineId : null;
      // The company is the claim's, as receipt() reads it: a replay under another company is another decision.
      const replay = (await c.query<{ root_id: string; work_version: string; kind: "paid" | "waived"; decided_by: string; paid_line_id: string | null; amount: string | null; reason: string | null; company_id: string }>(
        `SELECT d.root_id, d.work_version, d.kind, d.decided_by, d.paid_line_id, d.amount::text, d.reason, t.company_id FROM pay_late_hours_dispositions d
         JOIN pay_generation_claims g ON g.line_id = d.claim_line_id JOIN pay_transfers t ON t.id = g.transfer_id WHERE d.command_id = $1`, [input.command])).rows[0];
      if (replay) return replay.company_id === companyId && replay.root_id === input.rootId && replay.work_version === input.version && replay.decided_by === actorId && replay.kind === input.kind
        && replay.paid_line_id === lineId && replay.amount === amount && replay.reason === reason
        ? { kind: "decided", rootId: replay.root_id, disposition: replay.kind } : { kind: "refused", code: "command_conflict" };
      const late = (await lateHoursOf(c, companyId, input.rootId))[0];
      if (!late) return { kind: "refused", code: "not_late" };
      // Finance decided on what it saw; if the Work changed since, it must look again.
      if (late.version !== input.version) return { kind: "refused", code: "stale" };
      // Paid only in KWD, for a KWD claim, from a KWD line on a KWD transfer: amounts are never converted.
      if (lineId !== null && late.currencyCode !== LATE_HOURS_CURRENCY) return { kind: "refused", code: "invalid_line" };
      if (lineId !== null) {
        // The transfer first, FOR SHARE, then the line FOR UPDATE: the order every line edit takes them in
        // (PostgresPayLinesStore), so an edit and a decision wait for each other instead of deadlocking. Both are held
        // until COMMIT: another decision on the line waits and is allocated after this one, and an edit or a cancel
        // waits, then meets the disposition (0563 keeps both).
        const transfer = (await c.query<{ id: string }>(`SELECT t.id FROM pay_transfers t WHERE t.id = (SELECT l.transfer_id FROM pay_transfer_lines l WHERE l.id = $1)
          AND t.company_id = $2 AND t.currency_code = $3 AND NOT t.deleted AND t.status <> 'cancelled' FOR SHARE OF t`, [lineId, companyId, LATE_HOURS_CURRENCY])).rows[0];
        const line = transfer && (await c.query<{ candidate_total: string }>(`SELECT l.candidate_total::text FROM pay_transfer_lines l
          WHERE l.id = $1 AND l.transfer_id = $2 AND l.person_id = $3 AND l.currency_code = $4 AND l.candidate_total > 0
            AND NOT EXISTS (SELECT 1 FROM pay_generation_claims g WHERE g.line_id = l.id) FOR UPDATE OF l`,
        [lineId, transfer.id, late.personId, LATE_HOURS_CURRENCY])).rows[0];
        if (!line) return { kind: "refused", code: "invalid_line" };
        // What the line has left, read in its own statement now that the line is held, so decisions on it that
        // committed while this one waited are counted.
        const fits = (await c.query<{ fits: boolean }>(`SELECT $2::numeric <= $3::numeric - COALESCE(sum(d.amount), 0) AS fits
          FROM pay_late_hours_dispositions d WHERE d.paid_line_id = $1`, [lineId, amount, line.candidate_total])).rows[0]!;
        if (!fits.fits) return { kind: "refused", code: "over_allocated" };
      }
      await c.query(`INSERT INTO pay_late_hours_dispositions(command_id, root_id, work_version, claim_line_id, kind, paid_line_id, amount, reason, decided_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [input.command, input.rootId, input.version, late.claimLineId, input.kind, lineId, amount, reason, actorId]);
      return { kind: "decided", rootId: input.rootId, disposition: input.kind };
    });
  }

  async #transaction<T>(work: (client: pg.PoolClient) => Promise<T>, rollback = false): Promise<T> {
    const client = await this.#pool.connect();
    let broken = false;
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query(rollback ? "ROLLBACK" : "COMMIT");
      return result;
    } catch (error) { await client.query("ROLLBACK").catch(() => { broken = true; }); throw error; }
    finally { client.release(broken); }
  }
}
