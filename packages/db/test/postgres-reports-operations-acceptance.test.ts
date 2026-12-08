import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore, runMigrations } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";

// Synthetic acceptance evidence for release row A-24, the operations report (/reports/operations). It is not release
// verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// synthetic PostgreSQL fixture with the clock pinned to one Kuwait day nobody else writes. Every counter the page reads
// gets a distinctive number of fixture rows, with rows just inside and just outside both Kuwait-day cutoffs and
// controls that must not count. The page reads and never writes: every table it reads is hashed before and after.
// Plan agreed with GPT Dot on #393 (comments 7479737046 and 7480097959).

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const PATH = "/reports/operations";
const TAG = `opsacc-${randomUUID().slice(0, 8)}`;
// The tables the operations page reads (morning summary counters, the team's day, grants, pauses, reader access, sessions).
const READ_TABLES = ["organizations", "organization_commercial_terms", "organization_deletions", "work_assignments", "pay_transfers",
  "pay_transfer_lines", "recruit_requests", "recruit_pipeline_cards", "recruit_pipeline_events", "recruit_interviews", "recruit_request_notes",
  "recruit_invitations", "person_civil_ids", "id_cards", "candidate_bank_details", "grants", "account_pauses", "operator_read_access",
  "morning_summary_runs", "morning_summary_subscriptions", "email_outbox", "login_sessions", "principals", "person_profiles"] as const;
const PAGE_KEYS = ["attention", "day", "operatorAdmin", "status", "team"];

type Persona = "staff" | "admin" | "reader" | "person" | "company" | "unknown";
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore;
let day: string, prev: string, next: string, company: { id: string; shop: string }, usd: { id: string; shop: string };
let grantedRootAdmin: string | undefined;
const who = {} as Record<Exclude<Persona, "unknown">, string>;
const sessions = {} as Record<Persona, string>;

