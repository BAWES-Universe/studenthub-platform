import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { PostgresWorkPlacementStore, PostgresWorkSessionStore } from "@studenthub/db/work";
import { PlacementService, SessionService } from "../../work/src/index.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Pinned evidence for comparison cell B18 (docs/parity/access/legacy-member-capability-comparison.md): a store manager's
// hours cover only the sessions recorded at their store, also for a worker who has since moved to another store. Legacy
// started from the candidate's current store (manager CandidateWorkingHourController ListDate/ListHour), so once Amal
// moved, Marina's manager lost her Marina hours. Here every session keeps the store it was recorded at (work_sessions.
// store_id never changes), so Marina's manager keeps Amal's Marina hours and never sees her Avenues hours, and Avenues'
// manager the reverse: in the queue, on an entry's page, when deciding, and in the company hours exports, which a store
// manager reaches with no button (the store screens have none) and which hold only their own store's sessions.
//
// The fixture and gateway are the time approvals suite's (postgres-work-store-approvals-acceptance): the real gateway over
// a database of its own, placements and hours made by the work lane's own services, decisions by the page's own form.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
/** Never on a store's screens: the other company (Qasim at Salmiya). */
const NEVER = ["Salmiya", "Qasim"];

type Persona = "owner" | "manager" | "managerA" | "ownerQ" | "amal" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const shop: Record<"avenues" | "marina" | "salmiya", string> = { avenues: "", marina: "", salmiya: "" };
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
const hours = {} as Record<"marina" | "avenues" | "qasim", string>;
let lastMonth = "", tenth = "", twentieth = "";

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail; the helper proves the pool
  // reaches that new, empty database before it migrates, and every connection below uses only its exact URL.
  db = await isolatedImportDatabase(BASE_URL, "b18", (drop) => { dropDb = drop; }, "work_moved_");
  pool = db.pool;
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM work_sessions) AS s")).rows,
    [{ g: 0, s: 0 }], "the suite's own database starts with no grant and no hours");
  // The hours are on a fixed day of last month and every read names its range, so no check depends on today's date.
  const today = (await pool.query<{ d: string }>("SELECT (now() AT TIME ZONE 'Asia/Kuwait')::date::text AS d")).rows[0]!.d;
  lastMonth = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 2, 1)).toISOString().slice(0, 7);
  tenth = `${lastMonth}-10`;
  twentieth = `${lastMonth}-20`;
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
  // One active pay contract per person and shop, as a placement needs: Amal has one at each Sultan Co shop.
  const contracts = [["amal", "P", shop.marina], ["amal", "P", shop.avenues], ["qasim", "Q", shop.salmiya]] as const;
  for (const [person, org, store] of contracts) {
    const currency = randomUUID();
    await pool.query("INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,status,created_by_ref,updated_by_ref,created_at,updated_at) VALUES($1,'currency',$2,$2,'active',$3,$3,now(),now())",
      [currency, `kwd-${currency}`, "a".repeat(64)]);
    await pool.query(`INSERT INTO pay_contracts(id,candidate_principal_id,company_org_id,store_id,pay_model,start_date,currency_id,transfer_cost,auto_generate,status,candidate_hourly_rate,company_hourly_rate,created_at,updated_at)
      VALUES($1,$2,$3,$4,'hourly','2020-01-01',$5,0,false,'active',1,2,clock_timestamp(),clock_timestamp())`, [randomUUID(), person, org, store, currency]);
  }
  // Fixture only, through the work lane's own services, all by staff: Amal is placed at Marina from the first of last
  // month to the 14th, then at Avenues from the 15th (she moved); Qasim at Salmiya. On the 10th Amal logged 09:00 to
  // 11:00 at Marina, on the 20th 10:00 to 12:00 at Avenues, and Qasim 09:00 to 17:00 on the 10th; all waiting.
  const grants = new PostgresAuthzStore(pool), newId = () => randomUUID();
  const placements = new PlacementService({ store: new PostgresWorkPlacementStore(pool), grants, newId });
  for (const [person, store, startDate, endDate] of [["amal", shop.marina, `${lastMonth}-01`, `${lastMonth}-14`], ["amal", shop.avenues, `${lastMonth}-15`, null],
    ["qasim", shop.salmiya, `${lastMonth}-01`, null]] as const)
    assert.equal((await placements.place("stf", { personId: person, storeId: store, startDate, endDate })).kind, "placed", `${person} ${startDate}`);
  const work = new SessionService({ store: new PostgresWorkSessionStore(pool), newId });
  for (const [key, person, day, from, to] of [["marina", "amal", tenth, "09:00", "11:00"], ["avenues", "amal", twentieth, "10:00", "12:00"],
    ["qasim", "qasim", tenth, "09:00", "17:00"]] as const) {
    const out = await work.addManual(person, { startedAt: `${day}T${from}:00+03:00`, endedAt: `${day}T${to}:00+03:00` });
    assert.equal(out.kind, "added", key);
    hours[key] = out.kind === "added" ? out.session.id : "";
  }
  assert.deepEqual((await pool.query("SELECT store_id::text AS s FROM work_sessions WHERE id = ANY($1::uuid[]) ORDER BY work_date",
    [[hours.marina, hours.avenues]])).rows.map((r) => r.s), [shop.marina, shop.avenues], "each of Amal's sessions keeps the store it was logged at");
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
const queuePath = (store: string) => `/store/${store}/time-approvals`;
const entryPath = (store: string, id: string, date: string) => `${queuePath(store)}/${id}?date=${date}`;
const ids = (html: string) => [...html.matchAll(/<li class="p-card" id="s-([0-9a-f-]{36})">/g)].map((m) => m[1]);
const sessionRow = async (id: string) => (await pool.query<{ status: string }>("SELECT status FROM work_sessions WHERE id = $1", [id])).rows[0]!.status;

