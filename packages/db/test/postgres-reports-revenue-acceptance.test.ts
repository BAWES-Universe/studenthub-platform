import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore, runMigrations } from "@studenthub/db";
import { PostgresTransferInvoiceEffects } from "@studenthub/db/billing";
import { TransferLifecycleService, type TransferAction } from "../../payroll/src/transfer-lifecycle.js";
import { PostgresTransferLifecycleStore, type PayLifecyclePolicy } from "../src/payroll/postgres-transfer-lifecycle-store.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";

// Synthetic acceptance evidence for release row A-31, the revenue report (/reports/revenue). It is not release
// verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// synthetic PostgreSQL fixture with the clock pinned to one Kuwait day. The transfers move through the pay lane's own
// lifecycle and use a currency code no other row in the database has, so every figure for it is this suite's alone and
// is asserted exactly. Each status and month gets its own amounts, so a wrong bucket or a doubled line shows. The page
// reads and never writes: every table it reads is hashed before and after. Plan proposed to GPT Dot on #393 (7495660975).

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const PATH = "/reports/revenue";
const TAG = `revacc-${randomUUID().slice(0, 8)}`;
const NOW = Date.parse("2026-12-07T09:00:00Z"); // midday in Kuwait on 2026-12-07
const DAY = "2026-12-07";
// The tables the revenue page reads: the transfers and their lines, grants (who may read it, who is staff), sessions.
const READ_TABLES = ["pay_transfers", "pay_transfer_lines", "grants", "login_sessions", "principals", "organizations"] as const;
const PAGE_KEYS = ["day", "missing", "monthly", "months", "received", "reconciliation", "status"];

type Persona = "admin" | "finance" | "staff" | "financeSelf" | "financeCompany" | "person" | "unknown";
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore, CUR: string;
let company: { id: string; shop: string };
let grantedRootAdmin: string | undefined;
const who = {} as Record<Exclude<Persona, "unknown">, string>;
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