const shift = (d: string, days: number) => new Date(Date.parse(`${d}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

async function principal(prefix: string): Promise<string> {
  const id = `${TAG}-${prefix}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `Person ${prefix}`, email: `${id}@example.invalid` }));
  return id;
}
async function organization(name: string, currency?: string): Promise<{ id: string; shop: string }> {
  const id = `${TAG}-${name}-${randomUUID()}`, shop = randomUUID();
  await authz.upsertOrganization(createOrganization({ id, name }));
  await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,'Mall',$3,$3)", [shop, id, "a".repeat(64)]);
  if (currency) await pool.query("INSERT INTO organization_commercial_terms(org_id,field,value) VALUES($1,'currency_code',$2)", [id, currency]);
  return { id, shop };
}
async function request(status: "open" | "filling" | "closed", org = company, createdBy = who.person, createdAt?: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO recruit_requests(id,org_id,store_id,created_by_principal_id,position_title,description,compensation_text,position_type,headcount,status,close_reason,created_at)
    VALUES($1,$2,$3,$4,'Cashier','Front till','3 KWD an hour','part_time',1,$5,$6,COALESCE($7::timestamptz,now()))`,
  [id, org.id, org.shop, createdBy, status, status === "closed" ? "cancelled" : null, createdAt ?? null]);
  return id;
}
async function interview(requestId: string, at: string, status = "scheduled"): Promise<void> {
  const card = randomUUID();
  await pool.query("INSERT INTO recruit_pipeline_cards(id,request_id,person_principal_id,stage) VALUES($1,$2,$3,'interviewing')", [card, requestId, await principal("candidate")]);
  await pool.query("INSERT INTO recruit_interviews(id,card_id,scheduled_at,duration_minutes,mode,status,closed_at) VALUES($1,$2,$3,30,'phone',$4,$5)",
    [randomUUID(), card, at, status, status === "scheduled" ? null : at]);
}
async function note(requestId: string, author: string, at: string): Promise<void> {
  await pool.query("INSERT INTO recruit_request_notes(id,request_id,note_type,note_text,author_principal_id,created_at) VALUES($1,$2,'internal_note','Called',$3,$4)",
    [randomUUID(), requestId, author, at]);
}
/** Someone placed at `company` from `start` (to `end`), with an optional civil ID expiry and ID card expiry. */
async function placed(name: string, start: string, end: string | null, civilExpiry?: string, cardExpiry?: string): Promise<string> {
  const person = await principal(name);
  await pool.query(`INSERT INTO work_assignments(id,person_principal_id,org_id,store_id,contract_resolution,start_date,end_date,source,created_by)
    VALUES($1,$2,$3,$4,'{}',$5,$6,'staff',$7)`, [randomUUID(), person, company.id, company.shop, start, end, who.staff]);
  if (civilExpiry) await pool.query("INSERT INTO person_civil_ids(principal_id,expiry_date,revision) VALUES($1,$2,1)", [person, civilExpiry]);
  if (cardExpiry) await pool.query("INSERT INTO id_cards(person_principal_id,expires_on,issued_by) VALUES($1,$2,$3)", [person, cardExpiry, who.staff]);
  return person;
}

/** A far past day (and its neighbours) with no interviews, requests, notes, invitations or pipeline events: this suite's day. */
async function freshDay(): Promise<string> {
  for (;;) {
    const candidate = new Date(Date.UTC(1975, 0, 1) + Math.floor(Math.random() * 9_000) * 86_400_000).toISOString().slice(0, 10);
    const { rows: [row] } = await pool.query<{ taken: boolean }>(`SELECT
         EXISTS (SELECT 1 FROM recruit_interviews WHERE scheduled_at >= ($1::date - 2)::timestamp AND scheduled_at < ($1::date + 3)::timestamp)
      OR EXISTS (SELECT 1 FROM recruit_requests WHERE created_at >= ($1::date - 2)::timestamp AND created_at < ($1::date + 3)::timestamp)
      OR EXISTS (SELECT 1 FROM recruit_request_notes WHERE created_at >= ($1::date - 2)::timestamp AND created_at < ($1::date + 3)::timestamp)
      OR EXISTS (SELECT 1 FROM recruit_invitations WHERE created_at >= ($1::date - 2)::timestamp AND created_at < ($1::date + 3)::timestamp)
      OR EXISTS (SELECT 1 FROM recruit_pipeline_events WHERE at >= ($1::date - 2)::timestamp AND at < ($1::date + 3)::timestamp)
      OR EXISTS (SELECT 1 FROM work_assignments WHERE created_at >= ($1::date - 2)::timestamp AND created_at < ($1::date + 3)::timestamp) AS taken`, [candidate]);
    if (!row!.taken) return candidate;
  }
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
  for (const key of ["staff", "reader", "person", "company"] as const) who[key] = await principal(key);
  // A database holds one root admin. Use the one there is; otherwise grant one for this suite and take it back after.
  const existing = (await pool.query<{ principal_id: string }>("SELECT principal_id FROM grants WHERE org_id = $1 AND role = 'admin'", [ROOT])).rows[0];
  if (existing) who.admin = existing.principal_id;
  else { who.admin = grantedRootAdmin = await principal("admin"); await authz.grantMany(who.admin, [{ orgId: ROOT, role: "admin", scope: "subtree" }]); }
  await authz.grantMany(who.staff, [{ orgId: ROOT, role: "staff", scope: "subtree" }]);
  await pool.query("INSERT INTO operator_read_access (id, principal_id, granted_by) VALUES ($1, $2, $3)", [randomUUID(), who.reader, who.admin]);
  company = await organization("company");
  usd = await organization("usd-company", "USD");
  await authz.grantMany(who.company, [{ orgId: company.id, role: "admin", scope: "subtree" }]);
  for (const key of Object.keys(who) as (keyof typeof who)[]) { sessions[key] = token(); await logins.sessions.put({ id: sessions[key], personId: who[key] }); }
  sessions.unknown = token();
  day = await freshDay(); prev = shift(day, -1); next = shift(day, 1);
});
after(async () => {
  if (grantedRootAdmin) await authz.revokeMany(grantedRootAdmin, [{ orgId: ROOT, role: "admin" }] as never);
  await logins?.close?.(); await pool?.end();
});

async function gateway(t: TestContext, pages: string | undefined) {
  // As in the A-20 evidence: the comms wiring reads the env it is given and the profile wiring reads process.env.
  const saved = process.env.OPERATOR_READER_PAGES;
  if (pages === undefined) delete process.env.OPERATOR_READER_PAGES; else process.env.OPERATOR_READER_PAGES = pages;
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: URL, OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`, ...(pages === undefined ? {} : { OPERATOR_READER_PAGES: pages }),
  };
  let runtime;
  try { runtime = createRuntimeLoginFromEnv(env)!; } finally { if (saved === undefined) delete process.env.OPERATOR_READER_PAGES; else process.env.OPERATOR_READER_PAGES = saved; }
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  t.after(async () => { server.closeAllConnections(); server.close(); await runtime.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  return (persona: Persona | null, accept = "text/html", method = "GET", origin = ORIGIN) => fetch(base + PATH, { method, redirect: "manual",
    headers: { accept, ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin, "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site",
      "content-type": "application/x-www-form-urlencoded" }, ...(method === "GET" ? {} : { body: "email=on" }) });
}
type Call = Awaited<ReturnType<typeof gateway>>;
interface PageJson { status: string; day: string; attention: { key: string; label: string; value: number | null; waitsOn: string | null }[]; team: { staff: number; totals: Record<string, number> }; operatorAdmin: boolean }

/** Pins the clock to midday in Kuwait on the suite's day for the page reads. */
function pinClock(t: TestContext): void {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(`${day}T09:00:00Z`) });
}
async function page(call: Call, persona: Persona): Promise<PageJson> {
  const res = await call(persona, "application/json");
  assert.equal(res.status, 200, `${persona} reads the page`);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const body = await res.json() as PageJson;
  assert.deepEqual(Object.keys(body).sort(), PAGE_KEYS, `${persona}: the page's fields and no others`);
  return body;
}
const counters = (p: PageJson) => Object.fromEntries(p.attention.map(r => [r.key, r.value]));
const delta = (a: PageJson, b: PageJson) => Object.fromEntries(a.attention.map(r => [r.key, r.value === null ? null : (counters(b)[r.key] as number) - r.value]));
const teamDelta = (a: PageJson, b: PageJson) => Object.fromEntries(Object.keys(a.team.totals).map(k => [k, b.team.totals[k]! - a.team.totals[k]!]));

