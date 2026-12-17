import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { createOrganization, createPrincipal, type Role } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { DEFAULT_OPERATOR_ORG_IDS } from "@studenthub/organizations";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for U-04 (`/notifications`, the person's event feed). It is not release verification:
// the row stays "built" until the separate release check signs it off.
//
// Every request goes through the real gateway (createGatewayServer over createRuntimeLoginFromEnv), which wires the
// PostgreSQL notification store, the kind registry and the person's grants. Feed rows are written straight into
// `notifications` with fixed times, as the lanes' own writers would leave them. The suite runs in a database of its own
// (helpers/isolated-import-database): created on the DATABASE_URL server, proven new and empty, migrated, used by every
// fixture write, the login store and the gateway, and dropped afterwards. Each journey makes its own people, companies
// and rows, so each journey also passes alone.

const URL = process.env.DATABASE_URL ?? "";
const OPERATOR = DEFAULT_OPERATOR_ORG_IDS[0]!;
const ORIGIN = "https://studenthub-notifications.test.invalid";
const KEY = Buffer.alloc(32, 29).toString("base64");
const TAG = `feed${randomUUID().slice(0, 6)}`;

let db: IsolatedImportDatabase | undefined;
/** Teardown steps, each registered the moment its resource exists; run last-first, every one even if another fails. */
const cleanups: (() => Promise<unknown>)[] = [];
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore;
const sessions = new Map<string, string>();
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(URL, "feed", (drop) => { cleanups.push(drop); }, "notifications_acceptance_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  const loginStore = logins;
  cleanups.push(async () => loginStore.close?.());
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM principals) AS p, (SELECT count(*)::int FROM notifications) AS n, (SELECT count(*)::int FROM login_sessions) AS s")).rows,
    [{ p: 0, n: 0, s: 0 }], "the suite's own database starts with no person, notification or session");
  await authz.upsertOrganization(createOrganization({ id: OPERATOR, name: "StudentHub" }));
});
after(async () => {
  const errors: unknown[] = [];
  for (const step of cleanups.reverse()) { try { await step(); } catch (error) { errors.push(error); } }
  if (errors.length) throw errors[0];
});

