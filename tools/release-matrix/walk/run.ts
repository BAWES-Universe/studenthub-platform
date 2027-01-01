/**
 * `node dist/tools/release-matrix/walk/run.js` runs the staging walk on the staging host, through a Hermes card.
 *
 * Env:
 * - WALK_DATABASE_URL: the staging platform database (the gateway's own; never the legacy mirror).
 * - WALK_RUN: the run number (digits); it tags every person and row the run makes (`sw<run>`).
 * - WALK_REVISION: the full main commit the dist was built from.
 * - WALK_SCREENS: optional, matrix screen ids (comma separated); default every journey.
 * - WALK_RESULT_PATH: default /var/lib/staging-walk/last-walk.json (mode 0600).
 * - WALK_ORIGIN: only for a local proof against a loopback gateway; staging is the default and only remote origin.
 * - WALK_CHROMIUM: optional Chromium executable for a local proof.
 *
 * Prints one receipt line per case (ids and codes only). Exits 0 only when every case passed and the cleanup left
 * no session, grant or store access; 3 otherwise; 2 on a refused config.
 */

import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { STAGING_ORIGIN } from "../../legacy-import/src/twin/staging.js";
import { RUN, SCREEN, refusalOnlyScreens, verifiedScreens, walk, walkReceipt, type BrowserPort, type Journey, type SeedPort } from "./harness.js";

interface Queryable { query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }> }

/** The origin to walk: staging, or a loopback gateway for a local proof. Anything else is refused. */
export function walkOrigin(value: string | undefined): string {
  if (value === undefined || value === "") return STAGING_ORIGIN;
  let at: URL;
  try { at = new URL(value); } catch { throw new Error("walk.config.origin"); }
  if (at.protocol !== "https:" || at.origin !== value || !["localhost", "127.0.0.1", "[::1]"].includes(at.hostname)) throw new Error("walk.config.origin");
  return value;
}

/** Every lane file under walk/lanes (source, plain ESM), in name order. */
export async function loadJourneys(lanesDir: string): Promise<Journey[]> {
  const files = readdirSync(lanesDir).filter((f) => /^[a-z][a-z0-9-]*\.mjs$/.test(f)).sort();
  const all: Journey[] = [];
  for (const file of files) {
    const mod = await import(pathToFileURL(path.join(lanesDir, file)).href) as { journeys?: unknown };
    if (!Array.isArray(mod.journeys)) throw new Error("walk.config.laneFile");
    all.push(...(mod.journeys as Journey[]));
  }
  return all;
}

export function selectJourneys(all: readonly Journey[], screens: string | undefined): Journey[] {
  if (screens === undefined || screens === "") return [...all];
  const wanted = screens.split(",");
  if (!wanted.every((s) => SCREEN.test(s))) throw new Error("walk.config.screens");
  const picked = all.filter((j) => wanted.includes(j.screen));
  if (!wanted.every((s) => picked.some((j) => j.screen === s))) throw new Error("walk.config.screens");
  return picked;
}

/** The seed port over the platform database. Grants go through PostgresAuthzStore, so they are audited. */
/**
 * `ungranted` is the local proof's negative control: no staff or owner grant and no store access, so journeys that need
 * them must fail.
 */
