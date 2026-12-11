import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { PostgresWorkPlacementStore, PostgresWorkSessionStore } from "@studenthub/db/work";
import { PlacementService, SessionService } from "../../work/src/index.js";
import { WORK_COPY } from "../../../apps/gateway/src/work/copy.js";
import { teamCopy } from "../../../apps/gateway/src/work/team-copy.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row O-11, a company's work review (/organization/<org>/work and its decide
// form): the company's hours with filters, approve or reject chosen entries, undo a decision. It is not release
// verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv with the work lane switched on, cookie sessions in
// login_sessions) runs over a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty before any write, migrated, used by every fixture write, the login store and the gateway, and
// dropped afterwards even if setup or a close fails. The fixture's placements and hours are made by the work lane's own
// services; every decision under test is the page's own same-origin form post, read back from the database, and every
// refused post is shown to leave the watched tables unchanged.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const EN = WORK_COPY.en, T = teamCopy(EN), R = T.review;
const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
// The tables a refused post must leave alone: hours, decisions, the work lane's event log, notifications, people, grants
// and sessions.
const WATCHED = ["work_sessions", "work_decisions", "work_events", "notifications", "principals", "grants", "login_sessions"] as const;
/** Never on Sultan Co's review for its own owner: the other company (its shop and person) and the sub-company. */
const NEVER = ["Salmiya", "Qasim", "Kids Corner", "Kira"];

type Persona = "owner" | "recruiter" | "manager" | "ownerQ" | "amal" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const shop: Record<"avenues" | "marina" | "kids" | "salmiya", string> = { avenues: "", marina: "", kids: "", salmiya: "" };
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
const hours = {} as Record<"morning" | "afternoon" | "badr" | "kira" | "qasim", string>;
let lastMonth = "", tenth = "";