/** A signed-in person of this journey's own, with these grants. */
async function person(label: string, grants: { orgId: string; role: Role; scope?: "self" | "subtree" }[] = []) {
  const id = `${TAG}-${label}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `${label} ${TAG}`, email: `${label}.${TAG}@example.invalid` }));
  if (grants.length) await authz.grantMany(id, grants);
  const sid = token();
  await logins.sessions.put({ id: sid, personId: id });
  sessions.set(id, sid);
  return id;
}
async function company(label: string) {
  const id = `${TAG}-${label}-${randomUUID()}`;
  const name = `${label} Co ${id.slice(-6)}`;
  await authz.upsertOrganization(createOrganization({ id, name, parentOrgId: OPERATOR }));
  return { id, name };
}
type Row = { kind: string; subject: string; parameters: Record<string, string>; at: string; read?: string };
/** One feed row, written as a lane's writer would: its own dedupe key, a fixed time. */
async function feed(recipient: string, row: Row): Promise<string> {
  const { rows: [r] } = await pool.query<{ id: string }>(
    "INSERT INTO notifications(recipient_principal_id,kind,subject_reference,parameters,dedupe_key,created_at,read_at) VALUES($1,$2,$3,$4::jsonb,$5,$6,$7) RETURNING id::text",
    [recipient, row.kind, row.subject, JSON.stringify(row.parameters), randomUUID(), row.at, row.read ?? null]);
  return r!.id;
}
const work = (decision: "approved" | "rejected", workDate: string, at: string, read?: string): Row =>
  ({ kind: `work.session_${decision}`, subject: `work_session:${randomUUID()}`, parameters: { workDate }, at, ...(read ? { read } : {}) });
const status = (orgId: string, value: string, at: string): Row =>
  ({ kind: "organization.status_changed", subject: `organization:${orgId}`, parameters: { status: value }, at });
async function staffMessage(recipient: string, sender: string, at: string): Promise<Row> {
  const { rows: [m] } = await pool.query<{ id: string }>(
    "INSERT INTO staff_messages(recipient_principal_id,sender_principal_id,kind,body,send_key) VALUES($1,$2,'profile_photo_request',NULL,$3) RETURNING id::text",
    [recipient, sender, randomUUID()]);
  return { kind: "staff.message", subject: `staff_message:${m!.id}`, parameters: {}, at };
}
/** Every stored row of these people's feeds, whole, in a fixed order. */
async function stored(people: string[]): Promise<string[]> {
  return (await pool.query<{ r: string }>("SELECT n::text AS r FROM notifications n WHERE recipient_principal_id=ANY($1::text[]) ORDER BY recipient_principal_id,created_at,id", [people])).rows.map((x) => x.r);
}
async function readAt(id: string): Promise<string | null> {
  return (await pool.query<{ r: string | null }>("SELECT read_at::text AS r FROM notifications WHERE id=$1", [id])).rows[0]!.r;
}

async function gateway(t: TestContext) {
  const runtime = createRuntimeLoginFromEnv({
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/notifications`, SAFE_WRITE_SIGNING_KEY: KEY,
  });
  assert.ok(runtime);
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  t.after(async () => { try { server.closeAllConnections(); server.close(); } finally { await runtime.close(); } });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  /** `as` is a person id (their own session), null (signed out) or any other text (an unknown session). */
  const cookie = (as: string | null): Record<string, string> => as === null ? {} : { cookie: `__Host-studenthub_session=${sessions.get(as) ?? as}` };
  return {
    page: async (path: string, as: string | null) => { const r = await fetch(base + path, { headers: { accept: "text/html", ...cookie(as) } }); return { status: r.status, html: await r.text() }; },
    json: async (path: string, as: string | null) => { const r = await fetch(base + path, { headers: { accept: "application/json", ...cookie(as) } }); return { status: r.status, body: await r.json() as { items: { id: string; text: string; href: string; createdAt: string; read: boolean }[]; unreadCount: number; page: number; error?: string } }; },
    post: async (path: string, as: string | null, headers: Record<string, string> = {}) => {
      const r = await fetch(base + path, { method: "POST", redirect: "manual", body: "", headers: { accept: "text/html", origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded", ...cookie(as), ...headers } });
      await r.arrayBuffer();
      return { status: r.status, location: r.headers.get("location") };
    },
  };
}
const escape = (value: string) => value.replaceAll("&", "&amp;");
/** The feed's list items, each as its link and whether it carries its own mark-read form. */
function items(html: string) {
  const list = /<ol>([\s\S]*?)<\/ol>/.exec(html)?.[1];
  assert.ok(list !== undefined, "the page has the feed list");
  return [...list.matchAll(/<li class="profile-card"><a href="([^"]*)">([^<]*)<\/a>(<form method="post" action="\/notifications\/([^/]+)\/read">)?/g)]
    .map((m) => ({ href: m[1]!, text: m[2]!, form: m[4] ?? null }));
}
const bell = (html: string) => /<a class="nav-item" href="\/notifications" aria-label="([^"]*)">/.exec(html)?.[1];

