import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { PostgresWorkPlacementStore } from "@studenthub/db/work";
import { PlacementService } from "../../work/src/index.js";
import { WORK_COPY } from "../../../apps/gateway/src/work/copy.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row C-11, Track (/work/track): a person clocks in and out with their location,
// discards a session started by mistake, and logs forgotten hours by hand. It is not release verification: the row stays
// "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv with the work lane switched on, cookie sessions in
// login_sessions) runs over a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty before any write, migrated, used by every fixture write, the login store and the gateway, and
// dropped afterwards even if setup or a close fails. Placements are made by the work lane's own PlacementService as
// StudentHub staff. Every hour is written by the page's own same-origin form posts, and every write is read back from
// work_sessions; every refused post is shown to change nothing.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const EN = WORK_COPY.en;
const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
// The tables the refused posts must leave alone: hours, placements, stores, people, grants and sessions.
const WATCHED = ["work_sessions", "work_assignments", "organization_stores", "principals", "grants", "login_sessions"] as const;
const HERE = { latitude: "29.375900", longitude: "47.977400" }, THERE = { latitude: "29.311700", longitude: "47.481800" };

type Persona = "amal" | "badr" | "nobody" | "staff" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const shop: Record<"avenues" | "marina", string> = { avenues: "", marina: "" };
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
const placed = {} as Record<"amal" | "badr", string>;
let today = "";
/** The database's Kuwait date now; read again at each step that depends on it, so a run across Kuwait midnight stays right. */
const kuwaitToday = async () => (await pool.query<{ d: string }>("SELECT (now() AT TIME ZONE 'Asia/Kuwait')::date::text AS d")).rows[0]!.d;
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
interface Row { id: string; assignment_id: string; person_principal_id: string; store_id: string; work_date: string; started_at: Date; ended_at: Date | null; duration_seconds: number | null;
  start_latitude: string | null; start_longitude: string | null; end_latitude: string | null; end_longitude: string | null; source: string; status: string; flags: string[];
  note: string | null; deleted: boolean; delete_reason: string | null; created_by: string }
