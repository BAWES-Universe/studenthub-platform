import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for A-18 transfer actions (legacy staff and admin TransferController lock, cancel, payment
// sent, payment received, unlock and back to locked) on the real gateway, over a database of its own that is dropped
// afterwards. Who may act is decided only by the real wiring: operatorFinanceGate over DEFAULT_OPERATOR_ORG_IDS, the
// company settle rule (transferInvoiceVoidDecision) and, for the two steps back, transferAdminDecision. Each action runs the
// pay lifecycle with the real invoice effects on one locked transaction. Synthetic companies, people and amounts only.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const WATCHED = ["pay_transfers", "pay_transfer_lines", "pay_transfer_lifecycle_history", "transfer_invoice", "work_assignments", "grants", "organizations"] as const;
type Table = typeof WATCHED[number];
/** admin: StudentHub finance who is also an admin of Sultan Co itself, never of StudentHub (root has one admin, finadm). */
type Persona = "finance" | "financeAdmin" | "admin" | "companyFinance" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
/** journey: Sultan Co, Amal at Avenues and Badr at the sub-company's store. left: Sultan Co, Omar, who works there no more.
 * cancel: Sultan Co, Amal. outside: Outside Co, not under StudentHub. */
const ids = { journey: "", left: "", cancel: "", outside: "" };
const stores = { avenues: "", kids: "", elsewhere: "" };

async function snapshot(): Promise<Record<Table, string>> {
  const out = {} as Record<Table, string>;
  for (const table of WATCHED) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
const currentVersion = async (id: string) => (await pool.query<{ version: number }>("SELECT version FROM pay_transfers WHERE id = $1", [id])).rows[0]?.version ?? 0;
const status = async (id: string) => (await pool.query<{ status: string }>("SELECT status FROM pay_transfers WHERE id = $1", [id])).rows[0]!.status;
const assign = (person: string, org: string, store: string, start: string, end: string | null) => pool.query(
  `INSERT INTO work_assignments(id,person_principal_id,org_id,store_id,contract_resolution,start_date,end_date,source,created_by)
   VALUES($1,$2,$3,$4,'{}'::jsonb,$5::date,$6::date,'staff','fin')`, [randomUUID(), person, org, store, start, end]);

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  db = await isolatedImportDatabase(BASE_URL, "tact", (drop) => { dropDb = drop; }, "transfer_actions_");
  pool = db.pool;
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  // root is StudentHub. Sultan Co sits under it with its sub-company Sultan Kids. Outside Co is not under StudentHub.
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','Sultan Co','root'),('PK','Sultan Kids','P'),('X','Outside Co',NULL)");
  stores.avenues = randomUUID(); stores.kids = randomUUID(); stores.elsewhere = randomUUID();
  await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,'P','Avenues',$4,$4),($2,'PK','Kids Corner',$4,$4),($3,'X','Elsewhere',$4,$4)",
    [stores.avenues, stores.kids, stores.elsewhere, "a".repeat(64)]);
  const people = { finance: "fin", financeAdmin: "finadm", admin: "adm", companyFinance: "pfin" } as const;
  for (const id of [...Object.values(people), "amal", "badr", "omar"]) await pool.query("INSERT INTO principals(id) VALUES($1)", [id]);
  await pool.query(`INSERT INTO grants(principal_id,org_id,role,scope) VALUES ('fin','root','finance','subtree'),('finadm','root','finance','subtree'),
    ('finadm','root','admin','subtree'),('adm','P','admin','subtree'),('adm','root','finance','subtree'),('pfin','P','finance','subtree')`);
  for (const [persona, id] of Object.entries(people)) { sessions[persona as Persona] = token(); await logins.sessions.put({ id: sessions[persona as Persona], personId: id }); }
  sessions.unknown = token();
  // Amal works at Avenues and Badr at the sub-company's store, both today. Omar left Avenues and now works for Outside Co.
  await assign("amal", "P", stores.avenues, "2026-01-01", null);
  await assign("badr", "PK", stores.kids, "2026-01-01", null);
  await assign("omar", "P", stores.avenues, "2025-01-01", "2025-12-31");
  await assign("omar", "X", stores.elsewhere, "2026-01-01", null);
  for (const [key, company, lines] of [["journey", "P", [["amal", stores.avenues, "12.500"], ["badr", stores.kids, "20.000"]]],
    ["left", "P", [["omar", stores.avenues, "7.000"]]], ["cancel", "P", [["amal", stores.avenues, "3.000"]]],
    ["outside", "X", [["omar", stores.elsewhere, "7.000"]]]] as const) {
    const id = randomUUID(); ids[key] = id;
    await pool.query("INSERT INTO pay_transfers(id,company_id,period_start,period_end,currency_code) VALUES($1,$2,'2026-11-01','2026-11-30','KWD')", [id, company]);
    for (const [person, store, amount] of lines) await pool.query(`INSERT INTO pay_transfer_lines(id,transfer_id,person_id,store_id,currency_code,candidate_total,company_total,note,calculation)
      VALUES($1,$2,$3,$4,'KWD',$5,$5,'synthetic-note','{}')`, [`L-${key}-${person}`, id, person, store, amount]);
  }
});
after(async () => {
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks", LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`,
  };
  const cleanups: Array<() => unknown> = [];
  t.after(async () => {
    let failure: unknown;
    for (const step of cleanups.reverse()) { try { await step(); } catch (error) { failure ??= error; } }
    if (failure !== undefined) throw failure;
  });
  const runtime = createRuntimeLoginFromEnv(env)!;
  cleanups.push(() => runtime.close());
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const page = async (persona: Persona, id: string) => {
    const res = await fetch(`${base}/finance/transfers/${id}`, { headers: { accept: "text/html", cookie: `__Host-studenthub_session=${sessions[persona]}` } });
    return { status: res.status, html: await res.text() };
  };
  /** Posts an action with the version the page showed: the transfer's current one unless given. */
  const act = async (persona: Persona | null, id: string, action: string, version?: number, options: { origin?: string; accept?: string } = {}) => {
    const shown = String(version ?? await currentVersion(id));
    const { origin = ORIGIN, accept = "application/json" } = options;
    return fetch(`${base}/finance/transfers/${id}/actions`, { method: "POST", redirect: "manual", body: new URLSearchParams({ action, version: shown }).toString(),
      headers: { accept, origin, "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site", "content-type": "application/x-www-form-urlencoded",
        ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}) } });
  };
  return { page, act };
}
/** The actions a page offers, each checked to carry the transfer's version as it stands. */
const offered = async (page: { status: number; html: string }, id: string) => {
  assert.equal(page.status, 200); assert.ok(page.html.includes("<h1>Transfer</h1>"), "the transfer page itself");
  const now = await currentVersion(id);
  return [...page.html.matchAll(/name="action" value="([a-z_]+)"><input type="hidden" name="version" value="([0-9]+)"/g)].map((m) => { assert.equal(Number(m[2]), now); return m[1]; });
};

