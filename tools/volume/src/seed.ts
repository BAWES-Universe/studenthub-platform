import pg from "pg";
import { plannedRows, type VolumePlan } from "./plan.js";

/**
 * Fills a database of its own, freshly migrated, with the synthetic rows of `plan` (release row X-5). Synthetic only:
 * every name reads "Synthetic ...", there are no e-mail addresses, phone numbers, civil ids or bank details, and no
 * legacy or staging data is read.
 *
 * The rows are written in bulk (INSERT ... SELECT over generate_series) with row triggers off for the loading session
 * (session_replication_role = replica, which needs a superuser on the run's own database). That skips the lifecycle and
 * append-only guards, which only check how rows change and not how pages read them, and also the foreign key
 * triggers, so after loading the seeder checks every foreign key of every seeded table itself and refuses the data if
 * any row points at nothing. CHECK and UNIQUE constraints stay on throughout. Then it ANALYZEs, so the planner sees the
 * volume, and returns each table's row count, which must equal the plan's.
 *
 * Shape (ids are deterministic, so two runs of one plan write the same rows):
 * - StudentHub (root) with `companies` companies under it; company 1 is the largest (a tenth of the stores, so a tenth
 *   of the people) and has `heavyMonths` months of transfers, native and legacy each.
 * - Person 1 works at company 1's first store, has `heavySessions` sessions (one a day back from yesterday) and a pay
 *   line in each of company 1's transfers: the heaviest /pay and /work/history reader.
 * - The first `contracts` people have an active hourly contract (1.250 KWD an hour) and a placement; their sessions
 *   are imported legacy history except the newest two, which are native (the newest pending, the rest approved, one in
 *   twenty rejected). `decisions` of the decided sessions have a decision row.
 * - Each company's newest native transfer is a draft, the one before it is payment sent, the rest complete; every one
 *   but the draft has an invoice. One line in a hundred records 1.000 an hour, so it differs from today's contract.
 */
export interface SeedResult { readonly rows: Record<string, number>; readonly seconds: number }
export interface SeedPersonas {
  /** StudentHub's finance, staff and admin (subtree on root). */
  readonly operator: string;
  /** Owner of company 1. */
  readonly owner: string;
  /** Person 1. */
  readonly heavy: string;
  readonly largestCompany: string;
}
export const PERSONAS: SeedPersonas = Object.freeze({ operator: "x5-operator", owner: "x5-owner", heavy: "x5p-1", largestCompany: "x5co-1" });

const HEX = (seed: string) => `md5(${seed}) || md5('x5' || ${seed})`;
const UUID = (seed: string) => `md5(${seed})::uuid`;