/** The rows the page must count, each counter with its own number, plus rows on the far side of both cutoffs and controls. */
async function seed(): Promise<void> {
  const lo = `${prev}T21:00:00Z`, hi = `${day}T20:59:59Z`, before = `${prev}T20:59:59Z`, after = `${day}T21:00:00Z`;
  // Rows in the first three hours of the Kuwait day are the previous UTC day: two of them against one row in the three
  // hours after the Kuwait day, so a count taken on the UTC day comes out different.
  const early = `${prev}T23:00:00Z`;
  // interviewScheduledToday = 3: the first and last second of the Kuwait day and one early in it, on a request still open.
  const open = await request("open");
  for (const at of [lo, early, hi]) await interview(open, at);
  // Not counted: the second before and after the day, a cancelled interview, and one on a closed request.
  for (const at of [before, after]) await interview(open, at);
  await interview(open, `${day}T10:00:00Z`, "cancelled");
  await interview(await request("closed"), `${day}T11:00:00Z`);
  // activeRequests = 5: the interviews' request above, two more open and two filling, at a KWD company.
  for (const status of ["open", "open", "filling", "filling"] as const) await request(status);
  // Not counted: an open request at a company that bills in USD (the other closed requests above and below are not active either).
  await request("open", usd);
  // Placements. Started ten days ago (so no 40-day or two-month counter moves), at a KWD company.
  const start = shift(day, -10);
  await placed("civil-a", start, null, shift(day, -1));      // expired civil ID, no ID card
  await placed("civil-b", start, day, shift(day, -30));      // expired civil ID, assignment ends today (still assigned), no ID card
  await placed("civil-ok", start, null, day);                // civil ID expires today: still valid; no ID card
  await placed("no-card", start, null);                      // no civil ID on file, no ID card
  await placed("card-expired", start, null, undefined, prev); // ID card expired yesterday
  await placed("card-ok", start, null, undefined, day);       // ID card valid through today
  // Not assigned on the day (ended yesterday): its expired civil ID and missing card do not count.
  await placed("ended", shift(day, -30), prev, shift(day, -5));
  // The team's day, by StudentHub staff: requestsCreated = 6 and notes = 7, each with the first and last second of the day.
  const teamRequest = await request("closed", company, who.staff, lo);
  for (const at of [early, hi, `${day}T07:00:00Z`, `${day}T08:00:00Z`, `${day}T12:00:00Z`]) await request("closed", company, who.staff, at);
  for (const at of [lo, early, hi, `${day}T07:00:00Z`, `${day}T08:00:00Z`, `${day}T12:00:00Z`, `${day}T13:00:00Z`]) await note(teamRequest, who.staff, at);
  // Not counted: the same by staff a second outside the day, and by a company user (not staff) on the day.
  for (const at of [before, after]) { await request("closed", company, who.staff, at); await note(teamRequest, who.staff, at); }
  await request("closed", company, who.company, `${day}T09:00:00Z`);
  await note(teamRequest, who.company, `${day}T09:00:00Z`);
}