test("WORK_STORE_MOVED_WORKER_HOURS each store's manager sees, opens and decides only the hours logged at their own store, for a worker who moved between them", async (t) => {
  const { page, send, posted } = await gateway(t);
  // The queues, every status over the whole month: Marina keeps Amal's Marina hours after she left; Avenues has only hers since.
  const marina = await page("manager", `${queuePath(shop.marina)}?${RANGE()}&status=`, 200, undefined, [...NEVER, "Avenues"]);
  assert.deepEqual(ids(marina), [hours.marina], "Marina's manager: the Marina session only");
  const avenues = await page("managerA", `${queuePath(shop.avenues)}?${RANGE()}&status=`, 200, undefined, [...NEVER, "Marina"]);
  assert.deepEqual(ids(avenues), [hours.avenues], "Avenues' manager: the Avenues session only");
  assert.equal(marina.includes("/exports/") || avenues.includes("/exports/"), false, "a store screen has no export buttons");
  // Each manager's queue for the other store is not theirs.
  assert.equal((await send("manager", `${queuePath(shop.avenues)}?${RANGE()}`)).status, 403, "Marina's manager can't open Avenues' queue");
  assert.equal((await send("managerA", `${queuePath(shop.marina)}?${RANGE()}`)).status, 403, "Avenues' manager can't open Marina's queue");
  // One entry: through their own store, the other store's session is not found, the same as hours that don't exist.
  const missing = await page("manager", entryPath(shop.marina, randomUUID(), tenth), 404);
  assert.equal(await page("manager", entryPath(shop.marina, hours.avenues, twentieth), 404), missing, "Marina's manager: Amal's Avenues session is not found");
  const missingA = await page("managerA", entryPath(shop.avenues, randomUUID(), tenth), 404);
  assert.equal(await page("managerA", entryPath(shop.avenues, hours.marina, tenth), 404), missingA, "Avenues' manager: Amal's Marina session is not found");
  // Deciding: through their own store, the other store's session is refused and stays waiting.
  const decide = (store: string, sessionId: string) => ({ sessionId, action: "approve", reason: "", note: "", rating: "", back: `${queuePath(store)}?${RANGE()}` });
  assert.equal((await send("manager", `${queuePath(shop.marina)}/decide`, decide(shop.marina, hours.avenues))).status, 409, "Marina's manager can't decide Amal's Avenues hours");
  assert.equal((await send("managerA", `${queuePath(shop.avenues)}/decide`, decide(shop.avenues, hours.marina))).status, 409, "Avenues' manager can't decide Amal's Marina hours");
  assert.deepEqual([await sessionRow(hours.marina), await sessionRow(hours.avenues)], ["pending", "pending"], "both still waiting");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM work_decisions")).rows[0]!.n, 0, "no decision written");
  // Each decides their own: Marina's manager still decides the Marina hours of a worker who has moved on.
  await posted("manager", `${queuePath(shop.marina)}/decide`, decide(shop.marina, hours.marina), `${queuePath(shop.marina)}?${RANGE()}&done=decided`);
  await posted("managerA", `${queuePath(shop.avenues)}/decide`, decide(shop.avenues, hours.avenues), `${queuePath(shop.avenues)}?${RANGE()}&done=decided`);
  assert.deepEqual((await pool.query("SELECT store_id::text AS store, session_ids::text[] AS ids, decided_by FROM work_decisions ORDER BY decided_by")).rows,
    [{ store: shop.marina, ids: [hours.marina], decided_by: "manager" }, { store: shop.avenues, ids: [hours.avenues], decided_by: "managerA" }], "each decision at its own store, by its own manager");
  // The company's owner covers both shops.
  assert.deepEqual(ids(await page("owner", `${queuePath(shop.marina)}?${RANGE()}&status=`)), [hours.marina], "the owner at Marina");
  assert.deepEqual(ids(await page("owner", `${queuePath(shop.avenues)}?${RANGE()}&status=`)), [hours.avenues], "the owner at Avenues");
});

