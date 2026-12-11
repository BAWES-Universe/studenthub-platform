import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { PostgresWorkPlacementStore } from "@studenthub/db/work";
import { PlacementService } from "../../work/src/index.js";
import { WORK_COPY } from "../../../apps/gateway/src/work/copy.js";
import { teamCopy } from "../../../apps/gateway/src/work/team-copy.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row M-04, a store's assignment changes (/store/<store>/assignment-changes and
// its request and cancel forms): ask StudentHub for a person at the store, follow those requests and cancel a waiting
// one. It is not release verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv with the work lane switched on, cookie sessions in
// login_sessions) runs over a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty before any write, migrated, used by every fixture write, the login store and the gateway, and
// dropped afterwards even if setup or a close fails. The fixture's requests are made by the work lane's own
// services; every request under test is the page's own same-origin form post, read back from the database, and every
// refused post is shown to leave the watched tables unchanged.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const EN = WORK_COPY.en, T = teamCopy(EN), R = T.review;
const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
// The tables a refused post must leave alone: requests, placements, the work lane's event log, notifications, people,
// grants and sessions.
const WATCHED = ["work_assignment_requests", "work_assignments", "work_events", "notifications", "principals", "grants", "login_sessions"] as const;
/** Never on Marina's page: Avenues' request (Kim, its note) and the other company's shop. */
const NEVER = ["Kim N", "avenues-note", "Salmiya"];

type Persona = "owner" | "manager" | "managerA" | "ownerQ" | "amal" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const shop: Record<"avenues" | "marina" | "salmiya", string> = { avenues: "", marina: "", salmiya: "" };
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
const asks = {} as Record<"badr" | "kim", string>;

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
const requestRows = async () => (await pool.query<{ id: string; person: string; org_id: string; store_id: string; status: string; note: string | null; requested_by: string; decided_by: string | null; decision_reason: string | null }>(
  `SELECT id::text AS id, person_principal_id AS person, org_id, store_id::text AS store_id, status, note, requested_by, decided_by, decision_reason
   FROM work_assignment_requests ORDER BY requested_at, id`)).rows;

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail; the helper proves the pool
  // reaches that new, empty database before it migrates, and every connection below uses only its exact URL.
  db = await isolatedImportDatabase(BASE_URL, "m04", (drop) => { dropDb = drop; }, "work_acceptance_");
  pool = db.pool;
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM work_assignment_requests) AS r")).rows,
    [{ g: 0, r: 0 }], "the suite's own database starts with no grant and no request");
  // root is StudentHub. Sultan Co (P) has two shops, Other Co (Q) one.
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','Sultan Co','root'),('Q','Other Co','root')");
  for (const [key, org, name] of [["avenues", "P", "Avenues"], ["marina", "P", "Marina"], ["salmiya", "Q", "Salmiya"]] as const) {
    shop[key] = randomUUID();
    await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,$3,$4,$4)", [shop[key], org, name, "a".repeat(64)]);
  }
  for (const [id, name] of [["stf", "Staff Sara"], ["owner", "Owner Omar"], ["manager", "Manager Mona"], ["managerA", "Manager Ali"], ["ownerQ", "Owner Qais"],
    ["amal", "Amal Q"], ["badr", "Badr K"], ["kim", "Kim N"], ["rana", "Rana S"]] as const) {
    await pool.query("INSERT INTO principals(id,display_name) VALUES($1,$2)", [id, name]);
  }
  // Mona manages Marina and Ali manages Avenues (live store_manager_access rows); Sultan Co's owner covers both shops.
  await pool.query("INSERT INTO grants(principal_id,org_id,role,scope) VALUES ('stf','root','staff','subtree'),('owner','P','org-owner','self'),('ownerQ','Q','org-owner','self')");
  for (const [manager, store] of [["manager", shop.marina], ["managerA", shop.avenues]] as const)
    await pool.query("INSERT INTO store_manager_access(id,org_id,store_id,principal_id,granted_by) VALUES($1,'P',$2,$3,'owner')", [randomUUID(), store, manager]);
  for (const persona of ["owner", "manager", "managerA", "ownerQ", "amal"] as const) { sessions[persona] = token(); await logins.sessions.put({ id: sessions[persona], personId: persona }); }
  sessions.unknown = token();
  // Fixture only, through the work lane's own service: Sultan Co's owner asked for Badr at Marina, which StudentHub staff
  // declined with a reason; the owner also asked for Kim at Avenues, still waiting.
  const placements = new PlacementService({ store: new PostgresWorkPlacementStore(pool), grants: new PostgresAuthzStore(pool), newId: () => randomUUID() });
  const badr = await placements.request("owner", { personId: "badr", storeId: shop.marina, note: "badr-note" });
  assert.equal(badr.kind, "requested");
  asks.badr = badr.kind === "requested" ? badr.request.id : "";
  assert.equal((await placements.decideRequest("stf", asks.badr, "reject", { reason: "No vacancy this month" })).kind, "rejected");
  const kim = await placements.request("owner", { personId: "kim", storeId: shop.avenues, note: "avenues-note" });
  assert.equal(kim.kind, "requested");
  asks.kim = kim.kind === "requested" ? kim.request.id : "";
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
const base = () => `/store/${shop.marina}/assignment-changes`;
const nav = () => `<nav class="p-card" aria-label="${R.storeNav}"><a href="/store/${shop.marina}/time-approvals">${R.approvalsTab}</a> · <a href="/store/${shop.marina}/assignment-changes" aria-current="page">${R.changesTab}</a></nav>`;
const done = (text: string) => `<section class="p-notice p-notice-success" role="status"><p>${esc(text)}</p></section>`;
const refusal = (text: string) => `<section class="p-notice p-notice-error" role="alert"><p>${esc(text)}</p></section>`;
/** A request's own stored day, so a date the gateway stamped is checked against what it stored, across midnight too. */
const askedOn = async (id: string) => EN.longDate(await kuwaitDayOf("(SELECT requested_at FROM work_assignment_requests WHERE id = $1)", [id]));
const cancelForm = (id: string) => `<form method="post" action="${base()}/cancel"><input type="hidden" name="requestId" value="${id}"><button type="submit">${R.cancel}</button></form>`;
const items = (html: string) => (html.match(/<li class="p-card"><h3>/g) ?? []).length;