test("FEED_ACCEPT_LIST a person reads only their own visible events, newest first, without writes", async (t) => {
  const own = await company("own"), hidden = await company("hidden"), gone = await company("gone");
  const sender = await person("list-sender", [{ orgId: OPERATOR, role: "staff", scope: "subtree" }]);
  const reader = await person("list-reader", [{ orgId: own.id, role: "org-owner" }, { orgId: gone.id, role: "org-owner" }]);
  const other = await person("list-other", [{ orgId: own.id, role: "org-owner" }]);
  await pool.query("INSERT INTO organization_deletions(org_id,receipt_ref) VALUES($1,$2)", [gone.id, `rcpt-${randomUUID()}`]);
  const approved = await feed(reader, work("approved", "2026-12-01", "2026-12-10T08:00:00Z"));
  const ownStatus = await feed(reader, status(own.id, "under_review", "2026-12-10T09:00:00Z"));
  await feed(reader, status(hidden.id, "active", "2026-12-10T10:00:00Z"));
  await feed(reader, status(gone.id, "inactive", "2026-12-10T11:00:00Z"));
  const message = await feed(reader, await staffMessage(reader, sender, "2026-12-10T12:00:00Z"));
  const rejected = await feed(reader, work("rejected", "2026-12-02", "2026-12-10T13:00:00Z", "2026-12-10T14:00:00Z"));
  await feed(other, work("approved", "2026-12-03", "2026-12-10T15:00:00Z"));
  const http = await gateway(t);
  const before = await stored([reader, other]);

  const page = await http.page("/notifications", reader);
  assert.equal(page.status, 200);
  assert.deepEqual(items(page.html), [
    { href: "/work/history/2026-12-02", text: "Your hours for 2026-12-02 were rejected.", form: null },
    { href: "/profile/documents", text: "StudentHub asked you to add a profile photo.", form: message },
    { href: escape(`/workspace?${new URLSearchParams({ org_id: own.id, role: "org-owner" })}`), text: `${own.name} status changed to Under review.`, form: ownStatus },
    { href: "/work/history/2026-12-01", text: "Your hours for 2026-12-01 were approved.", form: approved },
  ]);
  assert.equal(bell(page.html), "Notifications (3 unread)");
  assert.match(page.html, /<form method="post" action="\/notifications\/read-all">/);

  const json = await http.json("/notifications", reader);
  assert.equal(json.status, 200);
  assert.deepEqual(json.body.items.map((item) => [item.id, item.read, item.createdAt]), [
    [rejected, true, "2026-12-10T13:00:00.000Z"], [message, false, "2026-12-10T12:00:00.000Z"],
    [ownStatus, false, "2026-12-10T09:00:00.000Z"], [approved, false, "2026-12-10T08:00:00.000Z"]]);
  assert.equal(json.body.unreadCount, 3);
  assert.equal(json.body.page, 1);
  assert.deepEqual(await stored([reader, other]), before);
});

test("FEED_ACCEPT_TYPES the types filter narrows the feed to registered kinds and refuses others", async (t) => {
  const own = await company("types");
  const reader = await person("types-reader", [{ orgId: own.id, role: "org-owner" }]);
  const approved = await feed(reader, work("approved", "2026-11-01", "2026-12-11T08:00:00Z"));
  await feed(reader, status(own.id, "active", "2026-12-11T09:00:00Z"));
  const rejected = await feed(reader, work("rejected", "2026-11-02", "2026-12-11T10:00:00Z"));
  const http = await gateway(t);
  const before = await stored([reader]);
  for (const query of ["?types=work.session_approved,work.session_rejected", "?types=work.session_approved&types=work.session_rejected", "?types=work.session_rejected,work.session_approved,work.session_rejected"]) {
    const json = await http.json(`/notifications${query}`, reader);
    assert.equal(json.status, 200);
    assert.deepEqual(json.body.items.map((item) => item.id), [rejected, approved]);
  }
  const statusOnly = await http.json("/notifications?types=organization.status_changed", reader);
  assert.deepEqual(statusOnly.body.items.map((item) => item.text), [`${own.name} status changed to Active.`]);
  for (const query of ["?types=work.session_paused", "?types=work.session_approved,unknown.kind", "?types=WORK.SESSION_APPROVED"]) {
    const refused = await http.json(`/notifications${query}`, reader);
    assert.equal(refused.status, 400);
    assert.deepEqual(refused.body, { error: "invalid_types" });
    const html = await http.page(`/notifications${query}`, reader);
    assert.equal(html.status, 400);
    assert.match(html.html, /We couldn’t complete that request\./);
  }
  assert.deepEqual(await stored([reader]), before);
});

test("FEED_ACCEPT_PAGES the feed pages by 25, newest first", async (t) => {
  const reader = await person("pages-reader");
  const ids: string[] = [];
  for (let day = 1; day <= 27; day++) ids.push(await feed(reader, work("approved", `2026-10-${String(day).padStart(2, "0")}`, `2026-12-12T${String(day % 24).padStart(2, "0")}:${day > 23 ? "30" : "00"}:00Z`)));
  const newest = (await pool.query<{ id: string }>("SELECT id::text FROM notifications WHERE recipient_principal_id=$1 ORDER BY created_at DESC,id DESC", [reader])).rows.map((r) => r.id);
  const http = await gateway(t);
  const first = await http.json("/notifications", reader), second = await http.json("/notifications?page=2", reader), third = await http.json("/notifications?page=3", reader);
  assert.deepEqual([first.status, second.status, third.status], [200, 200, 200]);
  assert.deepEqual(first.body.items.map((item) => item.id), newest.slice(0, 25));
  assert.deepEqual(second.body.items.map((item) => item.id), newest.slice(25));
  assert.deepEqual([first.body.page, second.body.page, third.body.page, third.body.items.length], [1, 2, 3, 0]);
  assert.equal(first.body.unreadCount, 27);
  for (const query of ["?page=0", "?page=-1", "?page=two"]) {
    const fallback = await http.json(`/notifications${query}`, reader);
    assert.equal(fallback.body.page, 1);
    assert.deepEqual(fallback.body.items.map((item) => item.id), newest.slice(0, 25));
  }
});