test("WORK_STORE_MOVED_WORKER_EXPORTS a store manager's hours exports hold only their own store's sessions, for a worker who moved, and the other store's export is refused; the company's owner exports both", async (t) => {
  const { send } = await gateway(t);
  const query = (store?: string) => new URLSearchParams({ orgId: "P", from: `${lastMonth}-01`, to: `${lastMonth}-28`, ...(store ? { store } : {}) }).toString();
  const latest = async () => (await pool.query<{ outcome: string; row_count: number; csv: string | null }>(
    "SELECT outcome, row_count, convert_from(csv_bytes, 'UTF8') AS csv FROM exports ORDER BY created_at DESC, id LIMIT 1")).rows[0]!;
  const own = { manager: [shop.marina, hours.marina, hours.avenues, "Avenues"], managerA: [shop.avenues, hours.avenues, hours.marina, "Marina"] } as const;
  for (const kind of ["work-log-detailed", "work-log-summary"] as const) {
    for (const [persona, [store, mine, theirs, otherStore]] of Object.entries(own) as [keyof typeof own, (typeof own)[keyof typeof own]][]) {
      // Their own store, or the whole company: a file with only their own store's line.
      for (const filter of [store, undefined]) {
        const res = await send(persona, `/exports/${kind}?${query(filter)}`, {});
        assert.equal(res.status, 200, `${persona} ${kind} ${filter ? "own store" : "whole company"}: ${res.status}`);
        const file = await latest();
        assert.deepEqual([file.outcome, file.row_count], ["created", 1], `${persona} ${kind}: one line`);
        assert.ok(file.csv!.includes("Amal Q") && !file.csv!.includes(otherStore) && !file.csv!.includes(theirs), `${persona} ${kind}: Amal at their store only`);
        if (kind === "work-log-detailed") assert.ok(file.csv!.includes(mine), `${persona} ${kind}: their own session`);
      }
      // The other store: refused and audited, no file.
      const other = persona === "manager" ? shop.avenues : shop.marina;
      const refused = await send(persona, `/exports/${kind}?${query(other)}`, {});
      assert.equal(refused.status, 404, `${persona} ${kind} the other store: ${refused.status}`);
      assert.equal(refused.body.includes("Amal Q"), false, `${persona} ${kind}: no hours in the refusal`);
      assert.deepEqual(await latest(), { outcome: "refused_authorization", row_count: 0, csv: null }, `${persona} ${kind}: the refusal is audited with no file`);
    }
    const owner = await send("owner", `/exports/${kind}?${query()}`, {});
    assert.equal(owner.status, 200, `the owner's ${kind}: ${owner.status}`);
    const file = await latest();
    assert.deepEqual([file.outcome, file.row_count], ["created", 2], `the owner's ${kind}: both of Amal's lines`);
    assert.ok(file.csv!.includes("Marina") && file.csv!.includes("Avenues"), `the owner's ${kind}: both stores`);
  }
});