test("OPS_ACCEPT_NORMAL staff and the operator admin read today's counters and the team's day, and reading changes nothing", async (t) => {
  const call = await gateway(t, undefined);
  pinClock(t);
  const empty = await snapshot();
  const baseline = await page(call, "staff");
  assert.equal(baseline.day, day, "the page's day is the pinned Kuwait day");
  assert.deepEqual(await snapshot(), empty, "the first read of the day wrote nothing");
  await seed();
  const stored = await snapshot();
  const staff = await page(call, "staff");
  assert.equal(staff.day, day);
  assert.equal(staff.operatorAdmin, false);
  assert.deepEqual(delta(baseline, staff), {
    interviewScheduledToday: 3, activeRequests: 5, missingBankInfo: 6, id_need_generated: 4, assignedExpiredCivilID: 2, totalExpiredCards: 1,
    companyMoreThen40DaysWithoutPayment: 0, last40daysNoRequest: 0, assignedIdleCandidates: 0,
    requireFollowup: null, incompleteAssignedToWork: null, profileApprovalRequire: null,
  }, "each counter moves by its own fixture count, and only by it");
  for (const row of staff.attention.filter(r => r.value === null)) assert.ok(row.waitsOn, `${row.key} says what it waits on`);
  assert.deepEqual(teamDelta(baseline, staff), { placements: 0, requests: 6, suggestions: 0, notes: 7, invitations: 0, invitationsAccepted: 0, invitationsDeclined: 0 });
  const { rows: [{ n }] } = await pool.query<{ n: number }>("SELECT count(DISTINCT principal_id)::int AS n FROM grants WHERE role IN ('staff','admin') AND scope = 'subtree' AND org_id = $1", [ROOT]);
  assert.equal(staff.team.staff, n, "the team is every StudentHub staff member");

  // The HTML is the same page: the counters, the team's day and the staff links, without the admin-only links.
  const html = await (await call("staff")).text();
  assert.match(html, new RegExp(`<h1>Operations</h1><p>Today, ${day} \\(Kuwait time\\)\\.</p>`));
  for (const r of staff.attention) assert.ok(html.includes(`<tr><td>${r.label.replaceAll("&", "&amp;")}</td><td>${r.value === null ? "Not available <small>" : `${r.value}</td></tr>`}`), `HTML row ${r.key}`);
  assert.match(html, /<tr><td>Requests created<\/td><td>\d+<\/td><\/tr>/);
  assert.match(html, /<a href="\/workspace\/statistics\/recruiters">What each staff member did<\/a>/);
  assert.doesNotMatch(html, />Standup<|>Staff time</, "staff get no admin-only links");

  // The operator admin sees the same numbers, plus the standup and staff time links.
  const admin = await page(call, "admin");
  assert.equal(admin.operatorAdmin, true);
  assert.deepEqual(counters(admin), counters(staff));
  assert.deepEqual(admin.team, staff.team);
  const adminHtml = await (await call("admin")).text();
  assert.match(adminHtml, />Standup<\/a>/); assert.match(adminHtml, />Staff time<\/a>/);

  assert.deepEqual(await snapshot(), stored, "reading the page wrote nothing");
});