export async function postgresSeed(pool: Queryable, root: string, options: { readonly ungranted?: boolean } = {}): Promise<SeedPort> {
  const { PostgresAuthzStore, PostgresLoginStore } = await import("@studenthub/db");
  const { createPrincipal } = await import("@studenthub/contracts");
  const authz = new PostgresAuthzStore(pool as never), login = new PostgresLoginStore(pool as never, { sessionTtlSeconds: 900 });
  const actor = (tag: string) => createHash("sha256").update(`staging-walk:${tag}`).digest("hex");
  return {
    async seed(tag, personas, company, store) {
      for (const p of Object.values(personas)) await authz.registerPrincipal(createPrincipal({ id: p.id, email: p.email, displayName: p.name }));
      await pool.query("INSERT INTO organizations (id, name, parent_org_id) VALUES ($1, $2, $3)", [company.orgId, company.name, root]);
      await pool.query("INSERT INTO organization_stores (id, org_id, name, created_by_ref, updated_by_ref) VALUES ($1, $2, $3, $4, $4)",
        [store.storeId, company.orgId, store.name, actor(tag)]);
      await authz.grantMany(personas.candidate.id, [{ orgId: root, role: "candidate", scope: "self" }]);
      if (!options.ungranted) {
        await authz.grantMany(personas.staff.id, [{ orgId: root, role: "staff", scope: "subtree" }]);
        await authz.grantMany(personas.owner.id, [{ orgId: company.orgId, role: "org-owner", scope: "subtree" }]);
        await pool.query("INSERT INTO store_manager_access (id, org_id, store_id, principal_id, granted_by) VALUES (gen_random_uuid(), $1, $2, $3, $4)",
          [company.orgId, store.storeId, personas.manager.id, personas.owner.id]);
      }
      // The run candidate placed at the run's store, as staff place a person (O-07, M-02, M-05). It starts the day before
      // Kuwait's today, so the cleanup can end it before today: an end date is inclusive, and one on today keeps it in effect.
      const { rows: [placed] } = await pool.query(
        `INSERT INTO work_assignments (id, person_principal_id, org_id, store_id, contract_resolution, start_date, source, created_by)
         VALUES (gen_random_uuid(), $1, $2, $3, '{}'::jsonb, (now() AT TIME ZONE 'Asia/Kuwait')::date - 1, 'staff', $4) RETURNING id::text`,
        [personas.candidate.id, company.orgId, store.storeId, personas.staff.id]);
      return { placement: { personId: personas.candidate.id, assignmentId: String(placed.id) }, operatorOrgId: root };
    },
    async unseed(ids) {
      const { rows } = await pool.query("SELECT principal_id, org_id, role FROM grants WHERE principal_id = ANY($1::text[])", [ids]);
      for (const id of ids) {
        const mine = rows.filter((r) => r.principal_id === id).map((r) => ({ orgId: String(r.org_id), role: String(r.role) }));
        if (mine.length) await authz.revokeMany(id, mine);
      }
      await pool.query("UPDATE store_manager_access SET revoked_at = clock_timestamp(), revoked_by = 'staging-walk' WHERE principal_id = ANY($1::text[]) AND revoked_at IS NULL", [ids]);
      await pool.query("DELETE FROM login_sessions WHERE person_id = ANY($1::text[])", [ids]);
      // Every placement of the run's people still in effect ends the day before Kuwait's today (its start day), so the run
      // leaves no one placed today.
      await pool.query(`UPDATE work_assignments SET end_date = GREATEST(start_date, (now() AT TIME ZONE 'Asia/Kuwait')::date - 1), updated_at = clock_timestamp()
        WHERE person_principal_id = ANY($1::text[]) AND (end_date IS NULL OR end_date >= (now() AT TIME ZONE 'Asia/Kuwait')::date)`, [ids]);
    },
    putSession: (token, id) => login.sessions.put({ id: token, personId: id }),
    deleteSession: (token) => login.sessions.delete(token),
    async leftovers(ids) {
      const { rows } = await pool.query(
        `SELECT (SELECT count(*) FROM login_sessions WHERE person_id = ANY($1::text[]))::int AS sessions,
                (SELECT count(*) FROM grants WHERE principal_id = ANY($1::text[]))::int AS grants,
                (SELECT count(*) FROM store_manager_access WHERE principal_id = ANY($1::text[]) AND revoked_at IS NULL)::int
                  + (SELECT count(*) FROM work_assignments WHERE person_principal_id = ANY($1::text[])
                       AND (end_date IS NULL OR end_date >= (now() AT TIME ZONE 'Asia/Kuwait')::date))::int AS store_access`, [ids]);
      const r = rows[0] ?? {};
      return { sessions: Number(r.sessions ?? -1), grants: Number(r.grants ?? -1), storeAccess: Number(r.store_access ?? -1) };
    },
  };
}

export async function main(env: NodeJS.ProcessEnv, lanesDir: string): Promise<number> {
  let origin: string, journeys: Journey[];
  const run = env.WALK_RUN ?? "", revision = env.WALK_REVISION ?? "";
  try {
    origin = walkOrigin(env.WALK_ORIGIN);
    journeys = selectJourneys(await loadJourneys(lanesDir), env.WALK_SCREENS);
    if (!RUN.test(run)) throw new Error("walk.config.run");
    if (!/^[0-9a-f]{40}$/.test(revision)) throw new Error("walk.config.revision");
    if (!env.WALK_DATABASE_URL) throw new Error("walk.config.database");
  } catch (error) {
    const message = error instanceof Error && /^walk\.config\.[A-Za-z]+$/.test(error.message) ? error.message : "walk.config.error";
    console.error(`staging-walk: ${message}`);
    return 2;
  }
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: env.WALK_DATABASE_URL, max: 2 });
  pool.on("error", () => undefined);
  const { DEFAULT_OPERATOR_ORG_IDS } = await import("@studenthub/organizations");
  const { chromium } = await import("playwright");
  const browser = await chromium.launch(env.WALK_CHROMIUM ? { executablePath: env.WALK_CHROMIUM } : {});
  try {
    const db = await postgresSeed(pool, DEFAULT_OPERATOR_ORG_IDS[0]!);
    const result = await walk(journeys, { run, revision, origin, db, browser: browser as unknown as BrowserPort });
    const out = env.WALK_RESULT_PATH || "/var/lib/staging-walk/last-walk.json";
    mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
    writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
    chmodSync(out, 0o600);
    for (const line of walkReceipt(result)) console.log(line);
    const verified = verifiedScreens(result);
    console.log(`walk verified=${verified.join(",") || "none"}`);
    console.log(`walk refusalOnly=${refusalOnlyScreens(result).join(",") || "none"} (not verified)`);
    return result.cases.every((c) => c.status === "pass") && verified.length > 0 ? 0 : 3;
  } finally {
    await browser.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const lanes = path.resolve(process.env.WALK_LANES_DIR || "tools/release-matrix/walk/lanes");
  main(process.env, lanes).then((code) => { process.exitCode = code; }, () => { console.error("staging-walk: failed"); process.exitCode = 1; });
}