/** The statements, in order, each with its plan parameters bound by name. */
export function seedStatements(p: VolumePlan): readonly string[] {
  const C = p.companies, S = p.stores, P = p.people, K = p.contracts, H = p.heavySessions, M = p.heavyMonths;
  const T = p.transfers, LT = p.legacyTransfers;
  return [
    // Helpers that live only for this session.
    `CREATE FUNCTION pg_temp.x5_company(s int) RETURNS int LANGUAGE sql IMMUTABLE AS $$ SELECT CASE WHEN s <= greatest(1, ${S} / 10) THEN 1 ELSE 2 + (s % ${C - 1}) END $$`,
    `CREATE FUNCTION pg_temp.x5_store(p int) RETURNS int LANGUAGE sql IMMUTABLE AS $$ SELECT ((p - 1) % ${S}) + 1 $$`,
    // A person's name has letters only (profile names are words): 123 reads "Synthetic Bcd".
    `CREATE FUNCTION pg_temp.x5_name(p int) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT 'Synthetic ' || initcap(translate(p::text, '0123456789', 'abcdefghij')) $$`,
    `CREATE TEMP TABLE x5_today AS SELECT ((clock_timestamp() AT TIME ZONE 'Asia/Kuwait')::date) AS d`,
    `INSERT INTO catalogue_items(id, catalogue_type, name, normalized_name, code, status, created_by_ref, updated_by_ref, created_at, updated_at)
      VALUES (${UUID("'x5-kwd'")}, 'currency', 'Kuwaiti dinar', 'kuwaiti dinar', 'KWD', 'active', repeat('a', 64), repeat('a', 64), now(), now())`,
    `INSERT INTO organizations(id, name, parent_org_id) VALUES ('root', 'StudentHub', NULL)`,
    `INSERT INTO organizations(id, name, parent_org_id) SELECT 'x5co-' || i, 'Synthetic Company ' || i || ' legal', 'root' FROM generate_series(1, ${C}) i`,
    `INSERT INTO organization_profiles(org_id, name_en) SELECT 'x5co-' || i, 'Synthetic Company ' || i FROM generate_series(1, ${C}) i`,
    `INSERT INTO organization_stores(id, org_id, name, created_by_ref, updated_by_ref, created_at, updated_at)
      SELECT ${UUID("'x5-store-' || s")}, 'x5co-' || pg_temp.x5_company(s), 'Synthetic Store ' || s, repeat('a', 64), repeat('a', 64), now(), now() FROM generate_series(1, ${S}) s`,
    `INSERT INTO principals(id, display_name) VALUES ('${PERSONAS.operator}', 'Synthetic Operator'), ('${PERSONAS.owner}', 'Synthetic Owner')`,
    `INSERT INTO grants(principal_id, org_id, role, scope) VALUES ('${PERSONAS.operator}', 'root', 'finance', 'subtree'), ('${PERSONAS.operator}', 'root', 'staff', 'subtree'),
      ('${PERSONAS.operator}', 'root', 'admin', 'subtree'), ('${PERSONAS.owner}', '${PERSONAS.largestCompany}', 'org-owner', 'subtree')`,
    `INSERT INTO principals(id, display_name) SELECT 'x5p-' || p, pg_temp.x5_name(p) FROM generate_series(1, ${P}) p`,
    `INSERT INTO person_profiles(principal_id, display_name, display_name_written_at, gender, gender_written_at, job_search_status, job_search_status_written_at)
      SELECT 'x5p-' || p, pg_temp.x5_name(p), now(), CASE WHEN p % 2 = 0 THEN 'female' ELSE 'male' END, now(),
        CASE WHEN p % 3 = 0 THEN 'not_looking' ELSE 'active' END, now() FROM generate_series(1, ${P}) p`,
    `INSERT INTO legacy_account_links(principal_id, legacy_candidate_id, linked_at, linked_by_ref, method)
      SELECT 'x5p-' || p, p::text, now(), repeat('a', 64), 'staff' FROM generate_series(1, ${P}) p`,
    `INSERT INTO candidate_profile_records(id, owner_principal_id, kind, status, fields, created_at, updated_at)
      SELECT ${UUID("'x5-rec-' || r")}, 'x5p-' || (((r - 1) % ${P}) + 1), CASE WHEN r % 2 = 0 THEN 'experience' ELSE 'education' END, 'active',
        jsonb_build_object('title', 'Synthetic record ' || r), now(), now() FROM generate_series(1, ${p.profileRecords}) r`,
    // Contracts and placements: person p (p <= K) at their home store.
    `INSERT INTO pay_contracts(id, candidate_principal_id, company_org_id, store_id, pay_model, start_date, end_date, currency_id, transfer_cost, auto_generate, status,
        candidate_hourly_rate, company_hourly_rate, created_at, updated_at)
      SELECT ${UUID("'x5-ct-' || p")}, 'x5p-' || p, 'x5co-' || pg_temp.x5_company(pg_temp.x5_store(p)), (${UUID("'x5-store-' || pg_temp.x5_store(p)")})::text, 'hourly',
        date '2022-01-01', NULL, ${UUID("'x5-kwd'")}, 0, false, 'active', 1.250, 2.000, now(), now() FROM generate_series(1, ${K}) p`,
    `INSERT INTO work_assignments(id, person_principal_id, org_id, store_id, pay_contract_id, contract_resolution, start_date, source, legacy_ref, legacy_digest, created_at, updated_at)
      SELECT ${UUID("'x5-wa-' || p")}, 'x5p-' || p, 'x5co-' || pg_temp.x5_company(pg_temp.x5_store(p)), ${UUID("'x5-store-' || pg_temp.x5_store(p)")}, ${UUID("'x5-ct-' || p")},
        jsonb_build_object('version', 'studenthub.pay-rate-resolution.v1', 'steps', jsonb_build_array('imported_from_legacy'), 'contractId', ${UUID("'x5-ct-' || p")}),
        date '2022-01-01', 'import', 'x5wa-' || p, ${HEX("'x5wa-' || p")}, now(), now() FROM generate_series(1, ${K}) p`,
    // Sessions: g <= H are person 1's, one a day; the rest go round the other contracted people, about a month apart.
    `CREATE TEMP TABLE x5_sessions AS
      SELECT g, CASE WHEN g <= ${H} THEN 1 ELSE 2 + ((g - ${H} - 1) % ${K - 1}) END AS p,
        CASE WHEN g <= ${H} THEN g - 1 ELSE (g - ${H} - 1) / ${K - 1} END AS k FROM generate_series(1, ${p.sessions}) g`,
    `INSERT INTO work_sessions(id, assignment_id, person_principal_id, org_id, store_id, work_date, started_at, ended_at, source, status, flags,
        legacy_ref, legacy_digest, created_by, status_changed_at, created_at, updated_at)
      SELECT ${UUID("'x5-ws-' || g")}, ${UUID("'x5-wa-' || p")}, 'x5p-' || p, 'x5co-' || pg_temp.x5_company(pg_temp.x5_store(p)), ${UUID("'x5-store-' || pg_temp.x5_store(p)")},
        w.d, (w.d + time '09:00') AT TIME ZONE 'Asia/Kuwait', (w.d + time '13:00') AT TIME ZONE 'Asia/Kuwait',
        CASE WHEN k < 2 THEN 'manual' ELSE 'import' END,
        CASE WHEN k = 0 THEN 'pending' WHEN g % 20 = 0 THEN 'rejected' ELSE 'approved' END, '{}'::text[],
        CASE WHEN k < 2 THEN NULL ELSE 'x5ws-' || g END, CASE WHEN k < 2 THEN NULL ELSE ${HEX("'x5ws-' || g")} END,
        CASE WHEN k < 2 THEN 'x5p-' || p END, now(), now(), now()
      FROM x5_sessions CROSS JOIN LATERAL (SELECT (SELECT d FROM x5_today) - 1 - CASE WHEN p = 1 THEN k ELSE k * 29 + p % 29 END AS d) w`,
    `INSERT INTO work_decisions(id, org_id, store_id, person_principal_id, work_date, scope, outcome, session_ids, decided_by, decided_at, legacy_ref, legacy_digest)
      SELECT ${UUID("'x5-wd-' || s.id::text")}, s.org_id, s.store_id, s.person_principal_id, s.work_date, 'session', s.status, ARRAY[s.id], ${`'${PERSONAS.operator}'`},
        s.ended_at + interval '1 day', CASE WHEN s.source = 'import' THEN 'x5wd-' || s.legacy_ref END,
        CASE WHEN s.source = 'import' THEN ${HEX("'x5wd-' || s.legacy_ref")} END
      FROM (SELECT * FROM work_sessions WHERE status <> 'pending' ORDER BY work_date DESC, id LIMIT ${p.decisions}) s`,
    `UPDATE work_sessions s SET decision_id = d.id FROM work_decisions d WHERE s.id = d.session_ids[1]`,
    // Who works for each company, for the pay lines (contracted people only, in person order).
    `CREATE TEMP TABLE x5_staff AS SELECT c, row_number() OVER (PARTITION BY c ORDER BY p) - 1 AS i, count(*) OVER (PARTITION BY c) AS n, p, s
      FROM (SELECT pg_temp.x5_company(pg_temp.x5_store(p)) AS c, p, pg_temp.x5_store(p) AS s FROM generate_series(1, ${K}) p) x`,
    // Native transfers: t <= M are company 1's, month t - 1 back; the rest go round the other companies.
    `CREATE TEMP TABLE x5_transfers AS
      SELECT t, CASE WHEN t <= ${M} THEN 1 ELSE 2 + ((t - ${M} - 1) % ${C - 1}) END AS c,
        CASE WHEN t <= ${M} THEN t - 1 ELSE (t - ${M} - 1) / ${C - 1} END AS m FROM generate_series(1, ${T}) t`,
    `INSERT INTO pay_transfers(id, company_id, period_start, period_end, currency_code, status, deleted, version, payment_received_on)
      SELECT ${UUID("'x5-tr-' || t")}::text, 'x5co-' || c, w.s, (w.s + interval '1 month' - interval '1 day')::date, 'KWD',
        CASE WHEN m = 0 THEN 'draft' WHEN m = 1 THEN 'payment_sent' ELSE 'complete' END, false, 0, CASE WHEN m >= 1 THEN w.s + 40 END
      FROM x5_transfers CROSS JOIN LATERAL (SELECT (date_trunc('month', (SELECT d FROM x5_today)) - make_interval(months => m + 1))::date AS s) w`,
    // Lines: person 1 in each of company 1's transfers, then the rest round every transfer and each company's other staff.
    `INSERT INTO pay_transfer_lines(id, transfer_id, person_id, store_id, currency_code, candidate_total, company_total, note, calculation, paid)
      SELECT 'x5-line-' || l, ${UUID("'x5-tr-' || x.t")}::text, 'x5p-' || f.p, ${UUID("'x5-store-' || f.s")}, 'KWD', 50.000, 80.000, 'synthetic',
        jsonb_build_object('input', jsonb_build_object('rate', jsonb_build_object('payModel', 'hourly', 'candidateHourlyRate', CASE WHEN l % 100 = 0 THEN '1.000' ELSE '1.250' END))),
        x.m >= 2
      FROM (SELECT l, CASE WHEN l <= ${M} THEN l ELSE 1 + ((l - ${M} - 1) % ${T}) END AS t,
              CASE WHEN l <= ${M} THEN -1 ELSE (l - ${M} - 1) / ${T} END AS j FROM generate_series(1, ${p.transferLines}) l) q
      JOIN x5_transfers x ON x.t = q.t
      JOIN x5_staff f ON f.c = x.c AND f.i = CASE WHEN q.j < 0 THEN 0 ELSE (q.j + 1) % f.n END`,
    `INSERT INTO transfer_invoice(invoice_number, transfer_id, org_id, currency_code, invoice_date, total, line_count, lines_hash, status, paid_at, deleted, issued_at)
      SELECT 'SH-' || to_char(t.period_end, 'YYYY-MM') || '-' || lpad(x.t::text, 6, '0'), t.id, t.company_id, 'KWD', t.period_end, coalesce(a.total, 0), coalesce(a.n, 0),
        ${HEX("t.id")}, CASE WHEN t.status = 'complete' THEN 'paid' ELSE 'unpaid' END, CASE WHEN t.status = 'complete' THEN t.payment_received_on::timestamptz END, false,
        t.period_end::timestamptz + interval '1 day'
      FROM x5_transfers x JOIN pay_transfers t ON t.id = ${UUID("'x5-tr-' || x.t")}::text
      LEFT JOIN (SELECT transfer_id, sum(company_total) AS total, count(*)::int AS n FROM pay_transfer_lines GROUP BY transfer_id) a ON a.transfer_id = t.id
      WHERE x.m >= 1`,
    // Legacy pay history: older months than the native transfers, the same way round.
    `CREATE TEMP TABLE x5_legacy AS
      SELECT t, CASE WHEN t <= ${M} THEN 1 ELSE 2 + ((t - ${M} - 1) % ${C - 1}) END AS c,
        ${M} + CASE WHEN t <= ${M} THEN t - 1 ELSE (t - ${M} - 1) / ${C - 1} END AS m FROM generate_series(1, ${LT}) t`,
    `INSERT INTO legacy_pay_history_transfers(legacy_ref, legacy_transfer_id, source, org_id, period_start, period_end, currency_code, legacy_status, candidate_total, company_total, digest, imported_at)
      SELECT 'lht:' || t, t::text, 'legacy', 'x5co-' || c, w.s, (w.s + interval '1 month' - interval '1 day')::date, 'KWD', 'complete', 0, 0, ${HEX("'lht:' || t")}, now()
      FROM x5_legacy CROSS JOIN LATERAL (SELECT (date_trunc('month', (SELECT d FROM x5_today)) - make_interval(months => m + 1))::date AS s) w`,
    `INSERT INTO legacy_pay_history_lines(legacy_ref, legacy_line_id, transfer_ref, source, person_id, store_id, org_id, currency_code, candidate_total, company_total,
        contract_type, paid, settled, arithmetic, digest, imported_at)
      SELECT 'lhl:' || l, l::text, 'lht:' || x.t, 'legacy', 'x5p-' || f.p, ${UUID("'x5-store-' || f.s")}, 'x5co-' || x.c, 'KWD', 50.000, 80.000, 'HOURLY', true, true, 'formula',
        ${HEX("'lhl:' || l")}, now()
      FROM (SELECT l, CASE WHEN l <= ${M} THEN l ELSE 1 + ((l - ${M} - 1) % ${LT}) END AS t,
              CASE WHEN l <= ${M} THEN -1 ELSE (l - ${M} - 1) / ${LT} END AS j FROM generate_series(1, ${p.legacyLines}) l) q
      JOIN x5_legacy x ON x.t = q.t
      JOIN x5_staff f ON f.c = x.c AND f.i = CASE WHEN q.j < 0 THEN 0 ELSE (q.j + 1) % f.n END`,
    `UPDATE legacy_pay_history_transfers h SET candidate_total = a.c, company_total = a.k
      FROM (SELECT transfer_ref, sum(candidate_total) AS c, sum(company_total) AS k FROM legacy_pay_history_lines GROUP BY transfer_ref) a WHERE a.transfer_ref = h.legacy_ref`,
    // Recruit: requests at companies' stores (company 1 has a tenth), each with suggested people and invitations.
    `INSERT INTO recruit_requests(id, org_id, store_id, created_by_principal_id, position_title, description, compensation_text, position_type, headcount, gender, priority,
        status, close_reason, created_at, updated_at)
      SELECT ${UUID("'x5-rq-' || r")}, 'x5co-' || pg_temp.x5_company(s), ${UUID("'x5-store-' || s")}, '${PERSONAS.operator}', 'Synthetic role ' || r, 'Synthetic request ' || r,
        '1.250 KWD an hour', 'part_time', 2, 'any', 0,
        (ARRAY['draft', 'open', 'filling', 'filled', 'closed'])[1 + r % 5], CASE WHEN r % 5 = 4 THEN 'fulfilled' END,
        now() - make_interval(days => r % 900), now() - make_interval(days => r % 900)
      FROM generate_series(1, ${p.requests}) r CROSS JOIN LATERAL (SELECT ((r * 7 - 1) % ${S}) + 1 AS s) w`,
    `INSERT INTO recruit_pipeline_cards(id, request_id, person_principal_id, stage, created_at, updated_at)
      SELECT ${UUID("'x5-pc-' || c")}, ${UUID("'x5-rq-' || (((c - 1) % " + p.requests + ") + 1)")},
        'x5p-' || (1 + (((((c - 1) % ${p.requests}) + 1) * 13 + (c - 1) / ${p.requests}) % ${P})),
        (ARRAY['suggested', 'contacted', 'interviewing', 'offered', 'withdrawn'])[1 + c % 5], now(), now() FROM generate_series(1, ${p.pipelineCards}) c`,
    `INSERT INTO recruit_invitations(id, request_id, person_principal_id, invited_by_principal_id, status, created_at, updated_at)
      SELECT ${UUID("'x5-iv-' || v")}, ${UUID("'x5-rq-' || (((v - 1) % " + p.requests + ") + 1)")},
        'x5p-' || (1 + (((((v - 1) % ${p.requests}) + 1) * 17 + 5 + (v - 1) / ${p.requests}) % ${P})), '${PERSONAS.operator}',
        CASE WHEN v % 2 = 0 THEN 'seen' ELSE 'sent' END, now(), now() FROM generate_series(1, ${p.invitations}) v`,
  ];
}

