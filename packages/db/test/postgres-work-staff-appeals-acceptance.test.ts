import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { PostgresWorkAppealStore, PostgresWorkDecisionStore, PostgresWorkHoursViewStore, PostgresWorkPlacementStore, PostgresWorkSessionStore } from "@studenthub/db/work";
import { AppealService, DecisionService, PlacementService, SessionService, WorkScope } from "../../work/src/index.js";
import { WORK_COPY } from "../../../apps/gateway/src/work/copy.js";
import { teamCopy } from "../../../apps/gateway/src/work/team-copy.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row A-13, StudentHub staff's appeals and corrections: the staff appeal list
// (/work/appeals?as=staff), an appeal's staff view and its reply, status, correction and missing-time forms
// (/work/appeals/<id>, /work/appeals/<id>/{reply,status,missing-time}, POST /work/corrections), and the correction of one
// entry from the work logs (/work/corrections/new, POST /work/corrections, /work/corrections?done=entered).
// It is not release verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv with the work lane switched on, cookie sessions in
// login_sessions) runs over a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty before any write, migrated, used by every fixture write, the login store and the gateway, and
// dropped afterwards even if setup or a close fails. Placements, hours, decisions and the people's appeals are made by the
// work lane's own services; every staff action under test is the page's own same-origin form post, read back from the
// database, and every refused post is shown to change nothing.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const EN = WORK_COPY.en, T = teamCopy(EN), S = T.staff;
const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
// The tables a refused post must leave alone: appeals and their replies, hours, decisions, the work lane's event log,
// people, grants and sessions.
const WATCHED = ["work_appeals", "work_appeal_updates", "work_sessions", "work_decisions", "work_events", "principals", "grants", "login_sessions"] as const;
/** Never on a page for Sultan Co's staff: Other Co's shop and Badr's reason. */
const NEVER_P = ["Salmiya", "badr-reason"];