test("WORK_STORE_CHANGES_ACCEPT_NORMAL a store's manager follows the store's requests, asks StudentHub for a person and cancels that request, each stored as posted", async (t) => {
  const { page, posted } = await gateway(t);
  const changes = await page("manager", base());
  assert.ok(changes.includes(`<h1>${esc(R.titles.changes("Marina"))}</h1>`), "Assignment changes: Marina");
  assert.ok(changes.includes(nav()), "the store tabs, Assignment changes current");
  assert.ok(changes.includes(`<form method="post" action="${base()}/request"><label>${R.theirId}<input name="personId" required maxlength="256"></label><label>${esc(R.optionalNote)}<textarea name="note" maxlength="1000"></textarea></label><button type="submit">${R.send}</button></form>`), "the ask form");
  // Badr's request, declined by StudentHub with its answer; Avenues' request is not on Marina's page.
  assert.ok(changes.includes(`<li class="p-card"><h3>Badr K</h3><p><strong>${R.requestStatus.rejected}</strong> · ${esc(R.asked(await askedOn(asks.badr)))}</p><p>${esc(R.yourNote("badr-note"))}</p><p>${esc(R.answer("No vacancy this month"))}</p></li>`), "Badr's request, declined, with the answer and no cancel button");
  assert.equal(items(changes), 1, "only Marina's one request");

  // Ask for Rana with a note.
  await posted("manager", `${base()}/request`, { personId: "rana", note: "Weekend cover" }, `${base()}?done=requested`);
  const rana = (await requestRows()).find((r) => r.person === "rana")!;
  assert.deepEqual({ ...rana, id: "" }, { id: "", person: "rana", org_id: "P", store_id: shop.marina, status: "pending", note: "Weekend cover", requested_by: "manager", decided_by: null, decision_reason: null },
    "Rana's request stored as posted, by the manager, waiting");
  const sent = await page("manager", `${base()}?done=requested`);
  assert.ok(sent.includes(done(R.done.requested!)), "the requested notice");
  assert.ok(sent.includes(`<li class="p-card"><h3>Rana S</h3><p><strong>${R.requestStatus.pending}</strong> · ${esc(R.asked(await askedOn(rana.id)))}</p><p>${esc(R.yourNote("Weekend cover"))}</p>${cancelForm(rana.id)}</li>`), "Rana's request, waiting, with its cancel button");
  assert.equal(items(sent), 2, "Marina's two requests");

  // Asking again while it waits is refused, and the seven watched tables stay unchanged.
  const held = await snapshot();
  assert.ok((await page("manager", `${base()}/request`, 409, { personId: "rana", note: "" })).includes(refusal(R.requestRefusals.duplicate_request!)), "already waiting");
  assert.deepEqual(await snapshot(), held, "the seven watched tables are unchanged after the second request");

  // Cancel it.
  await posted("manager", `${base()}/cancel`, { requestId: rana.id }, `${base()}?done=cancelled`);
  const cancelled = (await requestRows()).find((r) => r.id === rana.id)!;
  assert.deepEqual([cancelled.status, cancelled.decided_by], ["cancelled", "manager"], "cancelled, by the manager");
  const after = await page("manager", `${base()}?done=cancelled`);
  assert.ok(after.includes(done(R.done.cancelled!)), "the cancelled notice");
  assert.ok(after.includes(`<li class="p-card"><h3>Rana S</h3><p><strong>${R.requestStatus.cancelled}</strong> · ${esc(R.asked(await askedOn(rana.id)))}</p><p>${esc(R.yourNote("Weekend cover"))}</p></li>`), "Rana's request, cancelled, no cancel button");
  assert.equal(after.includes(`name="requestId"`), false, "nothing left to cancel");

  // The company's owner sees the store's requests too.
  assert.equal(items(await page("owner", base())), 2, "Sultan Co's owner sees Marina's two requests");
});