const rows = async (person: string) => (await pool.query<Row>(`SELECT id, assignment_id, person_principal_id, store_id::text AS store_id, work_date::text AS work_date, started_at, ended_at,
  duration_seconds, start_latitude::text, start_longitude::text, end_latitude::text, end_longitude::text, source, status, flags, note, deleted_at IS NOT NULL AS deleted, delete_reason, created_by
  FROM work_sessions WHERE person_principal_id = $1 ORDER BY created_at, id`, [person])).rows;

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail; the helper proves the pool
  // reaches that new, empty database before it migrates, and every connection below uses only its exact URL.
  db = await isolatedImportDatabase(BASE_URL, "c11", (drop) => { dropDb = drop; }, "work_acceptance_");
  pool = db.pool;
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM work_sessions) AS s")).rows, [{ g: 0, s: 0 }],
    "the suite's own database starts with no grant and no hours");
  today = await kuwaitToday();
  // root is StudentHub; Sultan Co (P) is a company under it with two shops.
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','Sultan Co','root')");
  for (const [key, name] of [["avenues", "Avenues"], ["marina", "Marina"]] as const) {
    shop[key] = randomUUID();
    await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,'P',$2,$3,$3)", [shop[key], name, "a".repeat(64)]);
  }
  for (const id of ["amal", "badr", "nobody", "stf"]) await pool.query("INSERT INTO principals(id) VALUES($1)", [id]);
  await pool.query("INSERT INTO grants(principal_id,org_id,role,scope) VALUES ('stf','root','staff','subtree')");
  for (const [persona, id] of [["amal", "amal"], ["badr", "badr"], ["nobody", "nobody"], ["staff", "stf"]] as const) {
    sessions[persona] = token(); await logins.sessions.put({ id: sessions[persona], personId: id });
  }
  sessions.unknown = token();
  // Fixture only: Amal is placed at Marina and Badr at Avenues, from 30 days ago with no end, by the work lane's own
  // service as StudentHub staff, each with an hourly pay contract at that shop.
  const service = new PlacementService({ store: new PostgresWorkPlacementStore(pool), grants: new PostgresAuthzStore(pool), newId: () => randomUUID() });
  for (const [person, store] of [["amal", shop.marina], ["badr", shop.avenues]] as const) {
    const currency = randomUUID();
    await pool.query("INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,status,created_by_ref,updated_by_ref,created_at,updated_at) VALUES($1,'currency',$2,$2,'active',$3,$3,now(),now())",
      [currency, `kwd-${currency}`, "a".repeat(64)]);
    await pool.query(`INSERT INTO pay_contracts(id,candidate_principal_id,company_org_id,store_id,pay_model,start_date,currency_id,transfer_cost,auto_generate,status,candidate_hourly_rate,company_hourly_rate,created_at,updated_at)
      VALUES($1,$2,'P',$3,'hourly','2026-01-01',$4,0,false,'active',1,2,clock_timestamp(),clock_timestamp())`, [randomUUID(), person, store, currency]);
    const out = await service.place("stf", { personId: person, storeId: store, startDate: day(-30), endDate: null });
    assert.equal(out.kind, "placed", `placed ${person}`);
    placed[person] = out.kind === "placed" ? out.assignment.id : "";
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
  /** A track page: 200 unless said, not cached, and nothing of anyone else's anywhere in the whole response. */
  const page = async (persona: Persona, path = "/work/track", status = 200, form?: Record<string, string>) => {
    const res = await send(persona, path, form);
    assert.equal(res.status, status, `${persona} ${path}: ${res.status}`);
    assert.equal(res.cache, "no-store", `${path}: not cached`);
    for (const word of persona === "amal" ? ["Avenues", "badr"] : ["Marina", "amal"]) assert.equal(res.body.includes(word), false, `${persona} ${path}: ${word} never shows`);
    return res.body;
  };
  /** A post that succeeded: 303 back to Track with what was done. */
  const done = async (persona: Persona, action: string, form: Record<string, string>, outcome: string) => {
    const res = await send(persona, `/work/track/${action}`, form);
    assert.deepEqual([res.status, res.location, res.cache], [303, `/work/track?done=${outcome}`, "no-store"], `${persona} ${action}`);
  };
  return { send, page, done };
}
const error = (code: string) => `<section class="p-notice p-notice-error" role="alert"><p>${esc(EN.refusals[code]!)}</p></section>`;
const success = (outcome: string) => `<section class="p-notice p-notice-success" role="status"><p>${esc(EN.done[outcome]!)}</p></section>`;

