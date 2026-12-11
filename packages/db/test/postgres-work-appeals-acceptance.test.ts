import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { PostgresWorkAppealStore, PostgresWorkDecisionStore, PostgresWorkHoursViewStore, PostgresWorkPlacementStore, PostgresWorkSessionStore } from "@studenthub/db/work";
import { AppealService, DecisionService, PlacementService, SessionService, WorkScope } from "../../work/src/index.js";
import { WORK_COPY } from "../../../apps/gateway/src/work/copy.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row C-13, a person's appeals (/work/appeals, /work/appeals/new and
// /work/appeals/<id>): the person appeals rejected hours, follows the appeal, and reads StudentHub's replies and changes.
// It is not release verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv with the work lane switched on, cookie sessions in
// login_sessions) runs over a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty before any write, migrated, used by every fixture write, the login store and the gateway, and
// dropped afterwards even if setup or a close fails. Placements, hours, decisions and StudentHub's side of an appeal are
// made by the work lane's own services as the person and as StudentHub staff. The person's appeal is raised by the page's
// own same-origin form post and read back from work_appeals; every refused post is shown to change nothing.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const EN = WORK_COPY.en, A = EN.appeals;
const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
// The tables a refused post must leave alone: appeals and their replies, hours, decisions, people, grants and sessions.
const WATCHED = ["work_appeals", "work_appeal_updates", "work_sessions", "work_decisions", "principals", "grants", "login_sessions"] as const;
/** Never on Amal's pages: Badr's shop and reason, and the correction's staff reason. */
const NEVER = ["Avenues", "badr-reason", "staff-only-reason"];

type Persona = "amal" | "badr" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const shop: Record<"avenues" | "marina", string> = { avenues: "", marina: "" };
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
const hours = {} as Record<"rejected" | "approved" | "badr" | "badrOther", string>;
let appeals: AppealService, lastMonth = "", tenth = "";

