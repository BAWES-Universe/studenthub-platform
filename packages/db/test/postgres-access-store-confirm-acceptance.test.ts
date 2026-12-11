import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for G-02's confirm step from the Access page: an operator finds a store on a person's
// page, reviews giving or taking away store manager access (/admin/access/store-preview) and confirms it
// (/admin/access/store-confirm). It is not release verification: the row stays "built" until the separate release
// check signs it off. The access pages suite asserts the review page; the G-02 store suite drives the service directly;
// this suite drives the confirm through the real gateway, from forms read off the rendered pages.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv with SAFE_WRITE_SIGNING_KEY, cookie sessions in
// login_sessions) runs over a migrated PostgreSQL fixture in a database of its own (helpers/isolated-import-database):
// created on the DATABASE_URL server, proven new and empty, migrated, used by every fixture write, the login store and
// the gateway, and dropped afterwards. Each journey uses its own target person, so the journeys stand alone.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const KEY = Buffer.alloc(32, 17).toString("base64");
const TAG = `stcf${randomUUID().slice(0, 6)}`;
const REF = "f".repeat(64);

type Persona = "admin" | "staff" | "staff2" | "coadmin" | "nobody";
let db: IsolatedImportDatabase | undefined;
/** Teardown steps, each registered the moment its resource exists; run last-first, every one even if another fails. */
const cleanups: (() => Promise<unknown>)[] = [];
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore;
const who = {} as Record<Persona, string>;
const sessions = {} as Record<string, string>;
let company: string, store: string;
const companyName = `Company ${TAG}`, storeName = `Store ${TAG}`;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

async function principal(label: string, displayName: string): Promise<string> {
  const id = `${TAG}-${label}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName, email: `${label}.${TAG}@example.invalid` }));
  return id;
}
/** A person with a session of their own, for one journey. */
async function person(label: string): Promise<{ id: string; name: string }> {
  const name = `${label} ${TAG}`;
  const id = await principal(label.toLowerCase().replaceAll(" ", "-"), name);
  sessions[id] = token();
  await logins.sessions.put({ id: sessions[id]!, personId: id });
  return { id, name };
}

/** Row count and an order-independent hash of each public table in the suite's own database. */
async function snapshot(): Promise<Record<string, string>> {
  const { rows: tables } = await pool.query<{ t: string }>("SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
  const out: Record<string, string> = {};
  for (const { t } of tables) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(x::text, '|' ORDER BY x::text)) AS h FROM ${t} x`);
    out[t] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