/** Every single- or multi-column foreign key of `tables`, as a query counting the rows that point at nothing. */
async function orphanChecks(client: pg.ClientBase | pg.Pool, tables: readonly string[]): Promise<{ name: string; sql: string }[]> {
  const { rows } = await client.query<{ name: string; child: string; parent: string; cc: string[]; pc: string[] }>(
    `SELECT c.conname AS name, c.conrelid::regclass::text AS child, c.confrelid::regclass::text AS parent,
       (SELECT array_agg(a.attname::text ORDER BY k.n) FROM unnest(c.conkey) WITH ORDINALITY k(attnum, n) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum) AS cc,
       (SELECT array_agg(a.attname::text ORDER BY k.n) FROM unnest(c.confkey) WITH ORDINALITY k(attnum, n) JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.attnum) AS pc
     FROM pg_constraint c WHERE c.contype = 'f' AND c.conrelid::regclass::text = ANY($1) ORDER BY 1`, [tables]);
  const q = (s: string) => `"${s.replaceAll("\"", "\"\"")}"`;
  return rows.map((r) => ({
    name: `${r.child}.${r.name}`,
    sql: `SELECT count(*)::int AS n FROM ${r.child} x WHERE ${r.cc.map((c) => `x.${q(c)} IS NOT NULL`).join(" AND ")}
      AND NOT EXISTS (SELECT 1 FROM ${r.parent} y WHERE ${r.cc.map((c, i) => `y.${q(r.pc[i]!)} = x.${q(c)}`).join(" AND ")})`,
  }));
}