type Persona = "stf" | "stfP" | "ownerQ" | "amal" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const shop: Record<"marina" | "salmiya", string> = { marina: "", salmiya: "" };
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
const hours = {} as Record<"rejected" | "approved" | "badr", string>;
const appealOf = {} as Record<"amal" | "badr", string>;
let today = "", lastMonth = "", tenth = "";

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
/** The hours entered by staff (corrections and added time), oldest first. */
const entered = async () => (await pool.query<{ id: string; source: string; started: string; ended: string; status: string; corrects: string | null; appeal: string | null; created_by: string; reason: string; decided_by: string }>(
  `SELECT s.id::text AS id, s.source, to_char(s.started_at AT TIME ZONE 'Asia/Kuwait', 'YYYY-MM-DD"T"HH24:MI') AS started, to_char(s.ended_at AT TIME ZONE 'Asia/Kuwait', 'YYYY-MM-DD"T"HH24:MI') AS ended,
     s.status, s.corrects_session_id::text AS corrects, s.appeal_id::text AS appeal, s.created_by, d.reason, d.decided_by
   FROM work_sessions s JOIN work_decisions d ON d.id = s.decision_id WHERE s.created_by <> s.person_principal_id ORDER BY s.created_at, s.id`)).rows;

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail; the helper proves the pool
  // reaches that new, empty database before it migrates, and every connection below uses only its exact URL.
  db = await isolatedImportDatabase(BASE_URL, "a13", (drop) => { dropDb = drop; }, "work_acceptance_");
  pool = db.pool;
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM work_appeals) AS a, (SELECT count(*)::int FROM work_sessions) AS s")).rows,
    [{ g: 0, a: 0, s: 0 }], "the suite's own database starts with no grant, no appeal and no hours");
  today = (await pool.query<{ d: string }>("SELECT (now() AT TIME ZONE 'Asia/Kuwait')::date::text AS d")).rows[0]!.d;
  lastMonth = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 2, 1)).toISOString().slice(0, 7);
  tenth = `${lastMonth}-10`;
  // root is StudentHub; Sultan Co (P) has Marina, Other Co (Q) has Salmiya.
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','Sultan Co','root'),('Q','Other Co','root')");
  for (const [key, org, name] of [["marina", "P", "Marina"], ["salmiya", "Q", "Salmiya"]] as const) {
    shop[key] = randomUUID();
    await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,$3,$4,$4)", [shop[key], org, name, "a".repeat(64)]);
  }
  for (const [id, name] of [["stf", "Staff Sara"], ["stfP", "Staff Pari"], ["ownerQ", "Owner Qais"], ["amal", "Amal Q"], ["badr", "Badr K"]] as const) {
    await pool.query("INSERT INTO principals(id,display_name) VALUES($1,$2)", [id, name]);
  }
  // StudentHub staff over every company, a staff member for Sultan Co only, and Other Co's owner.
  await pool.query("INSERT INTO grants(principal_id,org_id,role,scope) VALUES ('stf','root','staff','subtree'),('stfP','P','staff','subtree'),('ownerQ','Q','org-owner','self')");
  for (const persona of ["stf", "stfP", "ownerQ", "amal"] as const) { sessions[persona] = token(); await logins.sessions.put({ id: sessions[persona], personId: persona }); }
  sessions.unknown = token();
  // Fixture only, through the work lane's own services: Amal at Marina and Badr at Salmiya from the first of last month.
  // On the 10th Amal logged 09:00 to 11:00 (rejected) and 13:00 to 14:30 (approved), Badr 09:00 to 12:00 (rejected); Amal and
  // Badr each appealed their rejected hours.
  const grants = new PostgresAuthzStore(pool), newId = () => randomUUID();
  const placements = new PlacementService({ store: new PostgresWorkPlacementStore(pool), grants, newId });
  for (const [person, org, store] of [["amal", "P", shop.marina], ["badr", "Q", shop.salmiya]] as const) {
    const currency = randomUUID();
    await pool.query("INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,status,created_by_ref,updated_by_ref,created_at,updated_at) VALUES($1,'currency',$2,$2,'active',$3,$3,now(),now())",
      [currency, `kwd-${currency}`, "a".repeat(64)]);
    await pool.query(`INSERT INTO pay_contracts(id,candidate_principal_id,company_org_id,store_id,pay_model,start_date,currency_id,transfer_cost,auto_generate,status,candidate_hourly_rate,company_hourly_rate,created_at,updated_at)
      VALUES($1,$2,$3,$4,'hourly','2020-01-01',$5,0,false,'active',1,2,clock_timestamp(),clock_timestamp())`, [randomUUID(), person, org, store, currency]);
    const out = await placements.place("stf", { personId: person, storeId: store, startDate: `${lastMonth}-01`, endDate: null });
    assert.equal(out.kind, "placed", `placed ${person}`);
  }
  const work = new SessionService({ store: new PostgresWorkSessionStore(pool), newId });
  const log = async (person: string, from: string, to: string) => {
    const out = await work.addManual(person, { startedAt: `${tenth}T${from}:00+03:00`, endedAt: `${tenth}T${to}:00+03:00` });
    assert.equal(out.kind, "added", `${person} ${from}`);
    return out.kind === "added" ? out.session.id : "";
  };
  hours.rejected = await log("amal", "09:00", "11:00");
  hours.approved = await log("amal", "13:00", "14:30");
  hours.badr = await log("badr", "09:00", "12:00");
  const decisions = new DecisionService({ store: new PostgresWorkDecisionStore(pool), grants, newId });
  assert.equal((await decisions.decideSessions("stf", [hours.approved], { decision: "approve" })).kind, "decided");
  assert.equal((await decisions.decideSessions("stf", [hours.rejected, hours.badr], { decision: "reject", reason: "No shift that morning" })).kind, "decided");
  const views = new PostgresWorkHoursViewStore(pool);
  const appeals = new AppealService({ store: new PostgresWorkAppealStore(pool), scope: new WorkScope(grants, { managedStores: async () => [] }, (o) => views.organizationAncestors(o)), newId });
  for (const [person, session, reason] of [["amal", hours.rejected, "amal-reason"], ["badr", hours.badr, "badr-reason"]] as const) {
    const out = await appeals.raise(person, session, reason);
    assert.equal(out.kind, "raised", `${person} appealed`);
    appealOf[person] = out.kind === "raised" ? out.appeal.id : "";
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
  const send = async (persona: Persona | null, path: string, form?: Record<string, string>, origin = ORIGIN) => {
    const res = await fetch(base + path, { method: form ? "POST" : "GET", redirect: "manual",
      headers: { accept: "text/html", ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin, "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site",
        ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) }, ...(form ? { body: new URLSearchParams(form).toString() } : {}) });
    return { status: res.status, location: res.headers.get("location"), cache: res.headers.get("cache-control"), body: await res.text() };
  };
  /** A page: the status expected, not cached, and (except for operator staff) nothing of Other Co anywhere in the whole response. */
  const page = async (persona: Persona | null, path: string, status = 200, form?: Record<string, string>) => {
    const res = await send(persona, path, form);
    assert.equal(res.status, status, `${persona} ${path}: ${res.status}`);
    assert.equal(res.cache, "no-store", `${path}: not cached`);
    if (persona !== "stf") for (const word of NEVER_P) assert.equal(res.body.includes(word), false, `${persona} ${path}: ${word} never shows`);
    return res.body;
  };
  /** A form post that succeeded: a 303 to exactly `location`, not cached. */
  const posted = async (persona: Persona, path: string, form: Record<string, string>, location: string) => {
    const res = await send(persona, path, form);
    assert.deepEqual([res.status, res.location, res.cache], [303, location, "no-store"], `${path} answered ${res.status} ${res.location}`);
  };
  return { send, page, posted };
}
const notice = (text: string) => `<section class="p-notice p-notice-success" role="status"><p>${esc(text)}</p></section>`;
const refused = (text: string) => `<section class="p-notice p-notice-error" role="alert"><p>${esc(text)}</p></section>`;
const time = (from: string, to: string, seconds: number) => T.common.timeRange(EN.longDate(tenth), from, to, EN.duration(seconds));