/** Tables whose count or hash differs, over the union of both snapshots' table names. */
const changed = (a: Record<string, string>, b: Record<string, string>) => [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().filter((k) => a[k] !== b[k]);
/** The abuse gate counts each signed-in POST per person (A8). A refused or reviewed request touches only that table. */
const COUNTER = "public.person_request_counts";

async function access(target: string) {
  return (await pool.query("SELECT store_id, org_id, granted_by, revoked_by, revoked_at IS NOT NULL AS revoked FROM store_manager_access WHERE principal_id = $1 ORDER BY created_at", [target])).rows;
}
async function events(target: string) {
  return (await pool.query("SELECT org_id, role, scope, action, actor_principal_id, reason, store_id, token_id FROM access_grant_events WHERE target_principal_id = $1 ORDER BY id", [target])).rows;
}

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(URL, "storecf", (drop) => { cleanups.push(drop); }, "access_acceptance_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  const loginStore = logins;
  cleanups.push(async () => loginStore.close?.());
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM principals) AS p, (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM login_sessions) AS s")).rows,
    [{ p: 0, g: 0, s: 0 }], "the suite's own database starts with no person, grant or session");
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  company = `${TAG}-company-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: company, name: companyName, parentOrgId: ROOT }));
  store = randomUUID();
  await pool.query("INSERT INTO organization_stores (id, org_id, name, location, created_by_ref, updated_by_ref) VALUES ($1, $2, $3, 'Hall 3', $4, $4)", [store, company, storeName, REF]);
  const people: [Persona, string][] = [["admin", `Admin ${TAG}`], ["staff", `Staff ${TAG}`], ["staff2", `Second staff ${TAG}`], ["coadmin", `Company admin ${TAG}`], ["nobody", `Nobody ${TAG}`]];
  for (const [persona, name] of people) {
    who[persona] = await principal(persona, name);
    sessions[persona] = token();
    await logins.sessions.put({ id: sessions[persona]!, personId: who[persona] });
  }
  await authz.grantMany(who.admin, [{ orgId: ROOT, role: "admin", scope: "subtree" }]);
  await authz.grantMany(who.staff, [{ orgId: ROOT, role: "staff", scope: "subtree" }]);
  await authz.grantMany(who.staff2, [{ orgId: ROOT, role: "staff", scope: "subtree" }]);
  await authz.grantMany(who.coadmin, [{ orgId: company, role: "admin", scope: "subtree" }]);
});
after(async () => {
  const errors: unknown[] = [];
  for (const step of cleanups.reverse()) { try { await step(); } catch (error) { errors.push(error); } }
  if (errors.length) throw errors[0];
});

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`, SAFE_WRITE_SIGNING_KEY: KEY,
  };
  const saved = process.env.OPERATOR_READER_PAGES;
  delete process.env.OPERATOR_READER_PAGES;
  let runtime;
  try { runtime = createRuntimeLoginFromEnv(env)!; } finally { if (saved !== undefined) process.env.OPERATOR_READER_PAGES = saved; }
  const opened = runtime;
  let server: ReturnType<typeof createGatewayServer> | undefined;
  t.after(async () => { try { server?.closeAllConnections(); server?.close(); } finally { await opened.close(); } });
  server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  /** `as` is a persona, a person's id (their own session), null (signed out) or any other text (an unknown session). */
  return async (path: string, as: string | null, body?: Record<string, string>, origin = ORIGIN) => {
    const cookie = as === null ? undefined : sessions[as] ?? as;
    const res = await fetch(base + path, {
      method: body ? "POST" : "GET", redirect: "manual",
      headers: { accept: "text/html", ...(cookie ? { cookie: `__Host-studenthub_session=${cookie}` } : {}), origin,
        "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site", "content-type": "application/x-www-form-urlencoded" },
      ...(body ? { body: new URLSearchParams(body).toString() } : {}),
    });
    return { status: res.status, location: res.headers.get("location"), html: await res.text() };
  };
}
type Call = Awaited<ReturnType<typeof gateway>>;

const decode = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const personHref = (id: string) => `/admin/access/people/${encodeURIComponent(id)}`;
/** The hidden fields of each form posting to `action`, in page order. */
function forms(html: string, action: string): Record<string, string>[] {
  return [...html.matchAll(new RegExp(`<form method="post" action="${action}">([\\s\\S]*?)</form>`, "g"))]
    .map((form) => Object.fromEntries([...form[1]!.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [decode(m[1]!), decode(m[2]!)])));
}
/** The confirm form of a review page: exactly one. */
function confirmForm(html: string): Record<string, string> {
  const found = forms(html, "/admin/access/store-confirm");
  assert.equal(found.length, 1, "the review carries one confirm form");
  return found[0]!;
}
/** An operator finds the store on the person's page, fills in a reason and reviews giving manager access. */
async function reviewGrant(call: Call, as: string, target: string, reason: string) {
  const page = await call(`${personHref(target)}?store=${encodeURIComponent(storeName)}`, as);
  assert.equal(page.status, 200, "the person page with the store search");
  const give = forms(page.html, "/admin/access/store-preview").filter((form) => form.action === "grant");
  assert.equal(give.length, 1, "the search offers one store to give");
  assert.deepEqual([give[0]!.targetPrincipalId, give[0]!.storeId], [target, store], "the give form names the person and the store");
  return call("/admin/access/store-preview", as, { ...give[0]!, reason });
}
async function unknown(call: Call): Promise<string> {
  const res = await call(`/no-such-page-${TAG}`, null);
  assert.equal(res.status, 404);
  return res.html;
}