test("TRANSFER_ACTIONS_JOURNEY Finance locks, marks sent, an administrator takes it back and unlocks, Finance locks again and marks it received", async (t) => {
  const x = await gateway(t);
  const id = ids.journey;
  assert.deepEqual(await offered(await x.page("finance", id), id), ["lock", "cancel"]);
  const locked = await x.act("finance", id, "lock", undefined, { accept: "text/html" });
  assert.equal(locked.status, 303); assert.equal(locked.headers.get("location"), `/finance/transfers/${id}`);
  assert.equal(await status(id), "locked");
  const invoices = (await pool.query("SELECT org_id, total::text, status FROM transfer_invoice WHERE transfer_id = $1 AND NOT deleted ORDER BY org_id", [id])).rows;
  assert.deepEqual(invoices, [{ org_id: "P", total: "12.500", status: "unpaid" }, { org_id: "PK", total: "20.000", status: "unpaid" }], "lock issues one invoice per billed company");
  assert.deepEqual(await offered(await x.page("finance", id), id), ["payment_sent", "payment_received"], "Finance without the admin role is not offered unlock");
  assert.deepEqual(await offered(await x.page("financeAdmin", id), id), ["payment_sent", "payment_received", "admin_unlock"]);
  const lockedAt = await currentVersion(id);
  assert.equal((await x.act("finance", id, "payment_sent", undefined)).status, 303);
  assert.equal(await status(id), "payment_sent");

  // The same form sent again, and an administrator step by Finance alone, change nothing.
  const before = await snapshot();
  // Payment received is possible from "sent" too, but the page showed "locked": it refuses as stale rather than act.
  const moved = await x.act("finance", id, "payment_received", lockedAt);
  assert.equal(moved.status, 409); assert.deepEqual(await moved.json(), { error: "stale" });
  const again = await x.act("finance", id, "payment_sent", lockedAt);
  assert.equal(again.status, 409); assert.deepEqual(await again.json(), { error: "stale" });
  assert.equal((await x.act("finance", id, "admin_revert", undefined)).status, 404);
  // Finance with the admin role on the company itself, not on StudentHub, is not an administrator here.
  assert.deepEqual(await offered(await x.page("admin", id), id), ["payment_received"]);
  assert.equal((await x.act("admin", id, "admin_unlock", undefined)).status, 404);
  assert.deepEqual(await snapshot(), before);

  assert.deepEqual(await offered(await x.page("financeAdmin", id), id), ["payment_received", "admin_unlock", "admin_revert"]);
  assert.equal((await x.act("financeAdmin", id, "admin_revert", undefined)).status, 303);
  assert.equal(await status(id), "locked");
  // Back at "locked", but not the locked the first page showed: its form is still stale and writes nothing.
  const roundTrip = await snapshot();
  const old = await x.act("finance", id, "payment_sent", lockedAt);
  assert.equal(old.status, 409); assert.deepEqual(await old.json(), { error: "stale" });
  assert.deepEqual(await snapshot(), roundTrip);
  assert.equal((await x.act("financeAdmin", id, "admin_unlock", undefined)).status, 303);
  assert.equal(await status(id), "draft");
  assert.equal((await x.act("finance", id, "lock", undefined)).status, 303);
  assert.deepEqual((await pool.query("SELECT count(*)::int AS n FROM transfer_invoice WHERE transfer_id = $1 AND NOT deleted", [id])).rows, [{ n: 2 }], "a relock with unchanged lines reuses its invoices");
  assert.equal((await x.act("finance", id, "payment_received", undefined)).status, 303);
  assert.equal(await status(id), "distributing");
  assert.deepEqual((await pool.query("SELECT DISTINCT status FROM transfer_invoice WHERE transfer_id = $1 AND NOT deleted", [id])).rows, [{ status: "paid" }]);
  assert.deepEqual(await offered(await x.page("financeAdmin", id), id), [], "nothing is offered while salaries are paid out");
  assert.deepEqual((await pool.query("SELECT actor_id, action, from_status, to_status FROM pay_transfer_lifecycle_history WHERE transfer_id = $1 ORDER BY id", [id])).rows.map((r) => `${r.actor_id}:${r.action}:${r.from_status}>${r.to_status}`),
    ["fin:lock:draft>locked", "fin:payment_sent:locked>payment_sent", "finadm:admin_revert:payment_sent>locked", "finadm:admin_unlock:locked>draft",
      "fin:lock:draft>locked", "fin:payment_received:locked>distributing"]);
});