/** Row count and an order-independent hash of every watched table. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of WATCHED) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
/** The Kuwait date of a stored timestamp, so a date the gateway stamped is checked against what it stored, across midnight too. */
const kuwaitDayOf = async (sql: string, args: unknown[]) => (await pool.query<{ d: string }>(`SELECT (${sql} AT TIME ZONE 'Asia/Kuwait')::date::text AS d`, args)).rows[0]!.d;
const sessionRow = async (id: string) => (await pool.query<{ status: string; decision_id: string | null }>(
  "SELECT status, decision_id::text AS decision_id FROM work_sessions WHERE id = $1", [id])).rows[0]!;

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail; the helper proves the pool
  // reaches that new, empty database before it migrates, and every connection below uses only its exact URL.
  db = await isolatedImportDatabase(BASE_URL, "o11", (drop) => { dropDb = drop; }, "work_acceptance_");
  pool = db.pool;
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM work_sessions) AS s")).rows,
    [{ g: 0, s: 0 }], "the suite's own database starts with no grant and no hours");
  // The hours are on a fixed day of last month and every read names its range, so no check depends on today's date.
  const today = (await pool.query<{ d: string }>("SELECT (now() AT TIME ZONE 'Asia/Kuwait')::date::text AS d")).rows[0]!.d;
  lastMonth = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 2, 1)).toISOString().slice(0, 7);
  tenth = `${lastMonth}-10`;
  // root is StudentHub. Sultan Co (P) has two shops and a sub-company, Sultan Kids (K), with one; Other Co (Q) has one.
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','Sultan Co','root'),('K','Sultan Kids','P'),('Q','Other Co','root')");
  for (const [key, org, name] of [["avenues", "P", "Avenues"], ["marina", "P", "Marina"], ["kids", "K", "Kids Corner"], ["salmiya", "Q", "Salmiya"]] as const) {
    shop[key] = randomUUID();
    await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,$3,$4,$4)", [shop[key], org, name, "a".repeat(64)]);
  }
  for (const [id, name] of [["stf", "Staff Sara"], ["owner", "Owner Omar"], ["recruiter", "Recruiter Rami"], ["manager", "Manager Mona"], ["ownerQ", "Owner Qais"],
    ["amal", "Amal Q"], ["badr", "Badr K"], ["kira", "Kira S"], ["qasim", "Qasim T"]] as const) {
    await pool.query("INSERT INTO principals(id,display_name) VALUES($1,$2)", [id, name]);
  }
  // Sultan Co's owner reaches Sultan Co only (self); its recruiter reaches Sultan Kids too (subtree); Mona manages Marina.
  await pool.query(`INSERT INTO grants(principal_id,org_id,role,scope) VALUES ('stf','root','staff','subtree'),('owner','P','org-owner','self'),
    ('recruiter','P','recruiter','subtree'),('ownerQ','Q','org-owner','self')`);
  await pool.query("INSERT INTO store_manager_access(id,org_id,store_id,principal_id,granted_by) VALUES($1,'P',$2,'manager','owner')", [randomUUID(), shop.marina]);
  for (const persona of ["owner", "recruiter", "manager", "ownerQ", "amal"] as const) { sessions[persona] = token(); await logins.sessions.put({ id: sessions[persona], personId: persona }); }
  sessions.unknown = token();
  // One active pay contract per person and shop, as a placement needs.
  const placedAt = [["amal", "P", shop.marina], ["badr", "P", shop.avenues], ["kira", "K", shop.kids], ["qasim", "Q", shop.salmiya]] as const;
  for (const [person, org, store] of placedAt) {
    const currency = randomUUID();
    await pool.query("INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,status,created_by_ref,updated_by_ref,created_at,updated_at) VALUES($1,'currency',$2,$2,'active',$3,$3,now(),now())",
      [currency, `kwd-${currency}`, "a".repeat(64)]);
    await pool.query(`INSERT INTO pay_contracts(id,candidate_principal_id,company_org_id,store_id,pay_model,start_date,currency_id,transfer_cost,auto_generate,status,candidate_hourly_rate,company_hourly_rate,created_at,updated_at)
      VALUES($1,$2,$3,$4,'hourly','2020-01-01',$5,0,false,'active',1,2,clock_timestamp(),clock_timestamp())`, [randomUUID(), person, org, store, currency]);
  }
  // Fixture only, through the work lane's own services: each person placed at their shop from the first of last month by
  // staff; on the 10th Amal logged 09:00 to 11:00 and 13:00 to 14:30, Badr 10:00 to 12:00, Kira 08:00 to 09:00 and Qasim
  // 09:00 to 17:00, all waiting.
  const grants = new PostgresAuthzStore(pool), newId = () => randomUUID();
  const placements = new PlacementService({ store: new PostgresWorkPlacementStore(pool), grants, newId });
  for (const [person, , store] of placedAt) assert.equal((await placements.place("stf", { personId: person, storeId: store, startDate: `${lastMonth}-01`, endDate: null })).kind, "placed", person);
  const work = new SessionService({ store: new PostgresWorkSessionStore(pool), newId });
  for (const [key, person, from, to] of [["morning", "amal", "09:00", "11:00"], ["afternoon", "amal", "13:00", "14:30"], ["badr", "badr", "10:00", "12:00"],
    ["kira", "kira", "08:00", "09:00"], ["qasim", "qasim", "09:00", "17:00"]] as const) {
    const out = await work.addManual(person, { startedAt: `${tenth}T${from}:00+03:00`, endedAt: `${tenth}T${to}:00+03:00` });
    assert.equal(out.kind, "added", key);
    hours[key] = out.kind === "added" ? out.session.id : "";
  }
});
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

