import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for G-02's confirm step from the Access page when something changes between the review
// and the confirm: the person's access is paused, the review is older than 15 minutes, the store is removed, or its
// company is deleted. Each confirm is posted from the form read off the rendered review page. It is not release
// verification: the row stays "built" until the separate release check signs it off. The normal journeys are in
// postgres-access-store-confirm-acceptance.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv with SAFE_WRITE_SIGNING_KEY, cookie sessions in
// login_sessions) runs over a migrated PostgreSQL fixture in a database of its own (helpers/isolated-import-database):
// created on the DATABASE_URL server, proven new and empty, migrated, used by every fixture write, the login store and
// the gateway, and dropped afterwards. Every write the suite causes lands in that database; this is not a claim about
// anything else on the server. Each journey uses its own target person (and, where a store or company is removed, its
// own store and company), so the journeys stand alone.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const KEY = Buffer.alloc(32, 17).toString("base64");
const TAG = `stch${randomUUID().slice(0, 6)}`;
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
  db = await isolatedImportDatabase(URL, "storech", (drop) => { cleanups.push(drop); }, "access_acceptance_");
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
async function reviewGrant(call: Call, as: string, target: string, reason: string, where = { id: store, name: storeName }) {
  const page = await call(`${personHref(target)}?store=${encodeURIComponent(where.name)}`, as);
  assert.equal(page.status, 200, "the person page with the store search");
  const give = forms(page.html, "/admin/access/store-preview").filter((form) => form.action === "grant");
  assert.equal(give.length, 1, "the search offers one store to give");
  assert.deepEqual([give[0]!.targetPrincipalId, give[0]!.storeId], [target, where.id], "the give form names the person and the store");
  return call("/admin/access/store-preview", as, { ...give[0]!, reason });
}
async function unknown(call: Call): Promise<string> {
  const res = await call(`/no-such-page-${TAG}`, null);
  assert.equal(res.status, 404);
  return res.html;
}

/** A company and a store of their own, for a journey that removes one of them. */
async function ownStore(label: string): Promise<{ org: string; id: string; name: string }> {
  const org = `${TAG}-${label}-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: org, name: `Company ${label} ${TAG}`, parentOrgId: ROOT }));
  const id = randomUUID(), name = `Store ${label} ${TAG}`;
  await pool.query("INSERT INTO organization_stores (id, org_id, name, location, created_by_ref, updated_by_ref) VALUES ($1, $2, $3, 'Hall 5', $4, $4)", [id, org, name, REF]);
  return { org, id, name };
}
/** Confirm the review and expect it refused with `status` and `text`, writing nothing but the request counter. */
async function refused(call: Call, fields: Record<string, string>, target: string, status: number, text: string, which: string): Promise<void> {
  const before = await snapshot();
  const res = await call("/admin/access/store-confirm", "admin", fields);
  assert.equal(res.status, status, `${which}: status`);
  assert.ok(res.html.includes(text), `${which}: the reason shown`);
  assert.deepEqual(changed(before, await snapshot()), [COUNTER], `${which}: only the request counter changes`);
  assert.deepEqual(await access(target), [], `${which}: no access row`);
  assert.deepEqual(await events(target), [], `${which}: no event`);
}

test("STORE_CHANGED_ACCEPT_PAUSED a review confirmed after the person's access was paused is refused and says so; after the resume a fresh review applies", async (t) => {
  const call = await gateway(t);
  const target = await person("Target paused");
  const fields = confirmForm((await reviewGrant(call, "admin", target.id, `Before the pause ${TAG}`)).html);
  const pauseId = randomUUID();
  await pool.query("INSERT INTO account_pauses (id, principal_id, paused_by, reason, suspended_grants, suspended_stores) VALUES ($1, $2, $3, 'Synthetic pause', '[]', '[]')", [pauseId, target.id, who.admin]);
  await refused(call, fields, target.id, 409, "This person’s access is paused. Resume it before giving store manager access.", "paused");
  await pool.query("UPDATE account_pauses SET resumed_at = clock_timestamp(), resumed_by = $2, resume_reason = 'Synthetic resume', restored_grants = '[]' WHERE id = $1", [pauseId, who.admin]);
  const again = await reviewGrant(call, "admin", target.id, `After the resume ${TAG}`);
  assert.equal(again.status, 200, "resumed: a fresh review is offered");
  assert.equal((await call("/admin/access/store-confirm", "admin", confirmForm(again.html))).status, 303, "resumed: the fresh review applies");
  assert.equal((await access(target.id)).length, 1, "resumed: one access row");
});

test("STORE_CHANGED_ACCEPT_EXPIRED a review confirmed more than 15 minutes later is refused as expired; one confirmed within 15 minutes applies", async (t) => {
  const call = await gateway(t);
  const target = await person("Target expired");
  const fields = confirmForm((await reviewGrant(call, "admin", target.id, `Old review ${TAG}`)).html);
  // The gateway runs in this process: its clock (Date) is moved on for the confirm only, then put back.
  const RealDate = Date;
  const later = (ms: number) => {
    class Shifted extends RealDate {
      constructor(...args: unknown[]) { if (args.length === 0) super(RealDate.now() + ms); else super(...(args as [string])); }
      static override now() { return RealDate.now() + ms; }
    }
    globalThis.Date = Shifted as DateConstructor;
  };
  try { later(15 * 60_000 + 5_000); await refused(call, fields, target.id, 409, "This review expired after 15 minutes. Start again from the person’s page.", "expired"); }
  finally { globalThis.Date = RealDate; }
  const fresh = confirmForm((await reviewGrant(call, "admin", target.id, `Recent review ${TAG}`)).html);
  let done;
  try { later(14 * 60_000); done = await call("/admin/access/store-confirm", "admin", fresh); } finally { globalThis.Date = RealDate; }
  assert.equal(done.status, 303, "within 15 minutes: the review applies");
  assert.equal((await access(target.id)).length, 1, "within 15 minutes: one access row");
});

test("STORE_CHANGED_ACCEPT_STORE_REMOVED a review confirmed after its store was removed is refused, with the store's reason", async (t) => {
  const call = await gateway(t);
  const target = await person("Target store removed");
  const own = await ownStore("removed");
  const fields = confirmForm((await reviewGrant(call, "admin", target.id, `Store goes ${TAG}`, own)).html);
  await pool.query("UPDATE organization_stores SET status = 'deleted', deleted_at = clock_timestamp() WHERE id = $1", [own.id]);
  await refused(call, fields, target.id, 404, "This store was removed, or its company was deleted.", "store removed");
});

test("STORE_CHANGED_ACCEPT_COMPANY_DELETED a review confirmed after the store's company was deleted is refused, with the store's reason", async (t) => {
  const call = await gateway(t);
  const target = await person("Target company deleted");
  const own = await ownStore("company-deleted");
  const fields = confirmForm((await reviewGrant(call, "admin", target.id, `Company goes ${TAG}`, own)).html);
  await pool.query("INSERT INTO organization_deletions (org_id, receipt_ref) VALUES ($1, $2)", [own.org, `synthetic-${randomUUID()}`]);
  await refused(call, fields, target.id, 404, "This store was removed, or its company was deleted.", "company deleted");
});
