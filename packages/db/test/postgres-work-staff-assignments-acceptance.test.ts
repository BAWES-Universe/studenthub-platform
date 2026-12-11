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

// Synthetic acceptance evidence for release row A-12, StudentHub staff's work screens: placements (/work/assignments and
// its place, end and request forms) and work logs (/work/logs, its decide form, /work/logs/remove and /work/logs/restore).
// It is not release verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv with the work lane switched on, cookie sessions in
// login_sessions) runs over a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty before any write, migrated, used by every fixture write, the login store and the gateway, and
// dropped afterwards even if setup or a close fails. The fixture's placement, request and hours are made by the work lane's
// own services; every staff action under test is the page's own same-origin form post, read back from the database, and
// every refused post is shown to change nothing.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const EN = WORK_COPY.en, T = teamCopy(EN), S = T.staff, R = T.review;
const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
// The tables a refused post must leave alone: placements, requests, hours, decisions, the work lane's event log, people,
// grants and sessions.
const WATCHED = ["work_assignments", "work_assignment_requests", "work_sessions", "work_decisions", "work_events", "principals", "grants", "login_sessions"] as const;
/** Never on any staff page of Sultan Co: the other company's shop. */
const NEVER = ["Salmiya"];

type Persona = "stf" | "owner" | "ownerQ" | "amal" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const shop: Record<"avenues" | "marina" | "salmiya", string> = { avenues: "", marina: "", salmiya: "" };
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
const hours = {} as Record<"morning" | "afternoon", string>;
let today = "", lastMonth = "", tenth = "", requestId = "", amalPlacement = "";
const day = (offset: number) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);