async function principal(prefix: string): Promise<string> {
  const id = `${TAG}-${prefix}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `Person ${prefix}`, email: `${id}@example.invalid` }));
  return id;
}
/** A currency code no transfer in the database uses yet: every figure for it comes from this suite. */
async function freshCurrency(): Promise<string> {
  for (;;) {
    const code = Array.from({ length: 3 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join("");
    if (!(await pool.query("SELECT 1 FROM pay_transfers WHERE currency_code = $1", [code])).rowCount) return code;
  }
}

// Fixture only: this policy lets the suite move its own transfers through the pay lane's lifecycle. It is not the
// authorization under test; who may read the report is decided by the real gateway wiring (the access lane's reportAccess).
const actor = { principalId: "", actingAs: false };
const policy: PayLifecyclePolicy = { authorize: async () => true, unassignedPersonIds: async () => [] };
async function move(id: string, ...actions: TransferAction[]): Promise<void> {
  const lifecycle = new TransferLifecycleService(new PostgresTransferLifecycleStore(pool, policy, new PostgresTransferInvoiceEffects()), () => new Date("2026-12-01T10:00:00Z"));
  for (const action of actions) assert.equal((await lifecycle.transition(actor, id, action)).kind, "changed", action);
}
/** A transfer in this suite's currency whose pay period is `month` (YYYY-MM), with lines of [candidate, company] totals. */
async function transfer(month: string, lines: readonly [string, string][]): Promise<string> {
  const id = randomUUID();
  await pool.query("INSERT INTO pay_transfers(id,company_id,period_start,period_end,currency_code) VALUES($1,$2,$3::date,($3::date + interval '1 month' - interval '1 day')::date,$4)",
    [id, company.id, `${month}-01`, CUR]);
  for (const [candidate, total] of lines)
    await pool.query(`INSERT INTO pay_transfer_lines(id,transfer_id,person_id,store_id,currency_code,candidate_total,company_total,note,calculation) VALUES($1,$2,$3,$4,$5,$6,$7,'synthetic','{}')`,
      [`line-${randomUUID()}`, id, who.person, company.shop, CUR, candidate, total]);
  return id;
}

/** Row count and an order-independent hash of every table the page reads. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of READ_TABLES) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: URL });
  if (!(await pool.query("SELECT 1 FROM organizations WHERE id = $1", [ROOT])).rowCount) await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  const id = `${TAG}-company-${randomUUID()}`;
  company = { id, shop: randomUUID() };
  await authz.upsertOrganization(createOrganization({ id, name: "Revenue company" }));
  await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,'Mall',$3,$3)", [company.shop, id, "a".repeat(64)]);
  for (const key of ["finance", "staff", "financeSelf", "financeCompany", "person"] as const) who[key] = await principal(key);
  // A database holds one root admin. Use the one there is; otherwise grant one for this suite and take it back after.
  // Finance reports need the root admin at "this organization and its sub-companies". A reused database whose root admin
  // holds another scope cannot run this journey: the suite stops with a clear message and leaves that grant as it is.
  const existing = (await pool.query<{ principal_id: string; scope: string }>("SELECT principal_id, scope FROM grants WHERE org_id = $1 AND role = 'admin'", [ROOT])).rows[0];
  if (existing && existing.scope !== "subtree") throw Error(`this database's root admin holds scope "${existing.scope}", not "subtree"; run the A-31 acceptance suite on a database whose root admin is at subtree or has none`);
  if (existing) who.admin = existing.principal_id;
  else { who.admin = grantedRootAdmin = await principal("admin"); await authz.grantMany(who.admin, [{ orgId: ROOT, role: "admin", scope: "subtree" }]); }
  await authz.grantMany(who.finance, [{ orgId: ROOT, role: "finance", scope: "subtree" }]);
  await authz.grantMany(who.staff, [{ orgId: ROOT, role: "staff", scope: "subtree" }]);
  await authz.grantMany(who.financeSelf, [{ orgId: ROOT, role: "finance", scope: "self" }]);
  await authz.grantMany(who.financeCompany, [{ orgId: company.id, role: "finance", scope: "subtree" }]);
  for (const key of Object.keys(who) as (keyof typeof who)[]) { sessions[key] = token(); await logins.sessions.put({ id: sessions[key], personId: who[key] }); }
  sessions.unknown = token();
  actor.principalId = who.finance;
  CUR = await freshCurrency();
  await seed();
});
after(async () => {
  if (grantedRootAdmin) await authz.revokeMany(grantedRootAdmin, [{ orgId: ROOT, role: "admin" }] as never);
  // The suite's own operator grants go too, so the root organization's grants do not grow with every run.
  if (who.finance) await authz.revokeMany(who.finance, [{ orgId: ROOT, role: "finance" }] as never);
  if (who.staff) await authz.revokeMany(who.staff, [{ orgId: ROOT, role: "staff" }] as never);
  if (who.financeSelf) await authz.revokeMany(who.financeSelf, [{ orgId: ROOT, role: "finance" }] as never);
  await logins?.close?.(); await pool?.end();
});

/**
 * One transfer per status with its own amounts, two months with transfers inside the page's twelve, one before them
 * and one in the current (not yet whole) month. Amounts are [candidate, company].
 */