test("FEED_ACCEPT_READ marking one read or all read changes only the reader's own rows", async (t) => {
  const reader = await person("read-reader"), other = await person("read-other");
  const first = await feed(reader, work("approved", "2026-09-01", "2026-12-13T08:00:00Z"));
  const second = await feed(reader, work("rejected", "2026-09-02", "2026-12-13T09:00:00Z"));
  const third = await feed(reader, work("approved", "2026-09-03", "2026-12-13T10:00:00Z"));
  const others = await feed(other, work("approved", "2026-09-04", "2026-12-13T11:00:00Z"));
  const http = await gateway(t);
  const page = await http.page("/notifications", reader);
  const action = items(page.html).find((item) => item.form === second)?.form;
  assert.equal(action, second, "the page offers the second row's own mark-read form");

  const done = await http.post(`/notifications/${action}/read`, reader);
  assert.deepEqual(done, { status: 303, location: "/notifications" });
  const marked = await readAt(second);
  assert.ok(marked, "the second row is read");
  assert.deepEqual([await readAt(first), await readAt(third), await readAt(others)], [null, null, null]);
  const after = await http.page("/notifications", reader);
  assert.deepEqual(items(after.html).map((item) => item.form), [third, null, first]);
  assert.equal(bell(after.html), "Notifications (2 unread)");

  const again = await http.post(`/notifications/${second}/read`, reader);
  assert.deepEqual(again, { status: 303, location: "/notifications" });
  assert.equal(await readAt(second), marked, "reading it again keeps the first read time");

  const all = await http.post("/notifications/read-all", reader);
  assert.deepEqual(all, { status: 303, location: "/notifications" });
  assert.ok(await readAt(first));
  assert.ok(await readAt(third));
  assert.equal(await readAt(second), marked);
  assert.equal(await readAt(others), null, "another person's row stays unread");
  const cleared = await http.page("/notifications", reader);
  assert.deepEqual(items(cleared.html).map((item) => item.form), [null, null, null]);
  assert.equal(bell(cleared.html), "Notifications");
});

test("FEED_ACCEPT_DENIED signed-out, foreign and cross-site requests read and change nothing", async (t) => {
  const reader = await person("denied-reader"), other = await person("denied-other");
  const mine = await feed(reader, work("approved", "2026-08-01", "2026-12-14T08:00:00Z"));
  const theirs = await feed(other, work("approved", "2026-08-02", "2026-12-14T09:00:00Z"));
  const http = await gateway(t);
  const before = await stored([reader, other]);
  for (const as of [null, `unknown-${token()}`]) {
    const page = await http.page("/notifications", as);
    assert.equal(page.status, 401);
    assert.match(page.html, /Let’s get you signed in\./);
    assert.doesNotMatch(page.html, /Your hours for/);
    assert.equal((await http.post(`/notifications/${mine}/read`, as)).status, 401);
    assert.equal((await http.post("/notifications/read-all", as)).status, 401);
  }
  assert.deepEqual(await http.post(`/notifications/${theirs}/read`, reader), { status: 404, location: null });
  assert.deepEqual(await http.post(`/notifications/${randomUUID()}/read`, reader), { status: 404, location: null });
  assert.deepEqual(await http.post("/notifications/not-an-id/read", reader), { status: 404, location: null });
  for (const headers of [{ origin: "https://foreign.test.invalid" }, { "sec-fetch-site": "cross-site" }] as Record<string, string>[]) {
    assert.deepEqual(await http.post(`/notifications/${mine}/read`, reader, headers), { status: 404, location: null });
    assert.deepEqual(await http.post("/notifications/read-all", reader, headers), { status: 404, location: null });
  }
  const json = await http.json("/notifications", reader);
  assert.deepEqual(json.body.items.map((item) => item.id), [mine]);
  assert.deepEqual(await stored([reader, other]), before);
});