/** Row count and an order-independent hash of every watched table. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of WATCHED) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
const appealRows = async () => (await pool.query<{ id: string; session_id: string; person_principal_id: string; store_id: string; reason: string; status: string }>(
  "SELECT id, session_id, person_principal_id, store_id::text AS store_id, reason, status FROM work_appeals ORDER BY created_at, id")).rows;

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail; the helper proves the pool
  // reaches that new, empty database before it migrates, and every connection below uses only its exact URL.
  db = await isolatedImportDatabase(BASE_URL, "c13", (drop) => { dropDb = drop; }, "work_acceptance_");
  pool = db.pool;
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM work_appeals) AS a")).rows, [{ g: 0, a: 0 }],
    "the suite's own database starts with no grant and no appeal");
  const today = (await pool.query<{ d: string }>("SELECT (now() AT TIME ZONE 'Asia/Kuwait')::date::text AS d")).rows[0]!.d;
  lastMonth = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 2, 1)).toISOString().slice(0, 7);
  tenth = `${lastMonth}-10`;
  // root is StudentHub; Sultan Co (P) is a company under it with two shops.
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','Sultan Co','root')");
  for (const [key, name] of [["avenues", "Avenues"], ["marina", "Marina"]] as const) {
    shop[key] = randomUUID();
    await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,'P',$2,$3,$3)", [shop[key], name, "a".repeat(64)]);
  }
  for (const id of ["amal", "badr", "stf"]) await pool.query("INSERT INTO principals(id) VALUES($1)", [id]);
  await pool.query("INSERT INTO grants(principal_id,org_id,role,scope) VALUES ('stf','root','staff','subtree')");
  for (const persona of ["amal", "badr"] as const) { sessions[persona] = token(); await logins.sessions.put({ id: sessions[persona], personId: persona }); }
  sessions.unknown = token();
  // Fixture only, through the work lane's own services: Amal at Marina and Badr at Avenues from the first of last month.
  // On the 10th Amal logged 09:00 to 11:00 (approved) and 13:00 to 14:30 (rejected); Badr logged 09:00 to 12:00 and 13:00 to
  // 17:00 (both rejected) and appealed the first himself.
  const grants = new PostgresAuthzStore(pool), newId = () => randomUUID();
  const placements = new PlacementService({ store: new PostgresWorkPlacementStore(pool), grants, newId });
  for (const [person, store] of [["amal", shop.marina], ["badr", shop.avenues]] as const) {
    const currency = randomUUID();
    await pool.query("INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,status,created_by_ref,updated_by_ref,created_at,updated_at) VALUES($1,'currency',$2,$2,'active',$3,$3,now(),now())",
      [currency, `kwd-${currency}`, "a".repeat(64)]);
    await pool.query(`INSERT INTO pay_contracts(id,candidate_principal_id,company_org_id,store_id,pay_model,start_date,currency_id,transfer_cost,auto_generate,status,candidate_hourly_rate,company_hourly_rate,created_at,updated_at)
      VALUES($1,$2,'P',$3,'hourly','2020-01-01',$4,0,false,'active',1,2,clock_timestamp(),clock_timestamp())`, [randomUUID(), person, store, currency]);
    const out = await placements.place("stf", { personId: person, storeId: store, startDate: `${lastMonth}-01`, endDate: null });
    assert.equal(out.kind, "placed", `placed ${person}`);
  }
  const work = new SessionService({ store: new PostgresWorkSessionStore(pool), newId });
  const log = async (person: string, from: string, to: string) => {
    const out = await work.addManual(person, { startedAt: `${tenth}T${from}:00+03:00`, endedAt: `${tenth}T${to}:00+03:00` });
    assert.equal(out.kind, "added", `${person} ${from}`);
    return out.kind === "added" ? out.session.id : "";
  };
  hours.approved = await log("amal", "09:00", "11:00");
  hours.rejected = await log("amal", "13:00", "14:30");
  hours.badr = await log("badr", "09:00", "12:00");
  hours.badrOther = await log("badr", "13:00", "17:00");
  const decisions = new DecisionService({ store: new PostgresWorkDecisionStore(pool), grants, newId });
  assert.equal((await decisions.decideSessions("stf", [hours.approved], { decision: "approve" })).kind, "decided");
  assert.equal((await decisions.decideSessions("stf", [hours.rejected, hours.badr, hours.badrOther], { decision: "reject", reason: "No shift that afternoon" })).kind, "decided");
  const views = new PostgresWorkHoursViewStore(pool);
  appeals = new AppealService({ store: new PostgresWorkAppealStore(pool), scope: new WorkScope(grants, { managedStores: async () => [] }, (o) => views.organizationAncestors(o)), newId });
  assert.equal((await appeals.raise("badr", hours.badr, "badr-reason")).kind, "raised");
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
  const send = async (persona: Persona | null, path: string, form?: Record<string, string>, origin = ORIGIN) => {
    const res = await fetch(base + path, { method: form ? "POST" : "GET", redirect: "manual",
      headers: { accept: "text/html", ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin, "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site",
        ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) }, ...(form ? { body: new URLSearchParams(form).toString() } : {}) });
    return { status: res.status, location: res.headers.get("location"), cache: res.headers.get("cache-control"), body: await res.text() };
  };
  /** A page: the status expected, not cached, and nothing of anyone else's anywhere in the whole response. */
  const page = async (persona: Persona, path: string, status = 200, form?: Record<string, string>) => {
    const res = await send(persona, path, form);
    assert.equal(res.status, status, `${persona} ${path}: ${res.status}`);
    assert.equal(res.cache, "no-store", `${path}: not cached`);
    for (const word of persona === "amal" ? NEVER : ["Marina", "amal-reason"]) assert.equal(res.body.includes(word), false, `${persona} ${path}: ${word} never shows`);
    return res.body;
  };
  return { send, page };
}
const time = (from: string, to: string) => EN.sessionTime(EN.longDate(tenth), from, to);