async function seed(): Promise<void> {
  const complete = await transfer("2026-09", [["0.100", "0.300"], ["0.200", "0.400"]]);
  await move(complete, "lock", "payment_received");
  await pool.query("UPDATE pay_transfer_lines SET paid = true WHERE transfer_id = $1", [complete]); // every line paid before completing
  await move(complete, "complete");
  await move(await transfer("2026-09", [["1.000", "3.000"]]), "lock");
  await move(await transfer("2025-11", [["1.000", "1.000"]]), "lock"); // a month before the page's twelve
  await move(await transfer("2026-12", [["0.500", "0.750"]]), "lock"); // the current month, not yet whole
  await move(await transfer("2026-10", [["10.000", "12.500"]]), "lock", "payment_sent");
  await move(await transfer("2026-10", [["2.000", "5.000"], ["1.000", "1.500"]]), "lock", "payment_received");
  await transfer("2026-10", [["4.000", "4.500"]]); // a draft
  await move(await transfer("2026-10", [["9.000", "9.500"]]), "cancel");
  await move(await transfer("2026-10", [["5.000", "6.000"]]), "delete"); // never counted anywhere
}

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: URL, OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`,
  };
  const runtime = createRuntimeLoginFromEnv(env)!;
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  t.after(async () => { server.closeAllConnections(); server.close(); await runtime.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  return (persona: Persona | null, accept = "text/html", method = "GET", path = PATH, origin = ORIGIN) => fetch(base + path, { method, redirect: "manual",
    headers: { accept, ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin, "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site",
      "content-type": "application/x-www-form-urlencoded" }, ...(method === "GET" ? {} : { body: "x=1" }) });
}
type Call = Awaited<ReturnType<typeof gateway>>;
interface Amounts { companyTotal: string; candidateTotal: string; grossProfit: string }
interface PageJson {
  status: string; day: string; months: string[]; missing: { label: string; waitsOn: string }[];
  received: (Amounts & { currency: string; transfers: number; lines: number })[];
  monthly: (Amounts & { currency: string; month: string; transfers: number; received: string })[];
  reconciliation: (Amounts & { currency: string; status: string; transfers: number; lines: number })[];
}
async function page(call: Call, persona: Persona): Promise<PageJson> {
  const res = await call(persona, "application/json");
  assert.equal(res.status, 200, `${persona} reads the page`);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const body = await res.json() as PageJson;
  assert.deepEqual(Object.keys(body).sort(), PAGE_KEYS, `${persona}: the page's fields and no others`);
  return body;
}
const MONTHS = ["2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"];
const ZERO = { transfers: 0, companyTotal: "0.000", candidateTotal: "0.000", grossProfit: "0.000", received: "0.000" };