/** Row count and an order-independent hash of every watched table. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of WATCHED) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
const placementRows = async () => (await pool.query<{ id: string; person: string; store_id: string; start_date: string; end_date: string | null; source: string; request_id: string | null; created_by: string }>(
  "SELECT id, person_principal_id AS person, store_id::text AS store_id, start_date::text AS start_date, end_date::text AS end_date, source, request_id::text AS request_id, created_by FROM work_assignments ORDER BY person_principal_id, start_date")).rows;
/** The Kuwait date of a stored timestamp, so a date the gateway stamped is checked against what it stored, across midnight too. */
const kuwaitDayOf = async (sql: string, args: unknown[]) => (await pool.query<{ d: string }>(`SELECT (${sql} AT TIME ZONE 'Asia/Kuwait')::date::text AS d`, args)).rows[0]!.d;
const sessionRow = async (id: string) => (await pool.query<{ status: string; decision_id: string | null; deleted_by: string | null; delete_reason: string | null; deleted: boolean }>(
  "SELECT status, decision_id::text AS decision_id, deleted_by, delete_reason, deleted_at IS NOT NULL AS deleted FROM work_sessions WHERE id = $1", [id])).rows[0]!;

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail; the helper proves the pool
  // reaches that new, empty database before it migrates, and every connection below uses only its exact URL.
  db = await isolatedImportDatabase(BASE_URL, "a12", (drop) => { dropDb = drop; }, "work_acceptance_");
  pool = db.pool;
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM work_assignments) AS a, (SELECT count(*)::int FROM work_sessions) AS s")).rows,
    [{ g: 0, a: 0, s: 0 }], "the suite's own database starts with no grant, no placement and no hours");
  today = (await pool.query<{ d: string }>("SELECT (now() AT TIME ZONE 'Asia/Kuwait')::date::text AS d")).rows[0]!.d;
  lastMonth = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 2, 1)).toISOString().slice(0, 7);
  tenth = `${lastMonth}-10`;
  // root is StudentHub; Sultan Co (P) has two shops, Other Co (Q) one.
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','Sultan Co','root'),('Q','Other Co','root')");
  for (const [key, org, name] of [["avenues", "P", "Avenues"], ["marina", "P", "Marina"], ["salmiya", "Q", "Salmiya"]] as const) {
    shop[key] = randomUUID();
    await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,$3,$4,$4)", [shop[key], org, name, "a".repeat(64)]);
  }
  for (const [id, name] of [["stf", "Staff Sara"], ["owner", "Owner Omar"], ["ownerQ", "Owner Qais"], ["amal", "Amal Q"], ["badr", "Badr K"], ["rana", "Rana S"]] as const) {
    await pool.query("INSERT INTO principals(id,display_name) VALUES($1,$2)", [id, name]);
  }
  await pool.query("INSERT INTO grants(principal_id,org_id,role,scope) VALUES ('stf','root','staff','subtree'),('owner','P','org-owner','self'),('ownerQ','Q','org-owner','self')");
  for (const persona of ["stf", "owner", "ownerQ", "amal"] as const) { sessions[persona] = token(); await logins.sessions.put({ id: sessions[persona], personId: persona }); }
  sessions.unknown = token();
  // One active pay contract per person and shop, as a placement needs.
  for (const [person, store] of [["amal", shop.marina], ["badr", shop.avenues], ["rana", shop.avenues]] as const) {
    const currency = randomUUID();
    await pool.query("INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,status,created_by_ref,updated_by_ref,created_at,updated_at) VALUES($1,'currency',$2,$2,'active',$3,$3,now(),now())",
      [currency, `kwd-${currency}`, "a".repeat(64)]);
    await pool.query(`INSERT INTO pay_contracts(id,candidate_principal_id,company_org_id,store_id,pay_model,start_date,currency_id,transfer_cost,auto_generate,status,candidate_hourly_rate,company_hourly_rate,created_at,updated_at)
      VALUES($1,$2,'P',$3,'hourly','2020-01-01',$4,0,false,'active',1,2,clock_timestamp(),clock_timestamp())`, [randomUUID(), person, store, currency]);
  }
  // Fixture only, through the work lane's own services: Amal placed at Marina from the first of last month by staff; Sultan
  // Co's owner asks for Rana at Avenues; on the 10th Amal logged 09:00 to 11:00 and 13:00 to 14:30, both waiting.
  const grants = new PostgresAuthzStore(pool), newId = () => randomUUID();
  const placements = new PlacementService({ store: new PostgresWorkPlacementStore(pool), grants, newId });
  const placed = await placements.place("stf", { personId: "amal", storeId: shop.marina, startDate: `${lastMonth}-01`, endDate: null });
  assert.equal(placed.kind, "placed");
  amalPlacement = placed.kind === "placed" ? placed.assignment.id : "";
  const asked = await placements.request("owner", { personId: "rana", storeId: shop.avenues, note: "rana-note" });
  assert.equal(asked.kind, "requested");
  requestId = asked.kind === "requested" ? asked.request.id : "";
  const work = new SessionService({ store: new PostgresWorkSessionStore(pool), newId });
  for (const [key, from, to] of [["morning", "09:00", "11:00"], ["afternoon", "13:00", "14:30"]] as const) {
    const out = await work.addManual("amal", { startedAt: `${tenth}T${from}:00+03:00`, endedAt: `${tenth}T${to}:00+03:00` });
    assert.equal(out.kind, "added", key);
    hours[key] = out.kind === "added" ? out.session.id : "";
  }
});
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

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
  const send = async (persona: Persona | null, path: string, form?: Record<string, string> | [string, string][], origin = ORIGIN) => {
    const res = await fetch(base + path, { method: form ? "POST" : "GET", redirect: "manual",
      headers: { accept: "text/html", ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin, "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site",
        ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) }, ...(form ? { body: new URLSearchParams(form).toString() } : {}) });
    return { status: res.status, location: res.headers.get("location"), cache: res.headers.get("cache-control"), body: await res.text() };
  };
  /** A page: the status expected, not cached, and nothing of the other company anywhere in the whole response. */
  const page = async (persona: Persona | null, path: string, status = 200, form?: Record<string, string> | [string, string][]) => {
    const res = await send(persona, path, form);
    assert.equal(res.status, status, `${persona} ${path}: ${res.status}`);
    assert.equal(res.cache, "no-store", `${path}: not cached`);
    for (const word of NEVER) assert.equal(res.body.includes(word), false, `${persona} ${path}: ${word} never shows`);
    return res.body;
  };
  /** A form post that succeeded: a 303 to exactly `location`, not cached. */
  const posted = async (persona: Persona, path: string, form: Record<string, string> | [string, string][], location: string) => {
    const res = await send(persona, path, form);
    assert.deepEqual([res.status, res.location, res.cache], [303, location, "no-store"], `${path} answered ${res.status} ${res.location}`);
  };
  return { send, page, posted };
}
const notice = (text: string) => `<section class="p-notice p-notice-success" role="status"><p>${esc(text)}</p></section>`;

