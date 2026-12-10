import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { PostgresWorkPlacementStore } from "@studenthub/db/work";
import { PlacementService, kuwaitDate } from "../../work/src/index.js";
import { WORK_COPY } from "../../../apps/gateway/src/work/copy.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row C-10, a person's own placements (/work/assignment and
// /work/assignment/<id>). It is not release verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv with the work lane switched on, cookie sessions in
// login_sessions) runs over a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty before any write, migrated, used by every fixture write, the login store and the gateway, and
// dropped afterwards even if setup or a close fails. Placements are made by the work lane's own PlacementService as
// StudentHub staff. Who sees a placement is decided only by the real wiring: a person sees their own placements and no one
// else's. The pages read and never write: every table they read is hashed before and after.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const EN = WORK_COPY.en, AR = WORK_COPY.ar;
// The tables the pages read: placements, stores, people and their language, grants and sessions.
const READ_TABLES = ["work_assignments", "organization_stores", "organizations", "principals", "person_preferences", "grants", "login_sessions"] as const;
/** Never on Amal's pages: Badr's store, the contracts and their ids, and anyone's principal id. */
const NEVER = ["Salmiya", "payContractId", "pay_contract", "contract", "badr", "amal", "stf"];

type Persona = "amal" | "badr" | "nobody" | "staff" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const shop: Record<"avenues" | "marina" | "salmiya", string> = { avenues: "", marina: "", salmiya: "" };
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
const placed = {} as Record<"past" | "current" | "next" | "badr", string>;
let today = "";
const day = (offset: number) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
/**
 * The gateway sorts placements into now, coming up and before by kuwaitDate(new Date()) on its own live clock, not by the
 * fixture's `today`. Every placement edge is at least five days from `today` (now: day(-30) to day(5); coming up from
 * day(10); before until day(-31); Badr from day(-5)), so the expected markup holds for any gateway date from day(-5) to
 * day(5). This reads the gateway's Kuwait date just before and just after a page and checks both fall in that window, so
 * a run across Kuwait midnight (or a fixture and gateway a day apart) still checks the same markup.
 */
async function onGatewayDay<T>(read: () => Promise<T>): Promise<T> {
  const first = kuwaitDate(new Date());
  const out = await read();
  for (const seen of [first, kuwaitDate(new Date())])
    assert.ok(seen >= day(-5) && seen <= day(5), `the gateway's Kuwait date ${seen} is within five days of the fixture's ${today}`);
  return out;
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
async function contract(person: string, store: string): Promise<void> {
  const currency = randomUUID();
  await pool.query("INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,status,created_by_ref,updated_by_ref,created_at,updated_at) VALUES($1,'currency',$2,$2,'active',$3,$3,now(),now())",
    [currency, `kwd-${currency}`, "a".repeat(64)]);
  await pool.query(`INSERT INTO pay_contracts(id,candidate_principal_id,company_org_id,store_id,pay_model,start_date,currency_id,transfer_cost,auto_generate,status,candidate_hourly_rate,company_hourly_rate,created_at,updated_at)
    VALUES($1,$2,'P',$3,'hourly','2026-01-01',$4,0,false,'active',1,2,clock_timestamp(),clock_timestamp())`, [randomUUID(), person, store, currency]);
}

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail; the helper proves the pool
  // reaches that new, empty database before it migrates, and every connection below uses only its exact URL.
  db = await isolatedImportDatabase(BASE_URL, "c10", (drop) => { dropDb = drop; }, "work_acceptance_");
  pool = db.pool;
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM work_assignments) AS a")).rows, [{ g: 0, a: 0 }],
    "the suite's own database starts with no grant and no placement");
  today = (await pool.query<{ d: string }>("SELECT (now() AT TIME ZONE 'Asia/Kuwait')::date::text AS d")).rows[0]!.d;
  // root is StudentHub; Sultan Co (P) is a company under it with three shops.
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','Sultan Co','root')");
  for (const [key, name] of [["avenues", "Avenues"], ["marina", "Marina"], ["salmiya", "Salmiya"]] as const) {
    shop[key] = randomUUID();
    await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,'P',$2,$3,$3)", [shop[key], name, "a".repeat(64)]);
  }
  for (const id of ["amal", "badr", "nobody", "stf"]) await pool.query("INSERT INTO principals(id) VALUES($1)", [id]);
  await pool.query("INSERT INTO grants(principal_id,org_id,role,scope) VALUES ('stf','root','staff','subtree')");
  // Badr reads in Arabic; Amal has no saved language and gets English.
  await pool.query("INSERT INTO person_preferences(principal_id,language) VALUES ('badr','ar')");
  for (const [persona, id] of [["amal", "amal"], ["badr", "badr"], ["nobody", "nobody"], ["staff", "stf"]] as const) {
    sessions[persona] = token(); await logins.sessions.put({ id: sessions[persona], personId: id });
  }
  sessions.unknown = token();
  await placements();
});
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

