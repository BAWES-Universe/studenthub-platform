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

// Synthetic acceptance evidence for release row M-03, a store's time approvals (/store/<store>/time-approvals, its decide
// form, and /store/<store>/time-approvals/<session>?date= for one entry): the store's hours, waiting first, decided from
// the queue or from one entry's page, a decision undone there. It is not release verification: the row stays "built"
// until the separate release check signs it off.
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
/** Never on Marina's screens: another shop's hours (Badr at Avenues) and the other company (Qasim at Salmiya). */
const NEVER = ["Badr K", "Avenues", "Salmiya", "Qasim"];

type Persona = "owner" | "manager" | "managerA" | "ownerQ" | "amal" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const shop: Record<"avenues" | "marina" | "salmiya", string> = { avenues: "", marina: "", salmiya: "" };
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
const hours = {} as Record<"morning" | "afternoon" | "badr" | "qasim", string>;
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
  db = await isolatedImportDatabase(BASE_URL, "m03", (drop) => { dropDb = drop; }, "work_acceptance_");
  pool = db.pool;
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM work_sessions) AS s")).rows,
    [{ g: 0, s: 0 }], "the suite's own database starts with no grant and no hours");
  // The hours are on a fixed day of last month and every read names its range, so no check depends on today's date.
  const today = (await pool.query<{ d: string }>("SELECT (now() AT TIME ZONE 'Asia/Kuwait')::date::text AS d")).rows[0]!.d;
  lastMonth = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 2, 1)).toISOString().slice(0, 7);
  tenth = `${lastMonth}-10`;
  // root is StudentHub. Sultan Co (P) has two shops, Other Co (Q) one.
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','Sultan Co','root'),('Q','Other Co','root')");
  for (const [key, org, name] of [["avenues", "P", "Avenues"], ["marina", "P", "Marina"], ["salmiya", "Q", "Salmiya"]] as const) {
    shop[key] = randomUUID();
    await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,$3,$4,$4)", [shop[key], org, name, "a".repeat(64)]);
  }
  for (const [id, name] of [["stf", "Staff Sara"], ["owner", "Owner Omar"], ["manager", "Manager Mona"], ["managerA", "Manager Ali"], ["ownerQ", "Owner Qais"],
    ["amal", "Amal Q"], ["badr", "Badr K"], ["qasim", "Qasim T"]] as const) {
    await pool.query("INSERT INTO principals(id,display_name) VALUES($1,$2)", [id, name]);
  }
  // Mona manages Marina and Ali manages Avenues (live store_manager_access rows); Sultan Co's owner covers both shops.
  await pool.query("INSERT INTO grants(principal_id,org_id,role,scope) VALUES ('stf','root','staff','subtree'),('owner','P','org-owner','self'),('ownerQ','Q','org-owner','self')");
  for (const [manager, store] of [["manager", shop.marina], ["managerA", shop.avenues]] as const)
    await pool.query("INSERT INTO store_manager_access(id,org_id,store_id,principal_id,granted_by) VALUES($1,'P',$2,$3,'owner')", [randomUUID(), store, manager]);
  for (const persona of ["owner", "manager", "managerA", "ownerQ", "amal"] as const) { sessions[persona] = token(); await logins.sessions.put({ id: sessions[persona], personId: persona }); }
  sessions.unknown = token();
  // One active pay contract per person and shop, as a placement needs.
  const placedAt = [["amal", "P", shop.marina], ["badr", "P", shop.avenues], ["qasim", "Q", shop.salmiya]] as const;
  for (const [person, org, store] of placedAt) {
    const currency = randomUUID();
    await pool.query("INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,status,created_by_ref,updated_by_ref,created_at,updated_at) VALUES($1,'currency',$2,$2,'active',$3,$3,now(),now())",
      [currency, `kwd-${currency}`, "a".repeat(64)]);
    await pool.query(`INSERT INTO pay_contracts(id,candidate_principal_id,company_org_id,store_id,pay_model,start_date,currency_id,transfer_cost,auto_generate,status,candidate_hourly_rate,company_hourly_rate,created_at,updated_at)
      VALUES($1,$2,$3,$4,'hourly','2020-01-01',$5,0,false,'active',1,2,clock_timestamp(),clock_timestamp())`, [randomUUID(), person, org, store, currency]);
  }
  // Fixture only, through the work lane's own services: each person placed at their shop from the first of last month by
  // staff; on the 10th Amal logged 09:00 to 11:00 and 13:00 to 14:30 (Marina), Badr 10:00 to 12:00 (Avenues) and Qasim
  // 09:00 to 17:00 (Salmiya), all waiting.
  const grants = new PostgresAuthzStore(pool), newId = () => randomUUID();
  const placements = new PlacementService({ store: new PostgresWorkPlacementStore(pool), grants, newId });
  for (const [person, , store] of placedAt) assert.equal((await placements.place("stf", { personId: person, storeId: store, startDate: `${lastMonth}-01`, endDate: null })).kind, "placed", person);
  const work = new SessionService({ store: new PostgresWorkSessionStore(pool), newId });
  for (const [key, person, from, to] of [["morning", "amal", "09:00", "11:00"], ["afternoon", "amal", "13:00", "14:30"], ["badr", "badr", "10:00", "12:00"],
    ["qasim", "qasim", "09:00", "17:00"]] as const) {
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
const RANGE = () => `from=${lastMonth}-01&to=${lastMonth}-28`;
const time = (from: string, to: string, seconds: number) => T.common.timeRange(EN.longDate(tenth), from, to, EN.duration(seconds));
const queuePath = () => `/store/${shop.marina}/time-approvals`;
const entryPath = (id: string, date = tenth) => `${queuePath()}/${id}?date=${date}`;
/** One entry as the queue lists it, waiting, with its checkbox. */
const waiting = (id: string, who: string, from: string, to: string, seconds: number, store: string) =>
  `<li class="p-card" id="s-${id}"><h3><input type="checkbox" name="sessionId" value="${id}" aria-label="${esc(R.select(who, time(from, to, seconds)))}"> ${esc(who)}</h3><p>${esc(time(from, to, seconds))} · ${store}</p><p><strong>${EN.status.pending}</strong> · ${R.marks.manual}</p>`;
const listed = (html: string) => (html.match(/<li class="p-card" id="s-[0-9a-f-]{36}">/g) ?? []).length;
const nav = () => `<nav class="p-card" aria-label="${R.storeNav}"><a href="/store/${shop.marina}/time-approvals" aria-current="page">${R.approvalsTab}</a> · <a href="/store/${shop.marina}/assignment-changes">${R.changesTab}</a></nav>`;
const done = (text: string) => `<section class="p-notice p-notice-success" role="status"><p>${esc(text)}</p></section>`;
const decidedOn = (session: string, outcome: string) => kuwaitDayOf("(SELECT decided_at FROM work_decisions WHERE $1 = ANY(session_ids::text[]) AND outcome = $2)", [session, outcome]);

test("WORK_STORE_APPROVALS_ACCEPT_NORMAL a store's manager sees its hours waiting first, decides one entry on its own page and another from the queue, and undoes a decision, each stored as posted", async (t) => {
  const { page, posted } = await gateway(t);
  // The queue: no status chosen means waiting hours only, at this store only.
  const queue = await page("manager", `${queuePath()}?${RANGE()}`);
  assert.ok(queue.includes(`<h1>${esc(R.titles.approvals("Marina"))}</h1>`), "Time approvals: Marina");
  assert.ok(queue.includes(nav()), "the store tabs, Time approvals current");
  assert.ok(queue.includes(`<option value="pending" selected>${EN.status.pending}</option>`), "waiting is the default status");
  for (const [id, from, to, seconds] of [[hours.morning, "09:00", "11:00", 7200], [hours.afternoon, "13:00", "14:30", 5400]] as const) {
    assert.ok(queue.includes(waiting(id, "Amal Q", from, to, seconds, "Marina")), `Amal ${from}`);
    assert.ok(queue.includes(`<p><a href="${entryPath(id)}">${R.details}</a></p></li>`), `the details link ${from}`);
  }
  assert.equal(listed(queue), 2, "exactly Marina's two entries");
  assert.ok(queue.includes(`<p>${esc(R.totals(EN.duration(0), EN.duration(12600), EN.duration(0), 0))}</p>`), "three and a half hours waiting");
  assert.equal(queue.includes("/exports/"), false, "a store screen has no export buttons");

  // One entry on its own page: approve it with a shared note and a rating.
  const entry = await page("manager", entryPath(hours.morning));
  assert.ok(entry.includes(`<h1>${esc(R.sessionTitle("Amal Q"))}</h1>`), "the entry's title");
  assert.ok(entry.includes(`<section class="p-card" aria-labelledby="entry-heading"><h2 id="entry-heading">Amal Q</h2><p>${esc(time("09:00", "11:00", 7200))} · Marina</p><p><strong>${EN.status.pending}</strong> · ${R.marks.manual}</p></section>`), "the entry");
  assert.ok(entry.includes(`<input type="hidden" name="back" value="${esc(entryPath(hours.morning))}"><input type="hidden" name="sessionId" value="${hours.morning}">`), "the form decides this entry and comes back here");
  assert.ok(entry.includes(`<nav class="p-card"><a href="${queuePath()}">${R.backToQueue}</a></nav>`), "back to the queue");
  await posted("manager", `${queuePath()}/decide`, { sessionId: hours.morning, action: "approve", reason: "", note: "well done", notePublic: "on", rating: "5", back: entryPath(hours.morning) },
    `${queuePath()}/${hours.morning}?date=${tenth}&done=decided`);
  const approved = (await pool.query("SELECT outcome, session_ids::text[] AS ids, reason, note, note_public, rating, decided_by FROM work_decisions ORDER BY decided_at, id")).rows;
  assert.deepEqual(approved, [{ outcome: "approved", ids: [hours.morning], reason: null, note: "well done", note_public: true, rating: 5, decided_by: "manager" }], "the approval, by the manager");
  assert.deepEqual((await sessionRow(hours.morning)).status, "approved");
  const after = await page("manager", `${entryPath(hours.morning)}&done=decided`);
  assert.ok(after.includes(done(R.done.decided!)), "the decided notice, on the entry's page");
  assert.ok(after.includes(`<p><strong>${EN.status.approved}</strong> · ${R.marks.manual}</p><p>${esc(R.note(true, "well done"))}</p><p>${R.rating(5)}</p><p>${esc(R.decided(EN.longDate(await decidedOn(hours.morning, "approved")), "Manager Mona"))}</p></section>`), "the decision on the entry");
  assert.ok(after.includes(`<button type="submit" name="undo" value="${hours.morning}">${R.undo}</button>`), "and its undo button");

  // The queue, waiting only, now holds the afternoon; reject it from there with a reason.
  const left = await page("manager", `${queuePath()}?${RANGE()}`);
  assert.equal(listed(left), 1, "one entry still waiting");
  assert.ok(left.includes(`id="s-${hours.afternoon}"`), "the afternoon");
  const back = `${queuePath()}?${RANGE()}&status=pending`;
  await posted("manager", `${queuePath()}/decide`, { sessionId: hours.afternoon, action: "reject", reason: "Not on the rota", note: "", rating: "", back }, `${back}&done=decided`);
  assert.deepEqual((await pool.query("SELECT outcome, reason, decided_by FROM work_decisions WHERE $1 = ANY(session_ids::text[])", [hours.afternoon])).rows,
    [{ outcome: "rejected", reason: "Not on the rota", decided_by: "manager" }], "the rejection, by the manager");
  const all = await page("manager", `${queuePath()}?${RANGE()}&status=`);
  assert.equal(listed(all), 2, "every status: both entries");
  assert.ok(all.includes(`<p>${esc(R.reason("Not on the rota"))}</p><p>${esc(R.decided(EN.longDate(await decidedOn(hours.afternoon, "rejected")), "Manager Mona"))}</p>`), "the rejection in the queue");

  // Undo the approval from the entry's page.
  await posted("manager", `${queuePath()}/decide`, { undo: hours.morning, back: entryPath(hours.morning) }, `${queuePath()}/${hours.morning}?date=${tenth}&done=undone`);
  const undone = (await pool.query<{ id: string; outcome: string; decided_by: string }>(
    "SELECT id::text AS id, outcome, decided_by FROM work_decisions ORDER BY decided_at DESC, id LIMIT 1")).rows[0]!;
  assert.deepEqual({ ...undone, id: "" }, { id: "", outcome: "undone", decided_by: "manager" }, "the undo, by the manager");
  assert.deepEqual(await sessionRow(hours.morning), { status: "pending", decision_id: undone.id }, "the morning waits again");
  assert.ok((await page("manager", `${entryPath(hours.morning)}&done=undone`)).includes(done(R.done.undone!)), "the undone notice");

  // The company's owner covers the store too.
  assert.equal(listed(await page("owner", `${queuePath()}?${RANGE()}&status=`)), 2, "Sultan Co's owner sees Marina's two entries");
});

test("WORK_STORE_APPROVALS_ACCEPT_DENIED another store's manager, another company, a person and an unknown session can't use the store's approvals; another store's hours, a wrong date, a cross-site post and the wrong method are refused and change nothing", async (t) => {
  const { send, page } = await gateway(t);
  const held = await snapshot();
  const queue = `${queuePath()}?${RANGE()}`;
  // The queue.
  for (const persona of ["managerA", "ownerQ", "amal"] as const) assert.ok((await page(persona, queue, 403)).includes(`<h1>${R.denied[0]}</h1>`), `${persona}: not theirs to review`);
  for (const persona of [null, "unknown"] as const) assert.ok((await page(persona, queue, 401)).includes(`<h1>${T.common.signIn}</h1>`), `${persona ?? "signed out"}: sign in`);
  assert.ok((await page("manager", `/store/${randomUUID()}/time-approvals`, 404)).includes(`<h1>${R.storeNotFound[0]}</h1>`), "a store that doesn't exist");
  assert.ok((await page("manager", `${queuePath()}/request`, 404, { personId: "badr" })).includes(`<h1>${R.pageNotFound[0]}</h1>`), "the time approvals screen has no request form");
  // One entry: another store's hours, the wrong day, another store's manager and another company's owner all get the same not found.
  const missing = await page("manager", entryPath(randomUUID()), 404);
  assert.ok(missing.includes(`<h1>${R.sessionNotFound[0]}</h1>`), "hours that don't exist");
  for (const [persona, path] of [["manager", entryPath(hours.badr)], ["manager", entryPath(hours.morning, `${lastMonth}-11`)], ["managerA", entryPath(hours.morning)], ["ownerQ", entryPath(hours.morning)], ["amal", entryPath(hours.morning)]] as const)
    assert.equal(await page(persona, path, 404), missing, `${persona} ${path}: the same page as hours that don't exist`);
  assert.ok((await page("manager", entryPath(hours.morning), 405, { x: "1" })).includes(`<h1>${T.common.notAllowed[0]}</h1>`), "an entry's page only reads");
  // Deciding.
  const decide = (sessionId: string) => ({ sessionId, action: "approve", reason: "", note: "", rating: "", back: queue });
  const refused = await page("manager", `${queuePath()}/decide`, 409, decide(hours.badr));
  assert.ok(refused.includes(`<section class="p-notice p-notice-error" role="alert"><p>${esc(R.decideRefusals.session_not_found!)}</p></section>`), "Marina's manager can't decide Avenues' hours");
  assert.ok((await page("managerA", `${queuePath()}/decide`, 403, decide(hours.morning))).includes(`<h1>${R.denied[0]}</h1>`), "Avenues' manager can't decide Marina's hours");
  assert.ok((await page("ownerQ", `${queuePath()}/decide`, 403, decide(hours.morning))).includes(`<h1>${R.denied[0]}</h1>`), "another company's owner is refused");
  const cross = await send("manager", `${queuePath()}/decide`, decide(hours.morning), "https://elsewhere.test.invalid");
  assert.equal(cross.status, 403, "a cross-site post");
  assert.ok(cross.body.includes(`<h1>${T.common.refused[0]}</h1>`));
  assert.deepEqual([(await sessionRow(hours.morning)).status, (await sessionRow(hours.badr)).status], ["pending", "pending"], "the hours are still waiting");
  assert.deepEqual(await snapshot(), held, "no denied call changed the seven watched tables");
});

test("WORK_STORE_APPROVALS_ACCEPT_OFF with the work lane switched off the store's approvals answer unavailable, even to its manager", async (t) => {
  const { page } = await gateway(t, false);
  for (const path of [`${queuePath()}?${RANGE()}`, entryPath(hours.morning)]) {
    const off = await page("manager", path, 503);
    assert.ok(off.includes(`<h1>${T.common.unavailable[0]}</h1>`), `${path}: switched off`);
    assert.equal(off.includes("Amal Q"), false, `${path}: nothing of the hours`);
  }
});