test("REV_ACCEPT_NORMAL operator finance and the operator admin read every figure exactly, per status and per pay-period month, and reading changes nothing", async (t) => {
  const call = await gateway(t);
  const stored = await snapshot();
  const finance = await page(call, "finance");
  assert.equal(finance.status, "ok");
  assert.equal(finance.day, DAY, "the page's day is the pinned Kuwait day");
  assert.deepEqual(finance.months, MONTHS, "the twelve whole months before the current Kuwait month, oldest first");

  // Reconciliation: every live transfer once, in lifecycle order, with its lines' sums; the deleted one nowhere.
  assert.deepEqual(finance.reconciliation.filter(r => r.currency === CUR).map(r => [r.status, r.transfers, r.lines, r.companyTotal, r.candidateTotal, r.grossProfit]), [
    ["draft", 1, 1, "4.500", "4.000", "0.500"],
    ["locked", 3, 3, "4.750", "2.500", "2.250"],
    ["payment_sent", 1, 1, "12.500", "10.000", "2.500"],
    ["distributing", 1, 2, "6.500", "3.000", "3.500"],
    ["complete", 1, 2, "0.700", "0.300", "0.400"],
    ["cancelled", 1, 1, "9.500", "9.000", "0.500"],
  ]);
  // Payment received: payment sent, distributing and complete only.
  assert.deepEqual(finance.received.filter(r => r.currency === CUR),
    [{ currency: CUR, transfers: 3, lines: 5, companyTotal: "19.700", candidateTotal: "13.300", grossProfit: "6.400" }]);
  // Months: by pay period, drafts and cancelled left out, received only once payment is sent; every month has a row.
  const months = finance.monthly.filter(r => r.currency === CUR);
  assert.deepEqual(months.map(r => r.month), MONTHS, "one row per month, the month before and the current month left out");
  assert.deepEqual(Object.fromEntries(months.filter(r => r.transfers > 0).map(({ month, currency: _c, ...rest }) => [month, rest])), {
    "2026-09": { transfers: 2, companyTotal: "3.700", candidateTotal: "1.300", grossProfit: "2.400", received: "0.700" },
    "2026-10": { transfers: 2, companyTotal: "19.000", candidateTotal: "13.000", grossProfit: "6.000", received: "19.000" },
  });
  for (const r of months.filter(r => !["2026-09", "2026-10"].includes(r.month))) assert.deepEqual({ ...r, currency: undefined, month: undefined }, { ...ZERO, currency: undefined, month: undefined }, r.month);
  assert.deepEqual(finance.missing.map(m => m.label), ["Staff salaries", "Expenses", "Net profit"], "figures with no source are not available, never 0");

  // One month opens on its own page with the same figures.
  const detail = await call("finance", "application/json", "GET", `${PATH}/${CUR}/2026-10`);
  assert.equal(detail.status, 200);
  assert.deepEqual(await detail.json(), { status: "ok", day: DAY, month: months.find(r => r.month === "2026-10") });
  for (const path of [`${PATH}/${CUR}/2026-12`, `${PATH}/${CUR}/2025-11`, `${PATH}/${CUR.toLowerCase()}/2026-10`, `${PATH}/${CUR}/2026-10?x=1`, `${PATH}/ZZ/2026-10`])
    assert.equal((await call("finance", "application/json", "GET", path)).status, 404, `${path}: not a month on the page`);

  // The HTML is the same page, matched on whole cells.
  const html = await (await call("finance")).text();
  assert.match(html, new RegExp(`<h1>Revenue</h1><p>Counted live from the transfer lines as of ${DAY} \\(Kuwait time\\)\\.`));
  assert.ok(html.includes(`<tr><th scope="row">${CUR}</th><td>19.700</td><td>13.300</td><td>6.400</td><td>3</td><td>5</td></tr>`), "received row");
  assert.ok(html.includes(`<tr><th scope="row">October 2026</th><td>2</td><td>19.000</td><td>13.000</td><td>6.000</td><td>19.000</td></tr>`), "October row");
  assert.ok(html.includes(`<tr><th scope="row">September 2026</th><td>2</td><td>3.700</td><td>1.300</td><td>2.400</td><td>0.700</td></tr>`), "September row");
  assert.ok(html.includes(`<a href="${PATH}/${CUR}/2026-10">Open October 2026 ${CUR}</a>`), "month link");
  for (const [label, n, lines, c, p, g] of [["Locked", 3, 3, "4.750", "2.500", "2.250"], ["Cancelled", 1, 1, "9.500", "9.000", "0.500"], ["Payment received, paying candidates", 1, 2, "6.500", "3.000", "3.500"]] as const)
    assert.ok(html.includes(`<tr><td>${CUR}</td><td>${label}</td><td>${n}</td><td>${lines}</td><td>${c}</td><td>${p}</td><td>${g}</td></tr>`), `reconciliation ${label}`);
  assert.ok(html.includes("<li>Net profit: Not available <small>"), "net profit is not available");
  assert.doesNotMatch(html, /Back to operations/, "finance alone gets no link to the staff-only operations page");

  // The operator admin sees the same figures, and (being staff) the link back to operations.
  const admin = await page(call, "admin");
  assert.deepEqual(admin, finance);
  assert.match(await (await call("admin")).text(), /<a href="\/reports\/operations">Back to operations<\/a>/);
  assert.deepEqual(await snapshot(), stored, "reading the page wrote nothing");
});

test("REV_ACCEPT_DENIED staff, finance on itself only, finance at a company, a person, an unknown session and signed out get the same not found; finance may only read", async (t) => {
  const call = await gateway(t);
  const stored = await snapshot();
  for (const path of [PATH, `${PATH}/${CUR}/2026-10`]) for (const accept of ["text/html", "application/json"]) {
    const nobody = await call(null, accept, "GET", path);
    assert.equal(nobody.status, 404, `signed out ${path} ${accept}`);
    const expected = await nobody.text();
    for (const persona of ["staff", "financeSelf", "financeCompany", "person", "unknown"] as const) for (const method of ["GET", "POST"]) {
      const res = await call(persona, accept, method, path);
      assert.equal(res.status, 404, `${persona} ${method} ${path} ${accept}`);
      assert.equal(await res.text(), expected, `${persona} ${method} ${path} ${accept}: same bytes as signed out`);
    }
  }
  // Finance and the admin may only read: a POST (same-origin or cross-site) is refused and stores nothing.
  for (const persona of ["finance", "admin"] as const) for (const origin of [ORIGIN, "https://elsewhere.test.invalid"]) {
    const res = await call(persona, "application/json", "POST", PATH, origin);
    assert.equal(res.status, 405, `${persona} POST from ${origin}`);
    assert.equal(res.headers.get("allow"), "GET");
    await res.arrayBuffer();
  }
  assert.deepEqual(await snapshot(), stored, "no denied call wrote anything");
});