test("WORK_STAFF_ASSIGN_ACCEPT_NORMAL staff open a company, see its waiting request and placements, place a person, set an end date and accept the request, each stored as posted", async (t) => {
  const { page, posted } = await gateway(t);
  // No company chosen: the company picker and the prompt.
  const pick = await page("stf", "/work/assignments");
  assert.ok(pick.includes(`<form method="get" action="/work/assignments" class="p-card" aria-label="${S.companyLabel}"><label>${S.companyId}<input name="org" value="" required maxlength="256"></label>`), "the company picker");
  assert.ok(pick.includes(`<div class="p-empty"><p>${esc(S.openCompany)}</p></div>`), "open a company");
  assert.ok(pick.includes(`<a href="/work/assignments" aria-current="page">${S.placementsTab}</a>`), "the placements tab is current");

  // Sultan Co: Rana's request waiting, Amal placed at Marina, and a place form offering only Sultan Co's shops.
  const company = await page("stf", "/work/assignments?org=P");
  const askedOn = await kuwaitDayOf("(SELECT requested_at FROM work_assignment_requests WHERE id = $1)", [requestId]);
  const hidden = `<input type="hidden" name="org" value="P">`;
  assert.ok(company.includes(`<li class="p-card"><h3>Rana S</h3><p>Avenues · ${esc(S.asked(EN.longDate(askedOn)))} · ${S.requestStatus.pending}</p><p>${esc(S.theirNote("rana-note"))}</p>`), "Rana's request, waiting");
  assert.ok(company.includes(`<form method="post" action="/work/assignments/request">${hidden}<input type="hidden" name="requestId" value="${requestId}">`), "the request form");
  assert.ok(company.includes(`<h3>Amal Q</h3><p>Marina · ${esc(S.period(EN.longDate(`${lastMonth}-01`), null))} · <strong>${S.stateCurrent}</strong> · ${S.placedBy.staff}</p>`), "Amal at Marina, current");
  assert.ok(company.includes(`<select name="storeId" required><option value="${shop.avenues}">Avenues</option><option value="${shop.marina}">Marina</option></select>`), "Sultan Co's shops only");

  // Place Badr at Avenues from the first of last month.
  const held = await snapshot();
  await posted("stf", "/work/assignments/place", { org: "P", personId: "badr", storeId: shop.avenues, startDate: `${lastMonth}-01`, endDate: "", payContractId: "" }, "/work/assignments?org=P&done=placed");
  const badr = (await placementRows()).find((a) => a.person === "badr")!;
  assert.deepEqual({ ...badr, id: "" }, { id: "", person: "badr", store_id: shop.avenues, start_date: `${lastMonth}-01`, end_date: null, source: "staff", request_id: null, created_by: "stf" }, "Badr placed at Avenues by staff");
  const placedPage = await page("stf", "/work/assignments?org=P&done=placed");
  assert.ok(placedPage.includes(notice(S.done.placed!)), "the placed notice");
  assert.ok(placedPage.includes(`<h3>Badr K</h3><p>Avenues · ${esc(S.period(EN.longDate(`${lastMonth}-01`), null))} · <strong>${S.stateCurrent}</strong> · ${S.placedBy.staff}</p>`), "Badr listed");
  // Placing him again over the same dates is refused and stores nothing.
  const once = await snapshot();
  assert.notDeepEqual(once, held, "the placement changed the watched tables");
  assert.ok((await page("stf", "/work/assignments/place", 409, { org: "P", personId: "badr", storeId: shop.marina, startDate: today, endDate: "", payContractId: "" }))
    .includes(`<section class="p-notice p-notice-error" role="alert"><p>${esc(S.refusals.overlaps_assignment!)}</p></section>`), "already placed then");
  assert.deepEqual(await snapshot(), once, "the overlapping placement stored nothing");

  // End Badr's placement in twenty days.
  await posted("stf", "/work/assignments/end", { org: "P", assignmentId: badr.id, endDate: day(20) }, "/work/assignments?org=P&done=ended");
  assert.equal((await placementRows()).find((a) => a.id === badr.id)!.end_date, day(20), "the end date stored");
  assert.ok((await page("stf", "/work/assignments?org=P&done=ended")).includes(notice(S.done.ended!)), "the end date notice");

  // Accept Rana's request from today: the request is answered and Rana placed from it.
  await posted("stf", "/work/assignments/request", { org: "P", requestId, decision: "accept", startDate: today, payContractId: "", reason: "" }, "/work/assignments?org=P&done=accepted");
  const request = (await pool.query("SELECT status, decided_by FROM work_assignment_requests WHERE id = $1", [requestId])).rows;
  assert.deepEqual(request, [{ status: "accepted", decided_by: "stf" }], "the request accepted by staff");
  const rana = (await placementRows()).filter((a) => a.person === "rana");
  assert.deepEqual(rana.map((a) => ({ ...a, id: "" })), [{ id: "", person: "rana", store_id: shop.avenues, start_date: today, end_date: null, source: "request", request_id: requestId, created_by: "stf" }], "Rana placed from the request");
  const accepted = await page("stf", "/work/assignments?org=P&done=accepted");
  assert.ok(accepted.includes(notice(S.done.accepted!)), "the accepted notice");
  assert.ok(accepted.includes(`<div class="p-empty"><p>${S.noRequests}</p></div>`), "no request waiting");
  assert.ok(accepted.includes(`<h3>Rana S</h3><p>Avenues · ${esc(S.period(EN.longDate(today), null))} · <strong>${S.stateCurrent}</strong> · ${S.placedBy.request}</p>`), "Rana listed");
  assert.equal((await placementRows()).find((a) => a.id === amalPlacement)!.end_date, null, "Amal's placement untouched");
});