test("OPS_ACCEPT_DENIED signed out, unknown session, a person, a company user and (switched off) a read-only admin get the same not found; nothing is stored", async (t) => {
  const call = await gateway(t, undefined);
  pinClock(t);
  const stored = await snapshot();
  for (const accept of ["text/html", "application/json"]) {
    const nobody = await call(null, accept);
    assert.equal(nobody.status, 404, `signed out ${accept}`);
    const expected = await nobody.text();
    for (const persona of ["unknown", "person", "company", "reader"] as const) {
      const res = await call(persona, accept);
      assert.equal(res.status, 404, `${persona} ${accept}`);
      assert.equal(await res.text(), expected, `${persona} ${accept}: same bytes as signed out`);
    }
    for (const persona of ["person", "company", "reader"] as const) {
      const res = await call(persona, accept, "POST");
      assert.equal(res.status, 404, `${persona} POST ${accept}`);
      assert.equal(await res.text(), expected, `${persona} POST ${accept}: same bytes as signed out`);
    }
  }
  // Staff may only read: a POST (same-origin or cross-site) is refused and stores nothing.
  for (const origin of [ORIGIN, "https://elsewhere.test.invalid"]) {
    const res = await call("staff", "application/json", "POST", origin);
    assert.equal(res.status, 405, `staff POST from ${origin}`);
    assert.equal(res.headers.get("allow"), "GET");
    await res.arrayBuffer();
  }
  assert.deepEqual(await snapshot(), stored, "no denied call wrote anything");
});

test("OPS_ACCEPT_READER switched on (OPERATOR_READER_PAGES=operations), a read-only admin reads the same counters with no staff links and no extra fields", async (t) => {
  const call = await gateway(t, "operations");
  pinClock(t);
  const stored = await snapshot();
  const staff = await page(call, "staff");
  const reader = await page(call, "reader");
  assert.equal(reader.day, day);
  assert.equal(reader.operatorAdmin, false);
  assert.deepEqual(counters(reader), counters(staff));
  assert.deepEqual(reader.team, staff.team);
  assert.deepEqual(reader.attention.map(r => Object.keys(r).sort()), staff.attention.map(() => ["key", "label", "value", "waitsOn"]), "each counter row has its fields and no others");
  const html = await (await call("reader")).text();
  assert.match(html, /<p>Read-only view\. The other reports are not open to read-only admin\.<\/p>/);
  assert.doesNotMatch(html, /<a href=/, "no links to the staff reports");
  assert.doesNotMatch(html, /Standup|Staff time/);
  // Still read-only for them: a POST is the same not found as for someone with no access.
  const [post, nobody] = [await call("reader", "application/json", "POST"), await call(null, "application/json", "POST")];
  assert.equal(post.status, 404); assert.equal(await post.text(), await nobody.text());
  // The rest of the people refused while it was off are still refused.
  for (const persona of ["person", "company", "unknown"] as const) assert.equal((await call(persona, "application/json")).status, 404, persona);
  assert.deepEqual(await snapshot(), stored, "reading the page wrote nothing");
});