test("STORE_CONFIRM_ACCEPT_GRANT an admin finds the store on the person's page, reviews and confirms; one access row and one event, no role; the page shows it; the same confirm again is refused", async (t) => {
  const call = await gateway(t);
  const target = await person("Target grant");
  const reason = `Covers the branch ${TAG}`;
  const grantsBefore = (await pool.query("SELECT org_id, role, scope FROM grants WHERE principal_id = $1", [target.id])).rows;
  const review = await reviewGrant(call, "admin", target.id, reason);
  assert.equal(review.status, 200, "the review page");
  const fields = confirmForm(review.html);
  assert.deepEqual([fields.action, fields.targetPrincipalId, fields.storeId, fields.reason], ["grant", target.id, store, reason], "the confirm form carries the request");
  assert.deepEqual(await access(target.id), [], "the review writes no access");

  const before = await snapshot();
  const done = await call("/admin/access/store-confirm", "admin", fields);
  assert.deepEqual([done.status, done.location], [303, `${personHref(target.id)}?done=store-granted`], "confirm: back to the person's page, store access given");
  assert.deepEqual(await access(target.id), [{ store_id: store, org_id: company, granted_by: who.admin, revoked_by: null, revoked: false }], "confirm: one store access row, granted by the admin");
  assert.deepEqual(await events(target.id), [{ org_id: company, role: "store-manager", scope: "store", action: "grant", actor_principal_id: who.admin, reason, store_id: store, token_id: fields["token.tokenId"] }],
    "confirm: one event naming the admin, the reason, the store and the confirmed review");
  assert.deepEqual((await pool.query("SELECT org_id, role, scope FROM grants WHERE principal_id = $1", [target.id])).rows, grantsBefore, "confirm: no role and no scope added");
  assert.deepEqual(changed(before, await snapshot()), ["public.access_grant_events", COUNTER, "public.store_manager_access"], "confirm: only the access row, its event and the request counter change");

  const shown = await call(done.location!, "admin");
  assert.equal(shown.status, 200);
  assert.ok(shown.html.includes("Store manager access was given."), "the page says it was given");
  assert.ok(shown.html.includes(`<caption>Stores they manage</caption>`) && shown.html.includes(`<th scope="row">${storeName}</th><td>${companyName}</td>`), "the page lists the store and its company");

  const replayBefore = await snapshot();
  const replay = await call("/admin/access/store-confirm", "admin", fields);
  assert.equal(replay.status, 409, "the same confirm again is refused");
  assert.ok(replay.html.includes("This change was already confirmed."), "with its reason");
  assert.deepEqual(changed(replayBefore, await snapshot()), [COUNTER], "the replay writes nothing");
});

test("STORE_CONFIRM_ACCEPT_REVOKE operator staff take store access away from the person's page; the row stays, revoked; one more event; the page shows no store", async (t) => {
  const call = await gateway(t);
  const target = await person("Target revoke");
  const fields = confirmForm((await reviewGrant(call, "admin", target.id, `Opens the store ${TAG}`)).html);
  assert.equal((await call("/admin/access/store-confirm", "admin", fields)).status, 303, "the admin gives access first");

  const page = await call(personHref(target.id), "staff");
  const take = forms(page.html, "/admin/access/store-preview").filter((form) => form.action === "revoke");
  assert.equal(take.length, 1, "staff are offered taking it away");
  const reason = `Moved stores ${TAG}`;
  const review = await call("/admin/access/store-preview", "staff", { ...take[0]!, reason });
  assert.equal(review.status, 200);
  assert.ok(review.html.includes(`This takes away ${target.name}’s store manager access to ${storeName}.`), "the review says what is taken away");
  const revoke = confirmForm(review.html);
  const before = await snapshot();
  const done = await call("/admin/access/store-confirm", "staff", revoke);
  assert.deepEqual([done.status, done.location], [303, `${personHref(target.id)}?done=store-revoked`], "revoke: back to the person's page, store access taken away");
  assert.deepEqual(await access(target.id), [{ store_id: store, org_id: company, granted_by: who.admin, revoked_by: who.staff, revoked: true }], "revoke: the row stays, revoked by staff");
  assert.deepEqual((await events(target.id)).map((row) => [row.action, row.actor_principal_id, row.reason, row.token_id]),
    [["grant", who.admin, `Opens the store ${TAG}`, fields["token.tokenId"]], ["revoke", who.staff, reason, revoke["token.tokenId"]]], "revoke: one more event, by staff, with its own review");
  assert.deepEqual(changed(before, await snapshot()), ["public.access_grant_events", COUNTER, "public.store_manager_access"], "revoke: only the access row, its event and the request counter change");
  const shown = await call(done.location!, "staff");
  assert.ok(shown.html.includes("Store manager access was taken away."), "the page says it was taken away");
  assert.ok(shown.html.includes(`${target.name} manages no store.`), "the page lists no store");
});