test("WORK_STAFF_LOGS_ACCEPT_NORMAL staff see every company's hours, approve and reject them, undo a decision, remove hours with a reason and put them back, each stored as posted", async (t) => {
  const { page, posted } = await gateway(t);
  const range = `/work/logs?from=${lastMonth}-01&to=${lastMonth}-28&status=`;
  const logs = await page("stf", range);
  assert.ok(logs.includes(`<h1>${R.titles.logs}</h1>`), "the work logs");
  assert.ok(logs.includes(`<p>${esc(R.totals(EN.duration(0), EN.duration(12600), EN.duration(0), 0))}</p>`), "three and a half hours waiting");
  for (const [id, from, to, seconds] of [[hours.morning, "09:00", "11:00", 7200], [hours.afternoon, "13:00", "14:30", 5400]] as const) {
    const time = T.common.timeRange(EN.longDate(tenth), from, to, EN.duration(seconds));
    assert.ok(logs.includes(`<li class="p-card" id="s-${id}"><h3><input type="checkbox" name="sessionId" value="${id}" aria-label="${esc(R.select("Amal Q", time))}"> Amal Q</h3><p>${esc(time)} · Marina</p><p><strong>${EN.status.pending}</strong> · ${R.marks.manual}</p>`), `Amal ${from}`);
    assert.ok(logs.includes(`<a href="/work/corrections/new?session=${id}&amp;date=${tenth}">${R.correct}</a>`), `correct ${from}`);
    assert.ok(logs.includes(`<a href="/work/logs/remove?session=${id}&amp;date=${tenth}">${R.remove}</a>`), `remove ${from}`);
  }
  const back = `/work/logs?from=${lastMonth}-01&to=${lastMonth}-28&status=`;
  assert.ok(logs.includes(`<input type="hidden" name="back" value="${esc(back)}">`), "the way back keeps the filters");

  // Approve the morning with a shared note and a rating; reject the afternoon with a reason.
  await posted("stf", "/work/logs/decide", { sessionId: hours.morning, action: "approve", reason: "", note: "public-note", notePublic: "on", rating: "4", back }, `${back}&done=decided`);
  await posted("stf", "/work/logs/decide", { sessionId: hours.afternoon, action: "reject", reason: "No shift that afternoon", note: "", rating: "", back }, `${back}&done=decided`);
  const decided = (await pool.query("SELECT outcome, session_ids::text[] AS ids, reason, note, note_public, rating, decided_by FROM work_decisions ORDER BY decided_at, id")).rows;
  assert.deepEqual(decided, [
    { outcome: "approved", ids: [hours.morning], reason: null, note: "public-note", note_public: true, rating: 4, decided_by: "stf" },
    { outcome: "rejected", ids: [hours.afternoon], reason: "No shift that afternoon", note: null, note_public: false, rating: null, decided_by: "stf" },
  ], "both decisions stored as posted");
  assert.deepEqual([(await sessionRow(hours.morning)).status, (await sessionRow(hours.afternoon)).status], ["approved", "rejected"], "the hours carry them");
  const shown = await page("stf", `${back}&done=decided`);
  // Each decision's own stored day.
  const decidedOn = async (session: string, outcome: string) =>
    kuwaitDayOf("(SELECT decided_at FROM work_decisions WHERE $1 = ANY(session_ids::text[]) AND outcome = $2)", [session, outcome]);
  const approvedOn = await decidedOn(hours.morning, "approved"), rejectedOn = await decidedOn(hours.afternoon, "rejected");
  assert.ok(shown.includes(`<section class="p-notice p-notice-success" role="status"><p>${R.done.decided}</p></section>`), "the decided notice");
  assert.ok(shown.includes(`<p>${esc(R.note(true, "public-note"))}</p><p>${R.rating(4)}</p><p>${esc(R.decided(EN.longDate(approvedOn), "Staff Sara"))}</p><button type="submit" name="undo" value="${hours.morning}">${R.undo}</button>`), "the approval");
  assert.ok(shown.includes(`<p>${esc(R.reason("No shift that afternoon"))}</p><p>${esc(R.decided(EN.longDate(rejectedOn), "Staff Sara"))}</p><button type="submit" name="undo" value="${hours.afternoon}">${R.undo}</button>`), "the rejection");

  // Undo the rejection: the afternoon is waiting again.
  await posted("stf", "/work/logs/decide", { undo: hours.afternoon, back }, `${back}&done=undone`);
  const undone = (await pool.query<{ id: string; outcome: string; ids: string[]; decided_by: string }>(
    "SELECT id::text AS id, outcome, session_ids::text[] AS ids, decided_by FROM work_decisions ORDER BY decided_at DESC, id LIMIT 1")).rows[0]!;
  assert.deepEqual({ ...undone, id: "" }, { id: "", outcome: "undone", ids: [hours.afternoon], decided_by: "stf" }, "the undo stored by staff");
  assert.deepEqual([(await sessionRow(hours.afternoon)).status, (await sessionRow(hours.afternoon)).decision_id], ["pending", undone.id], "the afternoon waits again");

  // Remove the afternoon with a reason; a blank reason is refused first and stores nothing.
  const form = await page("stf", `/work/logs/remove?session=${hours.afternoon}&date=${tenth}`);
  assert.ok(form.includes(`<form method="post" action="/work/logs/remove" class="p-card"><p>${esc(R.removeIntro)}</p><input type="hidden" name="sessionId" value="${hours.afternoon}"><input type="hidden" name="date" value="${tenth}">`), "the removal form");
  const held = await snapshot();
  assert.ok((await page("stf", "/work/logs/remove", 400, { sessionId: hours.afternoon, date: tenth, reason: " " })).includes(esc(R.removeRefusals.invalid_input!)), "a reason is required");
  assert.deepEqual(await snapshot(), held, "nothing removed without a reason");
  await posted("stf", "/work/logs/remove", { sessionId: hours.afternoon, date: tenth, reason: "entered twice" }, `/work/logs?done=removed&restore=${hours.afternoon}`);
  assert.deepEqual(await sessionRow(hours.afternoon), { status: "pending", decision_id: undone.id, deleted_by: "stf", delete_reason: "entered twice", deleted: true }, "removed, with the reason");
  const removed = await page("stf", `/work/logs?done=removed&restore=${hours.afternoon}&from=${lastMonth}-01&to=${lastMonth}-28`);
  assert.ok(removed.includes(`<form method="post" action="/work/logs/restore" class="p-card"><input type="hidden" name="sessionId" value="${hours.afternoon}"><button type="submit">${R.putBack}</button></form>`), "put them back");
  assert.equal(removed.includes(`id="s-${hours.afternoon}"`), false, "the removed hours leave the logs");
  assert.ok(removed.includes(`<p>${esc(R.totals(EN.duration(7200), EN.duration(0), EN.duration(0), 0))}</p>`), "and every total");

  // Put them back.
  await posted("stf", "/work/logs/restore", { sessionId: hours.afternoon }, "/work/logs?done=restored");
  assert.deepEqual((await sessionRow(hours.afternoon)).deleted, false, "back in force");
  assert.ok((await page("stf", range)).includes(`id="s-${hours.afternoon}"`), "back in the logs");
});