test("WORK_STAFF_APPEALS_ACCEPT_NORMAL staff list appeals by company and status, open one, reply, set its status, correct the appealed hours and add missing time, each stored as posted", async (t) => {
  const { page, posted } = await gateway(t);
  // Each appeal's own stored day.
  const raisedOn = {} as Record<"amal" | "badr", string>;
  for (const person of ["amal", "badr"] as const) raisedOn[person] = await kuwaitDayOf("(SELECT created_at FROM work_appeals WHERE id = $1)", [appealOf[person]]);
  const line = (person: "amal" | "badr", name: string, reason: string) =>
    `<li><a href="/work/appeals/${appealOf[person]}">${name}</a>${esc(S.appealLine(EN.longDate(raisedOn[person])))}<strong>${S.appealStatus.submitted}</strong>. ${reason}</li>`;
  // StudentHub staff see every company's appeals; Sultan Co's staff see Sultan Co's.
  const all = await page("stf", "/work/appeals?as=staff");
  assert.ok(all.includes(line("amal", "Amal Q", "amal-reason")) && all.includes(line("badr", "Badr K", "badr-reason")), "both appeals");
  assert.equal(all.match(/<li><a href="\/work\/appeals\//g)?.length, 2, "only the two appeals");
  const mine = await page("stfP", "/work/appeals?as=staff&org=P");
  assert.ok(mine.includes(`<ul>${line("amal", "Amal Q", "amal-reason")}</ul>`), "Sultan Co's staff: Amal's appeal only");
  assert.ok((await page("stf", "/work/appeals?as=staff&status=in_progress")).includes(`<div class="p-empty"><p>${S.noAppeals}</p></div>`), "none in progress yet");

  // Amal's appeal, as Sultan Co's staff.
  const id = appealOf.amal, at = `/work/appeals/${id}`;
  const open = await page("stfP", at);
  assert.ok(open.includes(`<h2>Amal Q: ${S.appealStatus.submitted}</h2><p>${esc(S.raisedAbout(EN.longDate(raisedOn.amal), time("09:00", "11:00", 7200), "Marina", EN.status.rejected!))}</p><p>${esc(S.theirReason("amal-reason"))}</p>`), "the appeal");
  assert.ok(open.includes(`<div class="p-empty"><p>${S.noReplies}</p></div><form method="post" action="${at}/reply">`), "no reply yet, and the reply form");
  assert.ok(open.includes(`<form method="post" action="/work/corrections"><input type="hidden" name="sessionId" value="${hours.rejected}"><input type="hidden" name="appealId" value="${id}">`), "the correction form for the appealed hours");

  // A blank reply is refused and stores nothing.
  const held = await snapshot();
  assert.ok((await page("stfP", `${at}/reply`, 400, { title: "", detail: "  " })).includes(refused(S.refusals.invalid_input!)), "a reply needs text");
  assert.deepEqual(await snapshot(), held, "nothing stored without text");
  // Reply, then set the status.
  await posted("stfP", `${at}/reply`, { title: "We checked", detail: "Your manager confirmed the morning." }, `${at}?done=posted`);
  assert.deepEqual((await pool.query("SELECT title, detail, author_principal_id AS author, read_at FROM work_appeal_updates WHERE appeal_id = $1", [id])).rows,
    [{ title: "We checked", detail: "Your manager confirmed the morning.", author: "stfP", read_at: null }], "the reply stored, unread");
  assert.ok((await page("stfP", `${at}?done=posted`)).includes(notice(S.done.posted!)), "the reply notice");
  await posted("stfP", `${at}/status`, { status: "in_progress" }, `${at}?done=updated`);
  assert.equal((await pool.query("SELECT status FROM work_appeals WHERE id = $1", [id])).rows[0].status, "in_progress", "the status stored");

  // Correct the appealed hours to 09:00 to 12:00, from the appeal.
  await posted("stfP", "/work/corrections", { sessionId: hours.rejected, appealId: id, startedAt: `${tenth}T09:00`, endedAt: `${tenth}T12:00`, reason: "manager-confirmed", note: "" }, `${at}?done=entered`);
  // Add the time Amal never logged, 15:00 to 16:00.
  await posted("stfP", `${at}/missing-time`, { startedAt: `${tenth}T15:00`, endedAt: `${tenth}T16:00`, reason: "forgot-to-log", note: "" }, `${at}?done=entered`);
  const rows = await entered();
  assert.deepEqual(rows.map((r) => ({ ...r, id: "" })), [
    { id: "", source: "correction", started: `${tenth}T09:00`, ended: `${tenth}T12:00`, status: "approved", corrects: hours.rejected, appeal: id, created_by: "stfP", reason: "manager-confirmed", decided_by: "stfP" },
    { id: "", source: "manual", started: `${tenth}T15:00`, ended: `${tenth}T16:00`, status: "approved", corrects: null, appeal: id, created_by: "stfP", reason: "forgot-to-log", decided_by: "stfP" },
  ], "the correction and the added time, each approved by staff against the appeal");
  assert.deepEqual((await pool.query("SELECT status, deleted_at FROM work_sessions WHERE id = $1", [hours.rejected])).rows, [{ status: "rejected", deleted_at: null }], "the original stays on record");
  const done = await page("stfP", `${at}?done=entered`);
  const repliedOn = await kuwaitDayOf("(SELECT created_at FROM work_appeal_updates WHERE appeal_id = $1)", [id]);
  assert.ok(done.includes(notice(S.done.entered!)), "the entered notice");
  assert.ok(done.includes(`<h2>${S.changesMade}</h2><ul><li>${S.correctedTo} ${esc(time("09:00", "12:00", 10800))}</li><li>${S.added} ${esc(time("15:00", "16:00", 3600))}</li></ul>`), "both changes listed");
  assert.ok(done.includes(`<h2>Amal Q: ${S.appealStatus.in_progress}</h2>`), "in progress");
  assert.ok(done.includes(`<li class="p-card"><h3>We checked</h3><p>Your manager confirmed the morning.</p><p>${EN.longDate(repliedOn)} · Staff Pari</p></li>`), "the reply, by Staff Pari");
  // Resolve it; the list now shows it resolved.
  await posted("stfP", `${at}/status`, { status: "resolved" }, `${at}?done=updated`);
  assert.ok((await page("stfP", "/work/appeals?as=staff&org=P&status=resolved")).includes(`<strong>${S.appealStatus.resolved}</strong>. amal-reason</li>`), "resolved");
});

test("WORK_STAFF_CORRECTIONS_ACCEPT_NORMAL staff open a correction from the work logs, are refused a blank reason with their times kept, save it, and cannot correct the replaced entry again", async (t) => {
  const { page, posted } = await gateway(t);
  const path = `/work/corrections/new?session=${hours.approved}&date=${tenth}`;
  const form = await page("stf", path);
  assert.ok(form.includes(`<h2>Amal Q</h2><p>${esc(time("13:00", "14:30", 5400))} · ${EN.status.approved}</p>`), "the entry");
  assert.ok(form.includes(`<form method="post" action="/work/corrections"><input type="hidden" name="sessionId" value="${hours.approved}"><input type="hidden" name="date" value="${tenth}">`), "the correction form");
  assert.ok(form.includes(`name="startedAt" value="${tenth}T13:00:00" required>`) && form.includes(`name="endedAt" value="${tenth}T14:30:00" required>`), "the times as they stand");

  // A blank reason is refused, the typed times come back, and nothing is stored.
  const held = await snapshot();
  const again = await page("stf", "/work/corrections", 400, { sessionId: hours.approved, date: tenth, startedAt: `${tenth}T13:30`, endedAt: `${tenth}T14:30`, reason: "", note: "" });
  assert.ok(again.includes(refused(S.refusals.invalid_input!)), "a reason is required");
  assert.ok(again.includes(`name="startedAt" value="${tenth}T13:30" required>`), "the typed start kept");
  assert.deepEqual(await snapshot(), held, "nothing stored without a reason");

  // Save it: the correction replaces the entry, approved by staff; the original stays.
  await posted("stf", "/work/corrections", { sessionId: hours.approved, date: tenth, startedAt: `${tenth}T13:30`, endedAt: `${tenth}T14:30`, reason: "late-start", note: "" }, "/work/corrections?done=entered");
  const fixed = (await entered()).filter((r) => r.corrects === hours.approved);
  assert.deepEqual(fixed.map((r) => ({ ...r, id: "" })), [{ id: "", source: "correction", started: `${tenth}T13:30`, ended: `${tenth}T14:30`, status: "approved", corrects: hours.approved, appeal: null, created_by: "stf", reason: "late-start", decided_by: "stf" }],
    "the correction, approved by staff");
  assert.deepEqual((await pool.query("SELECT status, deleted_at FROM work_sessions WHERE id = $1", [hours.approved])).rows, [{ status: "approved", deleted_at: null }], "the original stays on record");
  const saved = await page("stf", "/work/corrections?done=entered");
  assert.ok(saved.includes(notice(S.done.entered!)) && saved.includes(`<nav class="p-card"><a href="/work/logs">${S.backToLogs}</a></nav>`), "the saved notice and the way back");

  // The replaced entry can't be corrected again, and that stores nothing.
  const once = await snapshot();
  assert.ok((await page("stf", "/work/corrections", 400, { sessionId: hours.approved, date: tenth, startedAt: `${tenth}T13:00`, endedAt: `${tenth}T14:00`, reason: "again", note: "" }))
    .includes(`<h1>${S.notSaved}</h1><p>${esc(S.refusals.session_replaced!)}</p>`), "correct the newer entry instead");
  assert.deepEqual(await snapshot(), once, "the second correction stored nothing");
});

test("WORK_STAFF_APPEALS_ACCEPT_DENIED people who aren't the company's staff, other companies' appeals, bad list pages, cross-site, signed-out and GET posts are refused, and none of them stores anything", async (t) => {
  const { send, page } = await gateway(t);
  const held = await snapshot();
  const denied = `<h1>${S.denied[0]}</h1>`, appealMissing = `<h1>${EN.errors.appealNotFound![0]}</h1>`;
  // The staff list: not for a person, another company's owner, or company staff without their company.
  for (const [persona, path] of [["amal", "/work/appeals?as=staff"], ["ownerQ", "/work/appeals?as=staff&org=P"], ["stfP", "/work/appeals?as=staff"], ["stfP", "/work/appeals?as=staff&org=Q"]] as const) {
    assert.ok((await page(persona, path, 403)).includes(denied), `${persona} ${path}`);
  }
  // Another company's appeal is not found for Sultan Co's staff, to read or to answer.
  const badr = `/work/appeals/${appealOf.badr}`;
  assert.ok((await page("stfP", badr, 404)).includes(appealMissing), "Badr's appeal");
  for (const [action, form] of [["reply", { detail: "not mine" }], ["status", { status: "resolved" }], ["missing-time", { startedAt: `${tenth}T15:00`, endedAt: `${tenth}T16:00`, reason: "x" }]] as const) {
    assert.ok((await page("stfP", `${badr}/${action}`, 404, form)).includes(`<h1>${S.appealNotFound[0]}</h1>`), `stfP ${action} on Badr's appeal`);
  }
  // The appellant can't answer their own appeal as staff.
  assert.ok((await page("amal", `/work/appeals/${appealOf.amal}/reply`, 404, { detail: "I answer myself" })).includes(`<h1>${S.appealNotFound[0]}</h1>`), "Amal replying to herself");
  // Corrections: Badr's hours by Sultan Co's staff, and anyone's by Amal or Other Co's owner.
  assert.ok((await page("stfP", "/work/corrections", 404, { sessionId: hours.badr, startedAt: `${tenth}T09:00`, endedAt: `${tenth}T10:00`, reason: "x" })).includes(esc(S.refusals.session_not_found!)), "stfP on Badr's hours");
  for (const persona of ["amal", "ownerQ"] as const) {
    assert.ok((await page(persona, `/work/corrections/new?session=${hours.approved}&date=${tenth}`, 404)).includes(`<h1>${S.hoursNotFound[0]}</h1>`), `${persona}: correction form`);
    assert.equal((await send(persona, "/work/corrections", { sessionId: hours.approved, startedAt: `${tenth}T13:00`, endedAt: `${tenth}T14:00`, reason: "x" })).status, 404, `${persona}: correction post`);
  }
  // Malformed list pages.
  for (const path of ["/work/appeals?as=staff&after=broken", "/work/appeals?as=staff&org=bad%20org"]) assert.ok((await page("stf", path, 400)).includes(`<h1>${S.badListPage[0]}</h1>`), path);
  // Cross-site posts, signed out, an unknown session, and GET on a post path.
  for (const [path, form] of [[`/work/appeals/${appealOf.amal}/reply`, { detail: "x" }], ["/work/corrections", { sessionId: hours.approved, startedAt: `${tenth}T13:00`, endedAt: `${tenth}T14:00`, reason: "x" }]] as const) {
    const cross = await send("stf", path, form, "https://elsewhere.test.invalid");
    assert.equal(cross.status, 403, `cross-site ${path}`);
    assert.ok(cross.body.includes(`<h1>${T.common.refused[0]}</h1>`), `cross-site ${path} refused`);
  }
  for (const persona of [null, "unknown"] as const) {
    for (const path of ["/work/appeals?as=staff", `/work/corrections/new?session=${hours.approved}&date=${tenth}`]) assert.ok((await page(persona, path, 401)).includes(`<h1>${T.common.signIn}</h1>`), `${persona} ${path}`);
  }
  for (const path of ["/work/corrections", `/work/appeals/${appealOf.amal}/reply`]) assert.ok((await page("stf", path, 405)).includes(`<h1>${T.common.notAllowed[0]}</h1>`), `GET ${path}`);
  assert.deepEqual(await snapshot(), held, "nothing stored by any refused request");
});