/** Amal: Avenues before, Marina now, Avenues coming up. Badr: Salmiya now, with no end date. All placed by StudentHub staff. */
async function placements(): Promise<void> {
  for (const [person, store] of [["amal", shop.avenues], ["amal", shop.marina], ["badr", shop.salmiya]] as const) await contract(person, store);
  // Fixture only: the work lane's own service makes the placements, as StudentHub staff.
  const service = new PlacementService({ store: new PostgresWorkPlacementStore(pool), grants: new PostgresAuthzStore(pool), newId: () => randomUUID() });
  const place = async (personId: string, storeId: string, startDate: string, endDate: string | null) => {
    const out = await service.place("stf", { personId, storeId, startDate, endDate });
    assert.equal(out.kind, "placed", `placed ${personId}: ${JSON.stringify(out)}`);
    return out.kind === "placed" ? out.assignment.id : "";
  };
  placed.past = await place("amal", shop.avenues, day(-60), day(-31));
  placed.current = await place("amal", shop.marina, day(-30), day(5));
  placed.next = await place("amal", shop.avenues, day(10), day(40));
  placed.badr = await place("badr", shop.salmiya, day(-5), null);
}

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
  return (persona: Persona | null, path = "/work/assignment", method = "GET", origin = ORIGIN) => fetch(base + path, { method, redirect: "manual",
    headers: { accept: "text/html", ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin, "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site",
      "content-type": "application/x-www-form-urlencoded" }, ...(method === "GET" ? {} : { body: "x=1" }) });
}
type Call = Awaited<ReturnType<typeof gateway>>;

test("WORK_PLACEMENT_ACCEPT_NORMAL a person sees where they work now, next and before, and each placement's details, in their language, and reading changes nothing", async (t) => {
  const call = await gateway(t);
  const stored = await snapshot();
  const p = EN.placement;
  /** A page: 200, not cached, and nothing of anyone else's anywhere in the whole response. */
  const htmlOf = async (persona: Persona, path: string, never: readonly string[] = NEVER) => {
    const res = await onGatewayDay(() => call(persona, path));
    assert.equal(res.status, 200, `${persona} opens ${path}`);
    assert.equal(res.headers.get("cache-control"), "no-store", `${path}: not cached`);
    const text = await res.text();
    for (const word of never) assert.equal(text.includes(word), false, `${persona} ${path}: ${word} never shows`);
    return text;
  };
  const html = await htmlOf("amal", "/work/assignment");
  const open = p.period(EN.longDate(day(-30)), EN.longDate(day(5)));
  assert.ok(html.includes(`<section class="p-card" aria-labelledby="current-heading"><h2 id="current-heading">${p.nowHeading}</h2><p><strong>Marina</strong></p><p>${open}</p>`
    + `<p><a href="/work/assignment/${placed.current}">${p.details}</a> · <a href="/work/track">${p.clock}</a></p></section>`), "now: Marina, with details and clock links");
  assert.ok(html.includes(`<h2 id="next-heading">${p.next}</h2><ul><li><a href="/work/assignment/${placed.next}">Avenues</a>: ${p.period(EN.longDate(day(10)), EN.longDate(day(40)))}</li></ul>`), "coming up: Avenues");
  assert.ok(html.includes(`<h2 id="past-heading">${p.past}</h2><ul><li><a href="/work/assignment/${placed.past}">Avenues</a>: ${p.period(EN.longDate(day(-60)), EN.longDate(day(-31)))}</li></ul>`), "before: Avenues");
  assert.equal(html.match(/href="\/work\/assignment\/[0-9a-f-]{36}"/g)?.length, 3, "exactly Amal's three placements are linked");
  assert.ok(html.includes(`<a href="/work/assignment" aria-current="page">`), "the Placement tab is current");

  const detail = await htmlOf("amal", `/work/assignment/${placed.current}`);
  assert.ok(detail.includes(`<h1>Marina</h1>`), "the store is the title");
  assert.ok(detail.includes(`<dl class="p-fields"><div><dt>${p.store}</dt><dd>Marina</dd></div><div><dt>${p.periodLabel}</dt><dd>${open}</dd></div>\n<div><dt>${p.how}</dt><dd>${EN.placedBy.staff}</dd></div></dl>`),
    "store, period and how the person was placed");
  assert.ok(detail.includes(`<a href="/work/history">${p.hours}</a> · <a href="/work/assignment">${p.all}</a>`), "links to hours and all placements");
  assert.ok((await htmlOf("amal", `/work/assignment/${placed.past}`)).includes(`<dd>${p.period(EN.longDate(day(-60)), EN.longDate(day(-31)))}</dd>`), "the past placement's period");

  // Badr reads in Arabic: his own placement only, marked right to left.
  const arabic = await htmlOf("badr", "/work/assignment", ["Avenues", "Marina", "contract", "amal", "badr"]);
  assert.ok(arabic.includes(`<html lang="ar" dir="rtl">`), "an Arabic document");
  assert.ok(arabic.includes(`<p><strong>Salmiya</strong></p><p>${AR.placement.openPeriod(AR.longDate(day(-5)))}</p>`), "Badr's placement, in Arabic");
  assert.equal(arabic.match(/href="\/work\/assignment\/[0-9a-f-]{36}"/g)?.length, 1, "only Badr's placement");
  // Someone placed nowhere is told so.
  const none = await htmlOf("nobody", "/work/assignment", ["Avenues", "Marina", "Salmiya"]);
  assert.ok(none.includes(`<div class="p-empty"><p>${p.notNow.replaceAll("'", "&#39;")}</p></div>`), "not placed now");
  assert.equal(none.includes("next-heading") || none.includes("past-heading"), false, "no coming up or before sections");
  assert.deepEqual(await snapshot(), stored, "reading the pages wrote nothing to the seven tables they read");
});