test("WORK_STAFF_ACCEPT_DENIED people who aren't the company's staff, bad companies and filters, cross-site, signed-out and GET posts are refused, and none of them stores anything", async (t) => {
  const { send, page } = await gateway(t);
  const held = await snapshot();
  const staffDenied = `<h1>${S.denied[0]}</h1>`, reviewDenied = `<h1>${R.denied[0]}</h1>`;
  // The other company's owner and a placed person: neither the company's placements nor the work logs.
  for (const persona of ["ownerQ", "amal"] as const) {
    assert.ok((await page(persona, "/work/assignments?org=P", 403)).includes(staffDenied), `${persona}: placements`);
    assert.ok((await page(persona, "/work/logs", 403)).includes(reviewDenied), `${persona}: logs`);
    assert.equal((await send(persona, `/work/logs/remove?session=${hours.morning}&date=${tenth}`)).status, 404, `${persona}: removal form`);
  }
  // The company's own owner reads its placements but cannot place, and the work logs are StudentHub's only.
  assert.ok((await page("owner", "/work/logs", 403)).includes(reviewDenied), "owner: logs");
  assert.ok((await page("owner", "/work/assignments/place", 403, { org: "P", personId: "badr", storeId: shop.avenues, startDate: day(30), endDate: "", payContractId: "" }))
    .includes(esc(S.refusals.forbidden!)), "owner: placing is staff's");
  // Posts by the other company's owner.
  assert.ok((await page("ownerQ", "/work/assignments/place", 403, { org: "P", personId: "badr", storeId: shop.avenues, startDate: day(30), endDate: "", payContractId: "" })).includes(staffDenied), "ownerQ: place");
  assert.ok((await page("ownerQ", "/work/assignments/end", 403, { org: "P", assignmentId: amalPlacement, endDate: day(1) })).includes(staffDenied), "ownerQ: end");
  assert.ok((await page("ownerQ", "/work/logs/decide", 403, { sessionId: hours.morning, action: "approve", back: "/work/logs" })).includes(reviewDenied), "ownerQ: decide");
  assert.equal((await page("ownerQ", "/work/logs/remove", 404, { sessionId: hours.morning, date: tenth, reason: "not mine" })).includes(esc(R.removeRefusals.session_not_found!)), true, "ownerQ: remove");
  // Bad company and filters.
  assert.ok((await page("stf", "/work/assignments?org=bad%20org", 400)).includes(`<h1>${S.badCompany[0]}</h1>`), "bad company");
  assert.ok((await page("stf", "/work/logs?from=yesterday", 400)).includes(`<h1>${R.badFilters[0]}</h1>`), "bad filters");
  // Cross-site posts, signed out, an unknown session, and GET on a post path.
  for (const [path, form] of [["/work/assignments/place", { org: "P", personId: "badr", storeId: shop.avenues, startDate: day(30) }], ["/work/logs/decide", { sessionId: hours.morning, action: "approve" }],
    ["/work/logs/remove", { sessionId: hours.morning, date: tenth, reason: "x" }]] as const) {
    const cross = await send("stf", path, form, "https://elsewhere.test.invalid");
    assert.equal(cross.status, 403, `cross-site ${path}`);
    assert.ok(cross.body.includes(`<h1>${T.common.refused[0]}</h1>`), `cross-site ${path} refused`);
  }
  for (const persona of [null, "unknown"] as const) {
    for (const path of ["/work/assignments?org=P", "/work/logs"]) assert.equal((await page(persona, path, 401)).includes(`<h1>${T.common.signIn}</h1>`), true, `${persona} ${path}`);
  }
  for (const path of ["/work/assignments/place", "/work/logs/decide", "/work/logs/restore"]) assert.ok((await page("stf", path, 405)).includes(`<h1>${T.common.notAllowed[0]}</h1>`), `GET ${path}`);
  assert.deepEqual(await snapshot(), held, "nothing stored by any refused request");
});