/** "table.constraint: rows" for each foreign key of `tables` that has rows pointing at nothing; empty when none does. */
export async function foreignKeyOrphans(client: pg.ClientBase | pg.Pool, tables: readonly string[]): Promise<string[]> {
  const orphans: string[] = [];
  for (const check of await orphanChecks(client, tables)) {
    const { rows: [r] } = await client.query<{ n: number }>(check.sql);
    if (r!.n > 0) orphans.push(`${check.name}: ${r!.n}`);
  }
  return orphans;
}

export async function seedVolume(pool: pg.Pool, plan: VolumePlan, log: (line: string) => void = () => undefined): Promise<SeedResult> {
  const started = performance.now();
  const client = await pool.connect();
  try {
    const { rows: [su] } = await client.query<{ su: boolean }>("SELECT rolsuper AS su FROM pg_roles WHERE rolname = current_user");
    if (!su?.su) throw new Error("volume seed: the run's database user must be a superuser (row triggers are off while loading)");
    const planned = plannedRows(plan);
    const tables = Object.keys(planned);
    const { rows: [empty] } = await client.query<{ n: number }>(`SELECT (${tables.map((t) => `(SELECT count(*) FROM ${t})`).join(" + ")})::int AS n`);
    if (empty!.n !== 0) throw new Error("volume seed: the database is not empty; seed only a freshly migrated database of the run's own");
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    for (const sql of seedStatements(plan)) {
      const at = performance.now();
      const r = await client.query(sql);
      log(`${(sql.trim().split(/\s+/).slice(0, 3).join(" "))}: ${r.rowCount ?? 0} rows, ${Math.round(performance.now() - at)} ms`);
    }
    await client.query("SET LOCAL session_replication_role = origin");
    const orphans = await foreignKeyOrphans(client, tables);
    if (orphans.length) throw new Error(`volume seed: rows point at nothing (${orphans.join("; ")})`);
    await client.query("COMMIT");
    await client.query("ANALYZE");
    const rows: Record<string, number> = {};
    for (const t of tables) rows[t] = (await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`)).rows[0]!.n;
    const wrong = tables.filter((t) => rows[t] !== planned[t]);
    if (wrong.length) throw new Error(`volume seed: row counts differ from the plan (${wrong.map((t) => `${t} ${rows[t]} != ${planned[t]}`).join("; ")})`);
    return { rows, seconds: Math.round((performance.now() - started) / 100) / 10 };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