test("TRANSFER_ACTIONS_LEFT a transfer with someone who no longer works for the company or its sub-companies does not lock", async (t) => {
  const x = await gateway(t);
  const id = ids.left;
  const before = await snapshot();
  const refused = await x.act("finance", id, "lock", undefined);
  assert.equal(refused.status, 409); assert.deepEqual(await refused.json(), { error: "unassigned_people", personIds: ["omar"] });
  const html = await (await x.act("finance", id, "lock", undefined, { accept: "text/html" })).text();
  assert.ok(html.includes("1 person on this transfer no longer works for this company"), html);
  assert.deepEqual(await snapshot(), before, "a refused lock writes nothing");
  // Back at Sultan Co today, Omar's transfer locks.
  // One Kuwait date, read from PostgreSQL, for both boundaries: the lock checks assignments on Kuwait's today, and a UTC date
  // for the new start overlapped the ended one from 21:00 to 24:00 UTC.
  const { today } = (await pool.query<{ today: string }>("SELECT to_char((now() AT TIME ZONE 'Asia/Kuwait')::date, 'YYYY-MM-DD') AS today")).rows[0]!;
  await pool.query("UPDATE work_assignments SET end_date = $1::date - 1 WHERE person_principal_id = 'omar' AND org_id = 'X'", [today]);
  await assign("omar", "P", stores.avenues, today, null);
  assert.equal((await x.act("finance", id, "lock", undefined)).status, 303);
  assert.equal(await status(id), "locked");
});

test("TRANSFER_ACTIONS_CANCEL Finance cancels a draft, and a cancelled transfer offers and takes nothing more", async (t) => {
  const x = await gateway(t);
  const id = ids.cancel;
  assert.equal((await x.act("finance", id, "cancel", undefined)).status, 303);
  assert.equal(await status(id), "cancelled");
  assert.deepEqual(await offered(await x.page("financeAdmin", id), id), []);
  const before = await snapshot();
  const refused = await x.act("finance", id, "lock", undefined);
  assert.equal(refused.status, 409); assert.deepEqual(await refused.json(), { error: "invalid_transition" });
  assert.deepEqual(await snapshot(), before);
});

test("TRANSFER_ACTIONS_ACCESS a company's own finance, an outside company, a stranger and another origin change nothing", async (t) => {
  const x = await gateway(t);
  const before = await snapshot();
  for (const [persona, id, expected] of [["companyFinance", ids.outside, 404], ["finance", ids.outside, 404], ["financeAdmin", ids.outside, 404]] as const)
    assert.equal((await x.act(persona, id, "lock", undefined)).status, expected, `${persona}`);
  const draft = randomUUID();
  await pool.query("INSERT INTO pay_transfers(id,company_id,period_start,period_end,currency_code) VALUES($1,'P','2026-12-01','2026-12-31','KWD')", [draft]);
  const seeded = await snapshot();
  assert.equal((await x.act("companyFinance", draft, "cancel", undefined)).status, 404);
  assert.equal((await x.act("unknown", draft, "cancel", undefined)).status, 401);
  assert.equal((await x.act(null, draft, "cancel", undefined)).status, 401);
  assert.equal((await x.act("finance", draft, "cancel", undefined, { origin: "https://evil.example" })).status, 403);
  assert.equal((await x.act("finance", randomUUID(), "cancel", undefined)).status, 404);
  assert.equal((await x.page("finance", ids.outside)).status, 404, "an outside company's transfer reads as missing, so no form");
  assert.equal((await x.page("companyFinance", draft)).status, 404);
  assert.deepEqual(await snapshot(), seeded);
  assert.notDeepEqual(before, seeded);
});