test("STORE_CONFIRM_ACCEPT_STALE a review made before another confirm is refused as changed; one review confirmed twice at once applies once", async (t) => {
  const call = await gateway(t);
  const target = await person("Target stale");
  const first = confirmForm((await reviewGrant(call, "admin", target.id, `First review ${TAG}`)).html);
  const second = confirmForm((await reviewGrant(call, "staff", target.id, `Second review ${TAG}`)).html);
  assert.equal((await call("/admin/access/store-confirm", "admin", first)).status, 303, "the first review is confirmed");
  const before = await snapshot();
  const stale = await call("/admin/access/store-confirm", "staff", second);
  assert.equal(stale.status, 409, "the older review is refused");
  assert.ok(stale.html.includes("This person’s store access changed while you were reviewing. Review it again."), "as changed while reviewing");
  assert.deepEqual(changed(before, await snapshot()), [COUNTER], "the refused confirm writes nothing");

  const raced = await person("Target race");
  const once = confirmForm((await reviewGrant(call, "admin", raced.id, `Raced review ${TAG}`)).html);
  const results = await Promise.all([call("/admin/access/store-confirm", "admin", once), call("/admin/access/store-confirm", "admin", once)]);
  assert.deepEqual(results.map((result) => result.status).sort(), [303, 409], "one confirm applies, the other is refused");
  assert.equal((await access(raced.id)).length, 1, "one access row");
  assert.equal((await events(raced.id)).length, 1, "one event");
});

test("STORE_CONFIRM_ACCEPT_DENIED the admin's confirm form posted by a company admin, a person with no role, a signed-out or unknown session, other staff, from another site or with another store writes nothing", async (t) => {
  const call = await gateway(t);
  const target = await person("Target denied");
  const fields = confirmForm((await reviewGrant(call, "admin", target.id, `Denied review ${TAG}`)).html);
  const notFound = await unknown(call);
  const before = await snapshot();
  for (const as of ["coadmin", "nobody", null, `unknown-${TAG}`] as const) {
    const res = await call("/admin/access/store-confirm", as, fields);
    assert.deepEqual([res.status, res.html === notFound], [404, true], `the confirm is the unknown-path 404 for ${as ?? "a signed-out request"}`);
  }
  const other = await call("/admin/access/store-confirm", "staff2", fields);
  assert.equal(other.status, 409, "other staff can't use the admin's review");
  assert.ok(other.html.includes("This review doesn’t match the change. Start again from the person’s page."), "as a review that doesn't match");
  const crossSite = await call("/admin/access/store-confirm", "admin", fields, "https://elsewhere.test.invalid");
  assert.equal(crossSite.status, 403, "a cross-site confirm");
  const otherStore = randomUUID();
  await pool.query("INSERT INTO organization_stores (id, org_id, name, location, created_by_ref, updated_by_ref) VALUES ($1, $2, $3, 'Hall 4', $4, $4)", [otherStore, company, `Other store ${TAG}`, REF]);
  const afterInsert = await snapshot();
  const swapped = await call("/admin/access/store-confirm", "admin", { ...fields, storeId: otherStore });
  assert.equal(swapped.status, 409, "the review with another store");
  assert.ok(swapped.html.includes("This review doesn’t match the change."), "doesn't match");
  assert.deepEqual(await access(target.id), [], "no access was written");
  assert.deepEqual(await events(target.id), [], "no event was written");
  assert.deepEqual(changed(before, afterInsert), ["public.organization_stores", COUNTER], "before the store swap, only the request counter and the added store changed");
  assert.deepEqual(changed(afterInsert, await snapshot()), [COUNTER], "the swapped review writes nothing");
  assert.equal((await call("/admin/access/store-confirm", "admin", fields)).status, 303, "the admin's own confirm still applies");
});
