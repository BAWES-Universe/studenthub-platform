import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { PostgresWorkDecisionStore, PostgresWorkPlacementStore, PostgresWorkSessionStore } from "@studenthub/db/work";
import { DecisionService, PlacementService, SessionService, kuwaitDate } from "../../work/src/index.js";
import { WORK_COPY } from "../../../apps/gateway/src/work/copy.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row C-12, History (/work/history and /work/history/<date>): a person's hours by
// month and by day, with each decision's outcome, reason and public note. It is not release verification: the row stays
// "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv with the work lane switched on, cookie sessions in
// login_sessions) runs over a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty before any write, migrated, used by every fixture write, the login store and the gateway, and
// dropped afterwards even if setup or a close fails. Placements, hours and decisions are made by the work lane's own
// services (PlacementService, SessionService, DecisionService) as the person and as StudentHub staff. A person sees only
// their own hours, and never the private side of a decision (a private note, the rating). The pages read and never
// write: every table they read is hashed before and after.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const EN = WORK_COPY.en;
const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
// The tables the pages read: hours, decisions, placements, stores, people and their language, grants and sessions.
const READ_TABLES = ["work_sessions", "work_decisions", "work_assignments", "organization_stores", "principals", "person_preferences", "grants", "login_sessions"] as const;
/** Never on Amal's pages: Badr's shop and note, a private decision note, the rating, and anyone's principal id. */
const NEVER = ["Avenues", "badr-note", "private-note", "rating", "badr", "stf"];

type Persona = "amal" | "badr" | "nobody" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const shop: Record<"avenues" | "marina", string> = { avenues: "", marina: "" };
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
const hours = {} as Record<"approved" | "rejected" | "late" | "running", string>;
let today = "", month = "", lastMonth = "", monthBefore = "";
/** One fixture instant: `today` and the months come from it, and SessionService stamps the running session with it. */
let fixtureInstant = new Date(0);
const shift = (m: string, by: number) => { const d = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)) - 1 + by, 1)); return d.toISOString().slice(0, 7); };
/** The database's Kuwait date now. */
const kuwaitToday = async () => (await pool.query<{ d: string }>("SELECT (now() AT TIME ZONE 'Asia/Kuwait')::date::text AS d")).rows[0]!.d;
/** A read that depends on the gateway's own Kuwait date, with that date: read before and after, repeated if midnight fell in between. */
async function onOneDay<T>(read: () => Promise<T>): Promise<[T, string]> {
  for (;;) {
    const before = await kuwaitToday();
    const got = await read();
    if ((await kuwaitToday()) === before) return [got, before];
  }
}

/** Row count and an order-independent hash of every table the pages read. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of READ_TABLES) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail; the helper proves the pool
  // reaches that new, empty database before it migrates, and every connection below uses only its exact URL.
  db = await isolatedImportDatabase(BASE_URL, "c12", (drop) => { dropDb = drop; }, "work_acceptance_");
  pool = db.pool;
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM work_sessions) AS s")).rows, [{ g: 0, s: 0 }],
    "the suite's own database starts with no grant and no hours");
  fixtureInstant = new Date();
  today = kuwaitDate(fixtureInstant);
  month = today.slice(0, 7); lastMonth = shift(month, -1); monthBefore = shift(month, -2);
  // root is StudentHub; Sultan Co (P) is a company under it with two shops.
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','Sultan Co','root')");
  for (const [key, name] of [["avenues", "Avenues"], ["marina", "Marina"]] as const) {
    shop[key] = randomUUID();
    await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,'P',$2,$3,$3)", [shop[key], name, "a".repeat(64)]);
  }
  for (const id of ["amal", "badr", "nobody", "stf"]) await pool.query("INSERT INTO principals(id) VALUES($1)", [id]);
  await pool.query("INSERT INTO grants(principal_id,org_id,role,scope) VALUES ('stf','root','staff','subtree')");
  for (const persona of ["amal", "badr", "nobody"] as const) { sessions[persona] = token(); await logins.sessions.put({ id: sessions[persona], personId: persona }); }
  sessions.unknown = token();
  await fixture();
});
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

/**
 * Fixture only, through the work lane's own services. Amal is placed at Marina and Badr at Avenues from the first of the
 * month before last. Last month, on the 10th, Amal worked 09:00 to 11:00 (approved, with a public note and a rating) and
 * 13:00 to 14:30 (rejected with a reason and a private note); on the 12th she logged 10:00 to 12:00 by hand (waiting).
 * Today she is clocked in. Badr worked the 10th at Avenues (approved, with his own public note).
 */