async function gateway(t: TestContext, enabled = true) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`, SAFE_WRITE_SIGNING_KEY: randomBytes(32).toString("base64"),
    ...(enabled ? { WORK_LANE_ENABLED: "true" } : {}),
  };
  const runtime = createRuntimeLoginFromEnv(env)!;
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  t.after(async () => { try { server.closeAllConnections(); server.close(); } finally { await runtime.close(); } });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const send = async (persona: Persona | null, path: string, form?: Record<string, string> | [string, string][], origin = ORIGIN) => {
    const res = await fetch(base + path, { method: form ? "POST" : "GET", redirect: "manual",
      headers: { accept: "text/html", ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin, "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site",
        ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) }, ...(form ? { body: new URLSearchParams(form).toString() } : {}) });
    return { status: res.status, location: res.headers.get("location"), cache: res.headers.get("cache-control"), body: await res.text() };
  };
  /** A page: the status expected, not cached, and none of `never` anywhere in the whole response. */
  const page = async (persona: Persona | null, path: string, status = 200, form?: Record<string, string> | [string, string][], never: readonly string[] = NEVER) => {
    const res = await send(persona, path, form);
    assert.equal(res.status, status, `${persona} ${path}: ${res.status}`);
    assert.equal(res.cache, "no-store", `${path}: not cached`);
    for (const word of never) assert.equal(res.body.includes(word), false, `${persona} ${path}: ${word} never shows`);
    return res.body;
  };
  /** A form post that succeeded: a 303 to exactly `location`, not cached. */
  const posted = async (persona: Persona, path: string, form: Record<string, string> | [string, string][], location: string) => {
    const res = await send(persona, path, form);
    assert.deepEqual([res.status, res.location, res.cache], [303, location, "no-store"], `${path} answered ${res.status} ${res.location}`);
  };
  return { send, page, posted };
}
const RANGE = () => `from=${lastMonth}-01&to=${lastMonth}-28&status=`;
const time = (from: string, to: string, seconds: number) => T.common.timeRange(EN.longDate(tenth), from, to, EN.duration(seconds));
/** One entry as the review lists it, waiting, with its checkbox. */
const waiting = (id: string, who: string, from: string, to: string, seconds: number, store: string) =>
  `<li class="p-card" id="s-${id}"><h3><input type="checkbox" name="sessionId" value="${id}" aria-label="${esc(R.select(who, time(from, to, seconds)))}"> ${esc(who)}</h3><p>${esc(time(from, to, seconds))} · ${store}</p><p><strong>${EN.status.pending}</strong> · ${R.marks.manual}</p>`;
const listed = (html: string) => (html.match(/<li class="p-card" id="s-[0-9a-f-]{36}">/g) ?? []).length;

test("WORK_COMPANY_REVIEW_ACCEPT_NORMAL a company reviews its hours with filters, approves and rejects entries and undoes a decision, each stored as posted; a sub-company and a store manager see their own reach", async (t) => {
  const { page, posted } = await gateway(t);
  const base = `/organization/P/work?${RANGE()}`;
  const review = await page("owner", base);
  assert.ok(review.includes(`<h1>${R.titles.company}</h1>`), "the work review");
  assert.ok(review.includes(waiting(hours.morning, "Amal Q", "09:00", "11:00", 7200, "Marina")), "Amal's morning");
  assert.ok(review.includes(waiting(hours.afternoon, "Amal Q", "13:00", "14:30", 5400, "Marina")), "Amal's afternoon");
  assert.ok(review.includes(waiting(hours.badr, "Badr K", "10:00", "12:00", 7200, "Avenues")), "Badr's hours");
  assert.equal(listed(review), 3, "exactly Sultan Co's three entries (not the sub-company's or Other Co's)");
  assert.ok(review.includes(`<p>${esc(R.totals(EN.duration(0), EN.duration(19800), EN.duration(0), 0))}</p>`), "five and a half hours waiting");
  assert.ok(review.includes(`<input type="hidden" name="back" value="${esc(base)}">`), "the way back keeps the filters");
  assert.ok(review.includes(`<button type="submit" name="action" value="approve">${R.approve}</button> <button type="submit" name="action" value="reject">${R.reject}</button>`), "approve and reject");
  assert.equal(review.includes("/work/corrections/new") || review.includes("/work/logs/remove"), false, "no staff-only correction or removal links");
  // One shop, waiting only.
  const avenues = await page("owner", `/organization/P/work?from=${lastMonth}-01&to=${lastMonth}-28&status=pending&store=${shop.avenues}`);
  assert.ok(avenues.includes(waiting(hours.badr, "Badr K", "10:00", "12:00", 7200, "Avenues")), "Badr at Avenues");
  assert.equal(listed(avenues), 1, "only Avenues");

  // Approve the morning with a shared note and a rating; reject the afternoon with a reason.
  await posted("owner", "/organization/P/work/decide", { sessionId: hours.morning, action: "approve", reason: "", note: "public-note", notePublic: "on", rating: "4", back: base }, `${base}&done=decided`);
  await posted("owner", "/organization/P/work/decide", { sessionId: hours.afternoon, action: "reject", reason: "No shift that afternoon", note: "", rating: "", back: base }, `${base}&done=decided`);
  const decided = (await pool.query("SELECT outcome, session_ids::text[] AS ids, reason, note, note_public, rating, decided_by FROM work_decisions ORDER BY decided_at, id")).rows;
  assert.deepEqual(decided, [
    { outcome: "approved", ids: [hours.morning], reason: null, note: "public-note", note_public: true, rating: 4, decided_by: "owner" },
    { outcome: "rejected", ids: [hours.afternoon], reason: "No shift that afternoon", note: null, note_public: false, rating: null, decided_by: "owner" },
  ], "both decisions stored as posted, by the owner");
  assert.deepEqual([(await sessionRow(hours.morning)).status, (await sessionRow(hours.afternoon)).status, (await sessionRow(hours.badr)).status], ["approved", "rejected", "pending"], "the hours carry them");
  const shown = await page("owner", `${base}&done=decided`);
  // Each decision's own stored day.
  const decidedOn = (session: string, outcome: string) => kuwaitDayOf("(SELECT decided_at FROM work_decisions WHERE $1 = ANY(session_ids::text[]) AND outcome = $2)", [session, outcome]);
  const approvedOn = await decidedOn(hours.morning, "approved"), rejectedOn = await decidedOn(hours.afternoon, "rejected");
  assert.ok(shown.includes(`<section class="p-notice p-notice-success" role="status"><p>${R.done.decided}</p></section>`), "the decided notice");
  assert.ok(shown.includes(`<p>${esc(R.note(true, "public-note"))}</p><p>${R.rating(4)}</p><p>${esc(R.decided(EN.longDate(approvedOn), "Owner Omar"))}</p><button type="submit" name="undo" value="${hours.morning}">${R.undo}</button>`), "the approval");
  assert.ok(shown.includes(`<p>${esc(R.reason("No shift that afternoon"))}</p><p>${esc(R.decided(EN.longDate(rejectedOn), "Owner Omar"))}</p><button type="submit" name="undo" value="${hours.afternoon}">${R.undo}</button>`), "the rejection");
  assert.ok(shown.includes(`<p>${esc(R.totals(EN.duration(7200), EN.duration(7200), EN.duration(5400), 0))}</p>`), "the totals follow");

  // Undo the rejection: the afternoon is waiting again.
  await posted("owner", "/organization/P/work/decide", { undo: hours.afternoon, back: base }, `${base}&done=undone`);
  const undone = (await pool.query<{ id: string; outcome: string; ids: string[]; decided_by: string }>(
    "SELECT id::text AS id, outcome, session_ids::text[] AS ids, decided_by FROM work_decisions ORDER BY decided_at DESC, id LIMIT 1")).rows[0]!;
  assert.deepEqual({ ...undone, id: "" }, { id: "", outcome: "undone", ids: [hours.afternoon], decided_by: "owner" }, "the undo stored, by the owner");
  assert.deepEqual(await sessionRow(hours.afternoon), { status: "pending", decision_id: undone.id }, "the afternoon waits again");
  assert.ok((await page("owner", `${base}&done=undone`)).includes(`<section class="p-notice p-notice-success" role="status"><p>${esc(R.done.undone!)}</p></section>`), "the undone notice");

  // A subtree grant reaches the sub-company's hours too; a store manager falls back to the store they manage.
  const subtree = await page("recruiter", base, 200, undefined, ["Salmiya", "Qasim"]);
  assert.ok(subtree.includes(waiting(hours.kira, "Kira S", "08:00", "09:00", 3600, "Kids Corner")), "the recruiter sees Sultan Kids' hours");
  assert.equal(listed(subtree), 4, "Sultan Co's three entries and Sultan Kids' one");
  const managed = await page("manager", base, 200, undefined, [...NEVER, "Badr K", "Avenues</p>"]);
  assert.equal(listed(managed), 2, "the manager of Marina sees Marina's two entries only");
  assert.ok(managed.includes(`id="s-${hours.morning}"`) && managed.includes(`id="s-${hours.afternoon}"`), "Amal's two entries at Marina");
});

test("WORK_COMPANY_REVIEW_ACCEPT_DENIED another company, a person and an unknown session can't read the review; hours outside the actor's reach, a cross-site post and bad input are refused and change nothing", async (t) => {
  const { send, page } = await gateway(t);
  const base = `/organization/P/work?${RANGE()}`;
  const held = await snapshot();
  // Reading.
  for (const persona of ["ownerQ", "amal"] as const) {
    const denied = await page(persona, base, 403);
    assert.ok(denied.includes(`<h1>${R.denied[0]}</h1>`), `${persona}: not theirs to review`);
  }
  for (const persona of [null, "unknown"] as const) assert.ok((await page(persona, base, 401)).includes(`<h1>${T.common.signIn}</h1>`), `${persona ?? "signed out"}: sign in`);
  assert.ok((await page("owner", `/organization/P/work?from=${lastMonth}-01&to=${lastMonth}-28&status=maybe`, 400)).includes(`<h1>${R.badFilters[0]}</h1>`), "a status not in the list");
  // Deciding.
  const decide = (sessionId: string) => ({ sessionId, action: "approve", reason: "", note: "", rating: "", back: base });
  for (const id of [hours.qasim, hours.kira]) {
    const refused = await page("owner", "/organization/P/work/decide", 409, decide(id));
    assert.ok(refused.includes(`<section class="p-notice p-notice-error" role="alert"><p>${esc(R.decideRefusals.session_not_found!)}</p></section>`), "the owner can't decide another company's or the sub-company's hours");
  }
  assert.ok((await page("manager", "/organization/P/work/decide", 409, decide(hours.badr), [...NEVER, "Badr K"])).includes(esc(R.decideRefusals.session_not_found!)), "a manager can't decide another shop's hours");
  assert.ok((await page("ownerQ", "/organization/P/work/decide", 403, decide(hours.badr))).includes(`<h1>${R.denied[0]}</h1>`), "another company's owner is refused");
  assert.ok((await page("amal", "/organization/P/work/decide", 403, decide(hours.morning))).includes(`<h1>${R.denied[0]}</h1>`), "the person whose hours they are can't decide them");
  assert.ok((await page("owner", "/organization/P/work/decide", 400, { ...decide(hours.badr), rating: "9" })).includes(esc(R.decideRefusals.invalid_input!)), "a rating out of range");
  const cross = await send("owner", "/organization/P/work/decide", decide(hours.badr), "https://elsewhere.test.invalid");
  assert.equal(cross.status, 403, "a cross-site post");
  assert.ok(cross.body.includes(`<h1>${T.common.refused[0]}</h1>`));
  assert.deepEqual((await sessionRow(hours.badr)).status, "pending", "Badr's hours are still waiting");
  assert.deepEqual(await snapshot(), held, "no denied call changed the seven watched tables");
});

test("WORK_COMPANY_REVIEW_ACCEPT_OFF with the work lane switched off the review answers unavailable, even to the company's owner", async (t) => {
  const { page } = await gateway(t, false);
  const off = await page("owner", `/organization/P/work?${RANGE()}`, 503);
  assert.ok(off.includes(`<h1>${T.common.unavailable[0]}</h1>`), "switched off");
  assert.equal(off.includes("Amal Q"), false, "nothing of the hours");
});