test("WORK_APPEALS_ACCEPT_NORMAL a person appeals rejected hours, follows the appeal, and reads StudentHub's reply and the change to their hours, which is marked read once seen", async (t) => {
  const { send, page } = await gateway(t);
  // No appeal yet: the list says how to appeal.
  assert.ok((await page("amal", "/work/appeals")).includes(`<div class="p-empty"><p>${esc(A.empty("\u0000")).replace("\u0000", `<a href="/work/history">${A.historyLinkText}</a>`)}</p></div>`), "how to appeal");
  // The form for the rejected hours.
  const form = await page("amal", `/work/appeals/new?session=${hours.rejected}&date=${tenth}`);
  assert.ok(form.includes(`<h2>${esc(time("13:00", "14:30"))}</h2><p>Marina · ${EN.status.rejected}</p>`), "the hours being appealed");
  assert.ok(form.includes(`<form method="post" action="/work/appeals"><input type="hidden" name="sessionId" value="${hours.rejected}"><input type="hidden" name="date" value="${tenth}">`), "the appeal form");
  // A blank reason is refused, and stores nothing.
  const held = await snapshot();
  assert.ok((await page("amal", "/work/appeals", 400, { sessionId: hours.rejected, date: tenth, reason: "  " })).includes(esc(A.invalid)), "a reason is required");
  assert.deepEqual(await snapshot(), held, "nothing stored without a reason");

  // Appeal.
  const raised = await send("amal", "/work/appeals", { sessionId: hours.rejected, date: tenth, reason: "I worked that afternoon at Marina" });
  const before = (await appealRows()).filter((a) => a.person_principal_id === "amal");
  assert.equal(before.length, 1, "one appeal stored");
  const appeal = before[0]!;
  assert.deepEqual([raised.status, raised.location, raised.cache], [303, `/work/appeals/${appeal.id}?done=raised`, "no-store"], "back to the new appeal");
  assert.deepEqual({ ...appeal, id: "" }, { id: "", session_id: hours.rejected, person_principal_id: "amal", store_id: shop.marina, reason: "I worked that afternoon at Marina", status: "submitted" },
    "Amal's appeal about those hours, sent");
  const sent = await page("amal", `/work/appeals/${appeal.id}?done=raised`);
  assert.ok(sent.includes(`<section class="p-notice p-notice-success" role="status"><p>${esc(EN.appealDone.raised!)}</p></section>`), "the sent notice");
  // The pages show each record's own stored time as a Kuwait date, so each expected day comes from that record's created_at
  // (never from a date read at another moment, which a run across Kuwait midnight would split).
  const kuwaitDayOf = async (sql: string, id: string) => EN.longDate((await pool.query<{ d: string }>(sql, [id])).rows[0]!.d);
  const raisedDay = await kuwaitDayOf("SELECT (created_at AT TIME ZONE 'Asia/Kuwait')::date::text AS d FROM work_appeals WHERE id = $1", appeal.id);
  assert.ok(sent.includes(`<h2>${EN.appealStatus.submitted}</h2><p>${esc(A.raisedAbout(raisedDay, time("13:00", "14:30"), "Marina"))}</p><p>${A.yourReason} I worked that afternoon at Marina</p>`), "status, hours and reason");
  assert.ok(sent.includes(`<div class="p-empty"><p>${A.noReply}</p></div>`), "no reply yet");
  // A second appeal on the same hours is refused while the first is open.
  const open = await snapshot();
  assert.ok((await page("amal", "/work/appeals", 400, { sessionId: hours.rejected, date: tenth, reason: "Again" })).includes(esc(A.open)), "already appealed");
  assert.deepEqual(await snapshot(), open, "the second appeal stored nothing");

  // StudentHub looks at it (fixture, through the work lane's own service as staff): a reply, a correction, and a status.
  assert.equal((await appeals.postUpdate("stf", appeal.id, { title: "We checked", detail: "Your manager confirmed the afternoon." })).kind, "posted");
  assert.equal((await appeals.correct("stf", hours.rejected, { startedAt: `${tenth}T13:00:00+03:00`, endedAt: `${tenth}T15:00:00+03:00`, reason: "staff-only-reason", appealId: appeal.id })).kind, "entered");
  assert.equal((await appeals.setStatus("stf", appeal.id, "in_progress")).kind, "updated");
  const replyDay = await kuwaitDayOf("SELECT (created_at AT TIME ZONE 'Asia/Kuwait')::date::text AS d FROM work_appeal_updates WHERE appeal_id = $1", appeal.id);
  const replied = await page("amal", `/work/appeals/${appeal.id}`);
  assert.ok(replied.includes(`<h2>${EN.appealStatus.in_progress}</h2>`), "being looked at");
  assert.ok(replied.includes(`<h2>${A.changes}</h2><ul><li>${A.correctedTo} ${esc(time("13:00", "15:00"))} (${EN.duration(7200)})</li></ul>`), "the correction to Amal's hours");
  assert.ok(replied.includes(`<li class="p-card"><h3>We checked</h3><p>Your manager confirmed the afternoon.</p><p>${replyDay}${A.newMark}</p></li>`), "the reply, marked new");
  // The page is sent first and the reply marked read after it (a failed receipt never replaces the page), so wait up to 5 s for the receipt.
  const read = async () => (await pool.query<{ read: boolean }>("SELECT read_at IS NOT NULL AS read FROM work_appeal_updates u JOIN work_appeals a ON a.id = u.appeal_id WHERE a.person_principal_id = 'amal'")).rows;
  for (let waited = 0; waited < 5000 && !(await read()).every((r) => r.read); waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(await read(), [{ read: true }], "opening the appeal marked the reply read");
  assert.ok((await page("amal", `/work/appeals/${appeal.id}`)).includes(`<p>${replyDay}</p></li>`), "the reply is no longer new");
  // The list: Amal's one appeal, with its status and reason.
  const list = await page("amal", "/work/appeals");
  assert.ok(list.includes(`<ul><li><a href="/work/appeals/${appeal.id}">${A.raised(raisedDay)}</a>: <strong>${EN.appealStatus.in_progress}</strong>. I worked that afternoon at Marina</li></ul>`), "the list");
  assert.equal(list.match(/href="\/work\/appeals\/[0-9a-f-]{36}"/g)?.length, 1, "only Amal's appeal");
});

test("WORK_APPEALS_ACCEPT_DENIED approved hours and someone else's hours cannot be appealed, someone else's appeal is not found, cross-site and signed-out posts are refused, and none of them stores anything", async (t) => {
  const { send, page } = await gateway(t);
  const held = await snapshot();
  const badr = (await appealRows()).find((a) => a.person_principal_id === "badr")!;
  const hoursMissing = await send("amal", `/work/appeals/new?session=${randomUUID()}&date=${tenth}`);
  assert.equal(hoursMissing.status, 404);
  assert.ok(hoursMissing.body.includes(`<h1>${EN.errors.hoursNotFound![0]}</h1>`));
  // The form opens only for the person's own rejected hours on their own day.
  for (const query of [`session=${hours.approved}&date=${tenth}`, `session=${hours.badr}&date=${tenth}`, `session=${hours.badrOther}&date=${tenth}`, `session=${hours.rejected}&date=${lastMonth}-11`, `session=${hours.rejected}&date=bad`])
    assert.deepEqual([(await send("amal", `/work/appeals/new?${query}`)).body], [hoursMissing.body], `${query}: the same page as hours that do not exist`);
  // Posting an appeal on approved or someone else's hours is refused.
  assert.equal((await send("amal", "/work/appeals", { sessionId: hours.approved, date: tenth, reason: "Approved already" })).body, hoursMissing.body, "approved hours cannot be appealed");
  for (const id of [hours.badr, hours.badrOther])
    assert.equal((await send("amal", "/work/appeals", { sessionId: id, date: tenth, reason: "Not mine" })).body, hoursMissing.body, "Badr's hours, appealed or not, are not found for Amal");
  // Someone else's appeal reads as one that does not exist.
  const appealMissing = await send("amal", `/work/appeals/${randomUUID()}`);
  assert.equal(appealMissing.status, 404);
  assert.ok(appealMissing.body.includes(`<h1>${EN.errors.appealNotFound![0]}</h1>`));
  assert.equal((await send("amal", `/work/appeals/${badr.id}`)).body, appealMissing.body, "Badr's appeal is not found for Amal");
  assert.ok((await page("badr", "/work/appeals")).includes(`badr-reason`), "Badr still sees his own");
  // A bad list page is refused.
  const bad = await send("amal", "/work/appeals?after=garbage");
  assert.equal(bad.status, 400);
  assert.ok(bad.body.includes(`<h1>${EN.errors.listPage![0]}</h1>`));
  // Cross-site, signed-out and unknown-session posts never reach the appeals.
  const form = { sessionId: hours.rejected, date: tenth, reason: "Cross" };
  const cross = await send("amal", "/work/appeals", form, "https://elsewhere.test.invalid");
  assert.equal(cross.status, 403, "cross-site");
  assert.ok(cross.body.includes(`<h1>${EN.errors.refused![0]}</h1>`));
  for (const persona of [null, "unknown"] as const) for (const [path, body] of [["/work/appeals", form], ["/work/appeals", undefined], [`/work/appeals/${badr.id}`, undefined]] as const) {
    const res = await send(persona, path, body);
    assert.equal(res.status, 401, `${persona ?? "signed out"} ${path}`);
    assert.ok(res.body.includes(`<h1>${EN.errors.signIn![0]}</h1>`));
  }
  // An appeal page is only read: a POST to it is not allowed.
  assert.equal((await send("amal", `/work/appeals/${badr.id}`, { reason: "x" })).status, 405, "a POST to an appeal page");
  assert.deepEqual(await snapshot(), held, "no denied call wrote anything to the seven watched tables");
});