test("WORK_TRACK_ACCEPT_NORMAL a person clocks in and out with their location, discards a mistaken session and logs forgotten hours, each stored exactly and waiting for approval", async (t) => {
  today = await kuwaitToday();
  const { page, done } = await gateway(t);
  const before = (await rows("amal")).length;
  const idle = await page("amal");
  assert.ok(idle.includes(`<h2 id="now-heading">${EN.track.notIn}</h2><p>${esc(EN.track.placedAt("Marina"))}</p><form method="post" action="/work/track/start" data-location>`), "not clocked in, placed at Marina, with the clock-in form");
  assert.ok(idle.includes(`<form method="post" action="/work/track/manual">`), "the forgotten-hours form");
  // Without a location nothing starts.
  assert.ok((await page("amal", "/work/track/start", 400, { latitude: "", longitude: "" })).includes(error("location_required")), "a location is required");
  assert.equal((await rows("amal")).length, before, "no session row added for Amal without a location");

  // Clock in. The gateway dates the timer from its own clock, so the Kuwait date is read just before and just after: the
  // timer's date must be one of them (the same date unless the post crossed Kuwait midnight), and later steps use the later one.
  const startedOn = await kuwaitToday();
  await done("amal", "start", HERE, "started");
  today = await kuwaitToday();
  const [running] = (await rows("amal")).slice(before);
  assert.ok(running);
  assert.ok([startedOn, today].includes(running.work_date), `the timer is dated ${running.work_date}, the Kuwait date when it started`);
  assert.deepEqual({ ...running, id: "", started_at: null }, { id: "", assignment_id: placed.amal, person_principal_id: "amal", store_id: shop.marina, work_date: startedOn === today ? today : running.work_date, started_at: null,
    ended_at: null, duration_seconds: null, start_latitude: HERE.latitude, start_longitude: HERE.longitude, end_latitude: null, end_longitude: null, source: "timer", status: "pending",
    flags: [], note: null, deleted: false, delete_reason: null, created_by: "amal" }, "one running timer at Marina, today, where Amal was");
  const clockedIn = await page("amal", "/work/track?done=started");
  assert.ok(clockedIn.includes(success("started")), "the clocked-in notice");
  assert.ok(clockedIn.includes(`<h2 id="now-heading">${esc(EN.track.clockedIn)}</h2><p>Since ${EN.clock(running.started_at.toISOString())} at Marina (`), "clocked in since the start time, at Marina");
  assert.ok(clockedIn.includes(`<input type="hidden" name="sessionId" value="${running.id}">`), "the stop and discard forms carry the running session");
  // A second clock-in and a stop of another session are refused and change nothing.
  const held = await snapshot();
  assert.ok((await page("amal", "/work/track/start", 409, HERE)).includes(error("already_working")), "already clocked in");
  assert.ok((await page("amal", "/work/track/stop", 409, { sessionId: randomUUID(), ...THERE })).includes(error("session_changed")), "another session id");
  assert.deepEqual(await snapshot(), held, "the refused posts stored nothing");

  // Clock out.
  await done("amal", "stop", { sessionId: running.id, ...THERE }, "stopped");
  const stopped = (await rows("amal")).find((r) => r.id === running.id)!;
  assert.ok(stopped.ended_at && stopped.ended_at >= running.started_at, "ended after it started");
  assert.equal(stopped.duration_seconds, Math.floor((stopped.ended_at.getTime() - running.started_at.getTime()) / 1000));
  assert.deepEqual([stopped.end_latitude, stopped.end_longitude, stopped.status, stopped.deleted], [THERE.latitude, THERE.longitude, "pending", false], "where Amal clocked out, waiting for approval");
  const after = await page("amal", "/work/track?done=stopped");
  assert.ok(after.includes(success("stopped")) && after.includes(`<h2 id="now-heading">${EN.track.notIn}</h2>`), "clocked out");

  // Clock in by mistake, then discard.
  await done("amal", "start", HERE, "started");
  const mistake = (await rows("amal")).find((r) => r.ended_at === null && !r.deleted)!;
  await done("amal", "discard", { sessionId: mistake.id }, "discarded");
  assert.deepEqual((({ deleted, delete_reason, ended_at }) => ({ deleted, delete_reason, ended_at }))((await rows("amal")).find((r) => r.id === mistake.id)!),
    { deleted: true, delete_reason: "discarded by the person", ended_at: null }, "the mistaken session is discarded, kept and marked");

  // Forgotten hours: yesterday 09:00 to 11:15 Kuwait time, with a note. The date is read again first, so "yesterday" and the
  // refused cases below are relative to the Kuwait date when they are posted.
  today = await kuwaitToday();
  const manual = { startedAt: `${day(-1)}T09:00`, endedAt: `${day(-1)}T11:15`, note: "Forgot to clock in" };
  await done("amal", "manual", manual, "added");
  const logged = (await rows("amal")).find((r) => r.source === "manual")!;
  assert.deepEqual([logged.work_date, logged.started_at.toISOString(), logged.ended_at?.toISOString(), logged.duration_seconds, logged.flags, logged.note, logged.status, logged.store_id, logged.start_latitude],
    [day(-1), `${day(-1)}T06:00:00.000Z`, `${day(-1)}T08:15:00.000Z`, 8100, ["late_entry"], "Forgot to clock in", "pending", shop.marina, null], "logged late, at Marina, waiting for approval");
  // The same hours again, hours ending in the future, an end before the start and a day before the placement are refused.
  const kept = await snapshot();
  for (const [form, status, code] of [[manual, 409, "overlaps_session"], [{ startedAt: `${day(0)}T00:00`, endedAt: `${day(1)}T23:00` }, 400, "in_future"],
    [{ startedAt: `${day(-2)}T11:00`, endedAt: `${day(-2)}T09:00` }, 400, "end_before_start"], [{ startedAt: `${day(-40)}T09:00`, endedAt: `${day(-40)}T10:00` }, 400, "outside_assignment"]] as const)
    assert.ok((await page("amal", "/work/track/manual", status, form)).includes(error(code)), code);
  assert.deepEqual(await snapshot(), kept, "the refused entries stored nothing");
  assert.deepEqual((await rows("amal")).slice(before).map((r) => [r.source, r.deleted, r.ended_at !== null]), [["timer", false, true], ["timer", true, false], ["manual", false, true]],
    "exactly the stopped timer, the discarded one and the logged hours");
  assert.deepEqual(await rows("badr"), [], "nothing for anyone else");
});