test("WORK_PLACEMENT_ACCEPT_DENIED another person's placement, staff on a person's placement and an unknown one get the same not found; signed out and unknown sessions sign in; the pages only read", async (t) => {
  const call = await gateway(t);
  const stored = await snapshot();
  const text = async (res: Response) => [res.status, await res.text()] as const;
  const missing = await text(await call("amal", `/work/assignment/${randomUUID()}`));
  assert.equal(missing[0], 404, "an unknown placement is not found");
  assert.ok(missing[1].includes(`<h1>${EN.errors.placementNotFound![0]}</h1>`));
  for (const [persona, id] of [["amal", placed.badr], ["badr", placed.current], ["nobody", placed.current], ["staff", placed.current], ["staff", placed.badr]] as const)
    assert.deepEqual(await text(await call(persona, `/work/assignment/${id}`)), persona === "badr" ? [404, await (await call("badr", `/work/assignment/${randomUUID()}`)).text()] : missing,
      `${persona} opening ${id}: the same page as a placement that does not exist`);
  for (const path of ["/work/assignment", `/work/assignment/${placed.current}`]) {
    const signedOut = await text(await call(null, path));
    assert.equal(signedOut[0], 401, `signed out ${path}`);
    assert.ok(signedOut[1].includes(`<h1>${EN.errors.signIn![0]}</h1>`));
    assert.deepEqual(await text(await call("unknown", path)), signedOut, `an unknown session ${path}`);
    // The pages only read: a POST (same-origin or cross-site) is refused and stores nothing.
    for (const origin of [ORIGIN, "https://elsewhere.test.invalid"]) {
      const res = await text(await call("amal", path, "POST", origin));
      assert.equal(res[0], 405, `POST ${path} from ${origin}`);
      assert.ok(res[1].includes(`<h1>${EN.errors.notAllowed![0]}</h1>`));
    }
  }
  assert.deepEqual(await snapshot(), stored, "no denied call wrote anything to the seven tables the pages read");
});

test("WORK_PLACEMENT_ACCEPT_OFF with the work lane switched off the pages answer unavailable, even to the person placed", async (t) => {
  const call = await gateway(t, false);
  for (const path of ["/work/assignment", `/work/assignment/${placed.current}`]) {
    const res = await call("amal", path);
    assert.equal(res.status, 503, `${path}: unavailable`);
    const body = await res.text();
    assert.ok(body.includes(`<h1>${EN.errors.unavailable![0]}</h1><p>${EN.errors.unavailable![1]!.replaceAll("'", "&#39;")}</p>`), `${path}: switched off, not an error`);
    assert.equal(body.includes("Marina"), false, `${path}: nothing of the placement`);
  }
});