async function fixture(): Promise<void> {
  const grants = new PostgresAuthzStore(pool), newId = () => randomUUID();
  const placements = new PlacementService({ store: new PostgresWorkPlacementStore(pool), grants, newId });
  for (const [person, store] of [["amal", shop.marina], ["badr", shop.avenues]] as const) {
    const currency = randomUUID();
    await pool.query("INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,status,created_by_ref,updated_by_ref,created_at,updated_at) VALUES($1,'currency',$2,$2,'active',$3,$3,now(),now())",
      [currency, `kwd-${currency}`, "a".repeat(64)]);
    await pool.query(`INSERT INTO pay_contracts(id,candidate_principal_id,company_org_id,store_id,pay_model,start_date,currency_id,transfer_cost,auto_generate,status,candidate_hourly_rate,company_hourly_rate,created_at,updated_at)
      VALUES($1,$2,'P',$3,'hourly','2020-01-01',$4,0,false,'active',1,2,clock_timestamp(),clock_timestamp())`, [randomUUID(), person, store, currency]);
    const out = await placements.place("stf", { personId: person, storeId: store, startDate: `${monthBefore}-01`, endDate: null });
    assert.equal(out.kind, "placed", `placed ${person}`);
  }
  const work = new SessionService({ store: new PostgresWorkSessionStore(pool), newId, now: () => fixtureInstant });
  const log = async (person: string, date: string, from: string, to: string, note?: string) => {
    const out = await work.addManual(person, { startedAt: `${date}T${from}:00+03:00`, endedAt: `${date}T${to}:00+03:00`, ...(note ? { note } : {}) });
    assert.equal(out.kind, "added", `${person} ${date} ${from}`);
    return out.kind === "added" ? out.session.id : "";
  };
  hours.approved = await log("amal", `${lastMonth}-10`, "09:00", "11:00");
  hours.rejected = await log("amal", `${lastMonth}-10`, "13:00", "14:30");
  hours.late = await log("amal", `${lastMonth}-12`, "10:00", "12:00", "Forgot to clock in");
  const badr = await log("badr", `${lastMonth}-10`, "09:00", "17:00");
  const started = await work.start("amal", { latitude: 29.3759, longitude: 47.9774 });
  assert.equal(started.kind, "started");
  hours.running = started.kind === "started" ? started.session.id : "";
  const decisions = new DecisionService({ store: new PostgresWorkDecisionStore(pool), grants, newId });
  for (const [ids, input] of [[[hours.approved], { decision: "approve", note: "Great shift", notePublic: true, rating: 5 }],
    [[hours.rejected], { decision: "reject", reason: "Wrong store", note: "private-note", notePublic: false }],
    [[badr], { decision: "approve", note: "badr-note", notePublic: true }]] as const)
    assert.equal((await decisions.decideSessions("stf", ids, input)).kind, "decided", input.decision);
}

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`, SAFE_WRITE_SIGNING_KEY: randomBytes(32).toString("base64"), WORK_LANE_ENABLED: "true",
  };
  const runtime = createRuntimeLoginFromEnv(env)!;
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  t.after(async () => { try { server.closeAllConnections(); server.close(); } finally { await runtime.close(); } });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const call = async (persona: Persona | null, path: string, method = "GET", origin = ORIGIN) => {
    const res = await fetch(base + path, { method, redirect: "manual",
      headers: { accept: "text/html", ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin, "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site",
        "content-type": "application/x-www-form-urlencoded" }, ...(method === "GET" ? {} : { body: "x=1" }) });
    return { status: res.status, cache: res.headers.get("cache-control"), body: await res.text() };
  };
  /** A page: 200, not cached, and nothing of anyone else's, or of a decision's private side, anywhere in the whole response. */
  const htmlOf = async (persona: Persona, path: string, never: readonly string[] = NEVER) => {
    const res = await call(persona, path);
    assert.equal(res.status, 200, `${persona} opens ${path}`);
    assert.equal(res.cache, "no-store", `${path}: not cached`);
    for (const word of never) assert.equal(res.body.includes(word), false, `${persona} ${path}: ${word} never shows`);
    return res.body;
  };
  return { call, htmlOf };
}

test("WORK_HISTORY_ACCEPT_NORMAL a person reads their hours by month and by day: totals, each session's status, the reason and public note of each decision, and an appeal link on rejected hours; reading changes nothing", async (t) => {
  const { htmlOf } = await gateway(t);
  const stored = await snapshot();
  const h = EN.history, s = EN.session;
  const summary = (approved: number, waiting: number, rejected: number) => `<dl class="p-fields">\n<div><dt>${h.approved}</dt><dd>${EN.duration(approved)}</dd></div>`
    + `<div><dt>${esc(h.waiting)}</dt><dd>${EN.duration(waiting)}</dd></div><div><dt>${h.rejected}</dt><dd>${EN.duration(rejected)}</dd></div></dl>`;

  // This month, the default: today's session is in progress and counts in no total yet.
  // The default is the gateway's current month. A run across a month-end midnight has moved past the fixture's month, so
  // then that month is opened by name, and the current month's missing next link can't be checked against it.
  const [byDefault, onDay] = await onOneDay(() => htmlOf("amal", "/work/history"));
  const current = onDay.slice(0, 7) === month;
  const now = current ? byDefault : await htmlOf("amal", `/work/history?month=${month}`);
  assert.ok(now.includes(`<h2 id="month-heading">${EN.monthLabel(month)}</h2>${summary(0, 0, 0)}`), "this month's totals");
  assert.ok(now.includes(`<li><a href="/work/history/${today}">${esc(EN.longDate(today))}</a>: ${h.sessions(1)}${h.inProgressPart}</li>`), "today, in progress");
  if (current) {
    assert.ok(now.includes(`<a href="/work/history?month=${lastMonth}">${h.previous}</a></nav>`), "a link to last month and none to next month");
    assert.equal(now.includes(h.next), false, "no next month from the current one");
  }

  // Last month: 2 h approved, 2 h waiting, 1 h 30 min rejected; the days newest first.
  const last = await htmlOf("amal", `/work/history?month=${lastMonth}`);
  assert.ok(last.includes(`<h2 id="month-heading">${EN.monthLabel(lastMonth)}</h2>${summary(7200, 7200, 5400)}`), "last month's totals");
  assert.ok(last.includes(`<ul><li><a href="/work/history/${lastMonth}-12">${esc(EN.longDate(`${lastMonth}-12`))}</a>: ${h.sessions(1)}${h.waitingPart(EN.duration(7200))}</li>`
    + `<li><a href="/work/history/${lastMonth}-10">${esc(EN.longDate(`${lastMonth}-10`))}</a>: ${h.sessions(2)}${h.approvedPart(EN.duration(7200))}${h.rejectedPart(EN.duration(5400))}</li></ul>`), "the 12th, then the 10th");
  assert.ok(last.includes(`<a href="/work/history?month=${monthBefore}">${h.previous}</a> · <a href="/work/history?month=${month}">${h.next}</a>`), "previous and next month");
  // A month with no hours says so.
  assert.ok((await htmlOf("amal", `/work/history?month=${monthBefore}`)).includes(`<div class="p-empty"><p>${esc(h.none(EN.monthLabel(monthBefore)))}</p></div>`), "an empty month");

  // One day: each session with its time, store and status; the reason and public note of each decision; an appeal link only on rejected hours.
  const tenth = await htmlOf("amal", `/work/history/${lastMonth}-10`);
  assert.ok(tenth.includes(`<h1>${esc(EN.longDate(`${lastMonth}-10`))}</h1>`), "the day is the title");
  assert.ok(tenth.includes(`<p>${esc(EN.day.totals(EN.duration(7200), EN.duration(0), EN.duration(5400)))}</p>`), "the day's totals");
  assert.ok(tenth.includes(`<li class="p-card"><h3>${s.range("09:00", "11:00", EN.duration(7200))}</h3><p>Marina · <strong>${EN.status.approved}</strong> · ${s.enteredLate}</p><p>${s.note} Great shift</p></li>`),
    "the approved hours with the public note");
  assert.ok(tenth.includes(`<li class="p-card"><h3>${s.range("13:00", "14:30", EN.duration(5400))}</h3><p>Marina · <strong>${EN.status.rejected}</strong> · ${s.enteredLate}</p><p>${s.reason} Wrong store</p>`
    + `<p><a href="/work/appeals/new?session=${hours.rejected}&amp;date=${lastMonth}-10">${s.appeal}</a></p></li>`), "the rejected hours with the reason and the appeal link, and no private note");
  assert.equal(tenth.match(/\/work\/appeals\/new/g)?.length, 1, "one appeal link: approved hours cannot be appealed");
  const twelfth = await htmlOf("amal", `/work/history/${lastMonth}-12`);
  assert.ok(twelfth.includes(`<p>Marina · <strong>${esc(EN.status.pending!)}</strong> · ${s.enteredLate}</p><p>${s.yourNote} Forgot to clock in</p></li>`), "hours waiting, with Amal's own note");
  const day = await htmlOf("amal", `/work/history/${today}`);
  assert.ok(day.includes(`<p>Marina · <strong>${s.inProgress}</strong></p>`), "today's running session");
  assert.ok((await htmlOf("amal", `/work/history/${lastMonth}-11`)).includes(`<div class="p-empty"><p>${EN.day.none}</p></div>`), "a day with no hours");
  assert.ok(tenth.includes(`<a href="/work/history?month=${lastMonth}">${esc(EN.day.back(EN.monthLabel(lastMonth)))}</a>`), "back to the month");

  // Badr sees only his own day, with his note; nothing of Amal's.
  const badr = await htmlOf("badr", `/work/history/${lastMonth}-10`, ["Marina", "Great shift", "Wrong store", "private-note", "amal"]);
  assert.ok(badr.includes(`<p>Avenues · <strong>${EN.status.approved}</strong> · ${s.enteredLate}</p><p>${s.note} badr-note</p></li>`), "Badr's own hours");
  assert.equal(badr.match(/<li class="p-card">/g)?.length, 1, "one session");
  // Someone with no hours sees empty months.
  assert.ok((await htmlOf("nobody", `/work/history?month=${lastMonth}`, ["Marina", "Avenues"])).includes(`<p>${esc(h.none(EN.monthLabel(lastMonth)))}</p>`), "no hours");
  assert.deepEqual(await snapshot(), stored, "reading the pages wrote nothing to the eight tables they read");
});

test("WORK_HISTORY_ACCEPT_DENIED a future or malformed month, an impossible day and a bad page are refused; signed out and unknown sessions sign in; the pages only read", async (t) => {
  const { call } = await gateway(t);
  const stored = await snapshot();
  // Next month is the one after the gateway's own current month, read around the request.
  const [future] = await onOneDay(async () => call("amal", `/work/history?month=${shift((await kuwaitToday()).slice(0, 7), 1)}`));
  for (const query of ["next month", "month=2026-13", "month=26-01", "month="]) {
    const res = query === "next month" ? future : await call("amal", `/work/history?${query}`);
    assert.equal(res.status, 400, `${query}: refused`);
    assert.ok(res.body.includes(`<h1>${EN.errors.monthNotFound![0]}</h1>`), `${query}: month not found`);
  }
  for (const date of ["2026-02-30", "2026-13-01"]) {
    const res = await call("amal", `/work/history/${date}`);
    assert.equal(res.status, 404, `${date}: not a day`);
    assert.ok(res.body.includes(`<h1>${EN.errors.dayNotFound![0]}</h1>`));
  }
  for (const after of ["garbage", encodeURIComponent(`${lastMonth}-11~${hours.approved}`)]) {
    const res = await call("amal", `/work/history/${lastMonth}-10?after=${after}`);
    assert.equal(res.status, 400, `after=${after}: not a page of this day`);
    assert.ok(res.body.includes(`<h1>${EN.errors.dayPage![0]}</h1>`));
  }
  for (const path of ["/work/history", `/work/history/${lastMonth}-10`]) {
    const signedOut = await call(null, path);
    assert.equal(signedOut.status, 401, `signed out ${path}`);
    assert.ok(signedOut.body.includes(`<h1>${EN.errors.signIn![0]}</h1>`));
    assert.deepEqual(await call("unknown", path), signedOut, `an unknown session ${path}`);
    for (const origin of [ORIGIN, "https://elsewhere.test.invalid"]) {
      const res = await call("amal", path, "POST", origin);
      assert.equal(res.status, 405, `POST ${path} from ${origin}`);
      assert.ok(res.body.includes(`<h1>${EN.errors.notAllowed![0]}</h1>`));
    }
  }
  assert.deepEqual(await snapshot(), stored, "no denied call wrote anything to the eight tables the pages read");
});