test("WORK_TRACK_ACCEPT_DENIED another person cannot stop or discard someone's session, the unplaced cannot clock in, cross-site and signed-out posts are refused, and none of them stores anything", async (t) => {
  today = await kuwaitToday();
  const { send, page, done } = await gateway(t);
  await done("amal", "start", HERE, "started");
  const open = (await rows("amal")).find((r) => r.ended_at === null && !r.deleted)!;
  const held = await snapshot();
  // Badr has no session running: Amal's id gets "not clocked in", and Amal's session stays as it was.
  assert.ok((await page("badr", "/work/track/stop", 409, { sessionId: open.id, ...THERE })).includes(error("not_working")), "Badr cannot stop Amal's session");
  assert.ok((await page("badr", "/work/track/discard", 409, { sessionId: open.id })).includes(error("not_working")), "Badr cannot discard Amal's session");
  // Someone placed nowhere, and staff, have nothing to clock in to.
  const unplaced = await page("nobody");
  assert.ok(unplaced.includes(`<div class="p-empty"><p>${esc(EN.track.notPlaced)}</p></div>`), "not placed today");
  for (const persona of ["nobody", "staff"] as const) {
    assert.ok((await page(persona, "/work/track/start", 400, HERE)).includes(error("not_assigned")), `${persona}: nothing to clock in to`);
    assert.ok((await page(persona, "/work/track/manual", 400, { startedAt: `${day(-1)}T09:00`, endedAt: `${day(-1)}T10:00` })).includes(error("outside_assignment")), `${persona}: no hours to log`);
  }
  // Cross-site, signed-out and unknown-session posts never reach the hours.
  for (const [action, form] of [["start", HERE], ["stop", { sessionId: open.id, ...THERE }], ["discard", { sessionId: open.id }], ["manual", { startedAt: `${day(-3)}T09:00`, endedAt: `${day(-3)}T10:00` }]] as const) {
    const cross = await send("amal", `/work/track/${action}`, form, "https://elsewhere.test.invalid");
    assert.equal(cross.status, 403, `cross-site ${action}`);
    assert.ok(cross.body.includes(`<h1>${EN.errors.refused![0]}</h1>`));
    for (const persona of [null, "unknown"] as const) {
      const res = await send(persona, `/work/track/${action}`, form);
      assert.equal(res.status, 401, `${persona ?? "signed out"} ${action}`);
      assert.ok(res.body.includes(`<h1>${EN.errors.signIn![0]}</h1>`));
    }
  }
  // Track is read with GET and written only through its four actions.
  for (const [path, method] of [["/work/track", "POST"], ["/work/track/start", "GET"], ["/work/track/unknown", "POST"]] as const) {
    const res = await send("amal", path, method === "POST" ? {} : undefined);
    assert.notEqual(res.status, 303, `${method} ${path} is not an action`);
  }
  assert.deepEqual(await snapshot(), held, "no denied post wrote anything to the six watched tables");
  await done("amal", "discard", { sessionId: open.id }, "discarded");
});