test("WORK_STORE_CHANGES_ACCEPT_DENIED another store's manager, another company, a person and an unknown session can't use the store's assignment changes; unknown people, another store's request, an answered request, a cross-site post and the wrong action are refused and change nothing", async (t) => {
  const { send, page } = await gateway(t);
  const held = await snapshot();
  for (const persona of ["ownerQ", "amal"] as const) assert.ok((await page(persona, base(), 403)).includes(`<h1>${R.denied[0]}</h1>`), `${persona}: not theirs`);
  // Observed, not judged here: another store's manager in the same company gets this store's page with an empty list
  // (PlacementService.requestsFor answers [] for a store they don't manage), and none of its requests.
  const sibling = await page("managerA", base(), 200, undefined, [...NEVER, "Badr K", "badr-note", "No vacancy"]);
  assert.ok(sibling.includes(`<div class="p-empty"><p>${esc(R.noRequests)}</p></div>`), "Avenues' manager sees no request of Marina's");
  for (const persona of [null, "unknown"] as const) assert.ok((await page(persona, base(), 401)).includes(`<h1>${T.common.signIn}</h1>`), `${persona ?? "signed out"}: sign in`);
  assert.ok((await page("manager", `/store/${randomUUID()}/assignment-changes`, 404)).includes(`<h1>${R.storeNotFound[0]}</h1>`), "a store that doesn't exist");
  assert.ok((await page("manager", `${base()}/decide`, 404, { sessionId: randomUUID() })).includes(`<h1>${R.pageNotFound[0]}</h1>`), "this screen decides no hours");
  // Asking.
  for (const persona of ["ownerQ", "amal"] as const)
    assert.ok((await page(persona, `${base()}/request`, 403, { personId: "rana", note: "" })).includes(`<h1>${R.denied[0]}</h1>`), `${persona} can't ask for people at Marina`);
  assert.ok((await page("managerA", `${base()}/request`, 403, { personId: "rana", note: "" }, [...NEVER, "Badr K"])).includes(refusal(R.requestRefusals.forbidden!)), "Avenues' manager can't ask for people at Marina");
  assert.ok((await page("manager", `${base()}/request`, 400, { personId: "nobody-here", note: "" })).includes(refusal(R.requestRefusals.person_not_found!)), "a person who doesn't exist");
  assert.ok((await page("manager", `${base()}/request`, 400, { personId: " ", note: "" })).includes(refusal(R.requestRefusals.invalid_input!)), "no person given");
  // Cancelling.
  assert.ok((await page("manager", `${base()}/cancel`, 403, { requestId: asks.kim })).includes(refusal(R.requestRefusals.forbidden!)), "Marina's manager can't cancel Avenues' request");
  assert.ok((await page("manager", `${base()}/cancel`, 409, { requestId: asks.badr })).includes(refusal(R.requestRefusals.request_not_pending!)), "an answered request can't be cancelled");
  assert.ok((await page("manager", `${base()}/cancel`, 400, { requestId: randomUUID() })).includes(refusal(R.requestRefusals.request_not_found!)), "a request that doesn't exist");
  assert.ok((await page("ownerQ", `${base()}/cancel`, 403, { requestId: asks.kim })).includes(`<h1>${R.denied[0]}</h1>`), "another company's owner can't cancel");
  const cross = await send("manager", `${base()}/request`, { personId: "rana", note: "" }, "https://elsewhere.test.invalid");
  assert.equal(cross.status, 403, "a cross-site post");
  assert.ok(cross.body.includes(`<h1>${T.common.refused[0]}</h1>`));
  assert.deepEqual((await requestRows()).filter((r) => r.person !== "rana").map((r) => [r.person, r.status]), [["badr", "rejected"], ["kim", "pending"]], "the fixture's two requests are as they were");
  assert.deepEqual(await snapshot(), held, "no denied call changed the seven watched tables");
});

test("WORK_STORE_CHANGES_ACCEPT_OFF with the work lane switched off the store's assignment changes answer unavailable, even to its manager", async (t) => {
  const { page } = await gateway(t, false);
  const off = await page("manager", base(), 503);
  assert.ok(off.includes(`<h1>${T.common.unavailable[0]}</h1>`), "switched off");
  assert.equal(off.includes("Badr K"), false, "nothing of the requests");
});
