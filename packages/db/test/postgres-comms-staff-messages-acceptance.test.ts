import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore, runMigrations } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";

// Synthetic acceptance evidence for release row U-04, the person's notification feed (/notifications), fed by staff
// messages (/workspace/people/<person>/message). It is not release verification: the row stays "built" until the
// separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// synthetic PostgreSQL fixture. Staff send to one person, the person reads and marks the feed, and a second person and
// every caller who may not send are checked against the same rows. Every write is counted against the fixture's own
// people, so the rows a call adds or changes are exactly the ones expected. Plan proposed to GPT Dot on #393 (7520618362).

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `msgacc-${randomUUID().slice(0, 8)}`;
const BODY = "Please bring your contract on Sunday & ask for Huda <front desk>.";
const FEED_KEYS = ["items", "page", "unreadCount"];

type Persona = "admin" | "staff" | "finance" | "company" | "recipient" | "other" | "unknown";
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore, company: string;
let grantedRootAdmin: string | undefined;
const who = {} as Record<Exclude<Persona, "unknown">, string>;
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

async function principal(prefix: string): Promise<string> {
  const id = `${TAG}-${prefix}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `Person ${prefix}`, email: `${id}@example.invalid` }));
  return id;
}

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: URL });
  if (!(await pool.query("SELECT 1 FROM organizations WHERE id = $1", [ROOT])).rowCount) await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  for (const key of ["staff", "finance", "company", "recipient", "other"] as const) who[key] = await principal(key);
  // A database holds one root admin. Use the one there is (it must be at subtree); otherwise grant one and take it back after.
  const existing = (await pool.query<{ principal_id: string; scope: string }>("SELECT principal_id, scope FROM grants WHERE org_id = $1 AND role = 'admin'", [ROOT])).rows[0];
  if (existing && existing.scope !== "subtree") throw Error(`this database's root admin holds scope "${existing.scope}", not "subtree"; run the U-04 acceptance suite on a database whose root admin is at subtree or has none`);
  if (existing) who.admin = existing.principal_id;
  else { who.admin = grantedRootAdmin = await principal("admin"); await authz.grantMany(who.admin, [{ orgId: ROOT, role: "admin", scope: "subtree" }]); }
  await authz.grantMany(who.staff, [{ orgId: ROOT, role: "staff", scope: "subtree" }]);
  await authz.grantMany(who.finance, [{ orgId: ROOT, role: "finance", scope: "subtree" }]);
  company = `${TAG}-company-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: company, name: "Message company" }));
  await authz.grantMany(who.company, [{ orgId: company, role: "admin", scope: "subtree" }]);
  for (const key of Object.keys(who) as (keyof typeof who)[]) { sessions[key] = token(); await logins.sessions.put({ id: sessions[key], personId: who[key] }); }
  sessions.unknown = token();
});
after(async () => {
  if (grantedRootAdmin) await authz.revokeMany(grantedRootAdmin, [{ orgId: ROOT, role: "admin" }] as never);
  if (who.staff) await authz.revokeMany(who.staff, [{ orgId: ROOT, role: "staff" }] as never);
  if (who.finance) await authz.revokeMany(who.finance, [{ orgId: ROOT, role: "finance" }] as never);
  await logins?.close?.(); await pool?.end();
});

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: URL, OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`,
  };
  const runtime = createRuntimeLoginFromEnv(env)!;
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  t.after(async () => { server.closeAllConnections(); server.close(); await runtime.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  // Origin and Sec-Fetch-Site are set independently, so each refusal below is pinned to one condition: a missing Origin
  // is sent as same-origin, and a forged same Origin can still say cross-site.
  return (persona: Persona | null, path: string, { method = "GET", accept = "application/json", body, origin = ORIGIN as string | null, site }: { method?: string; accept?: string; body?: Record<string, string>; origin?: string | null; site?: "same-origin" | "cross-site" } = {}) =>
    fetch(base + path, { method, redirect: "manual",
      headers: { accept, ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), ...(origin ? { origin } : {}),
        "sec-fetch-site": site ?? (origin !== null && origin !== ORIGIN ? "cross-site" : "same-origin"), ...(body ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
      ...(body ? { body: new URLSearchParams(body).toString() } : {}) });
}
type Call = Awaited<ReturnType<typeof gateway>>;
interface Feed { items: { id: string; text: string; href: string; createdAt: string; read: boolean }[]; unreadCount: number; page: number }
const messagePath = (person: string) => `/workspace/people/${encodeURIComponent(person)}/message`;
async function send(call: Call, persona: Persona, recipient: string, kind: string, sendKey: string, body?: string) {
  return call(persona, messagePath(recipient), { method: "POST", body: { kind, send_key: sendKey, ...(body === undefined ? {} : { body }) } });
}
async function feed(call: Call, persona: Persona, query = ""): Promise<Feed> {
  const res = await call(persona, `/notifications${query}`);
  assert.equal(res.status, 200, `${persona} reads the feed`);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const body = await res.json() as Feed;
  assert.deepEqual(Object.keys(body).sort(), FEED_KEYS, `${persona}: the feed's fields and no others`);
  return body;
}
/** The fixture's own rows: staff messages and feed rows for its two people, and whether each feed row is read. */
async function owned(): Promise<{ messages: string[]; feed: string[] }> {
  const people = [who.recipient, who.other];
  const { rows: m } = await pool.query<{ r: string }>(`SELECT recipient_principal_id || '|' || sender_principal_id || '|' || kind || '|' || COALESCE(body, '-') || '|' || send_key AS r
    FROM staff_messages WHERE recipient_principal_id = ANY($1) ORDER BY 1`, [people]);
  const { rows: f } = await pool.query<{ r: string }>(`SELECT recipient_principal_id || '|' || kind || '|' || subject_reference || '|' || (read_at IS NOT NULL) AS r
    FROM notifications WHERE recipient_principal_id = ANY($1) ORDER BY 1`, [people]);
  return { messages: m.map(r => r.r), feed: f.map(r => r.r) };
}
async function totals(): Promise<string> {
  const { rows: [r] } = await pool.query<{ m: number; n: number; u: number }>("SELECT (SELECT count(*) FROM staff_messages)::int m, (SELECT count(*) FROM notifications)::int n, (SELECT count(*) FROM notifications WHERE read_at IS NULL)::int u");
  return `${r!.m}/${r!.n}/${r!.u}`;
}

test("MSG_ACCEPT_NORMAL staff send three kinds once each, the person reads them in the feed and marks them read; nobody else sees or changes them", async (t) => {
  const call = await gateway(t);
  assert.deepEqual(await owned(), { messages: [], feed: [] });
  const startTotals = await totals();

  // The form gives a fresh send key each time it is opened.
  const form = await call("staff", messagePath(who.recipient), { accept: "text/html" });
  assert.equal(form.status, 200);
  const html = await form.text();
  const KEY = /name="send_key" value="([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/;
  const key = KEY.exec(html)?.[1];
  assert.ok(key, "the form carries a lower-case UUID send key");
  const reopened = KEY.exec(await (await call("staff", messagePath(who.recipient), { accept: "text/html" })).text())?.[1];
  assert.ok(reopened, "the reopened form carries a send key too");
  assert.notEqual(reopened, key, "opening the form again gives a different send key");
  assert.match(html, /<input type="radio" name="kind" value="message">/);

  const [photoKey, civilKey] = [randomUUID(), randomUUID()];
  for (const [kind, sendKey, body] of [["profile_photo_request", photoKey, undefined], ["civil_id_request", civilKey, undefined], ["message", key, BODY]] as const) {
    const res = await send(call, kind === "message" ? "admin" : "staff", who.recipient, kind, sendKey, body);
    assert.equal(res.status, 201, `${kind} sent`);
    assert.equal((await res.json() as { status: string }).status, "sent");
  }
  const sent = await owned();
  assert.equal(sent.messages.length, 3);
  assert.deepEqual(sent.feed.map(r => r.split("|").slice(1, 2).concat(r.split("|")[3]!)), [["staff.message", "false"], ["staff.message", "false"], ["staff.message", "false"]]);

  // The same send key again: already sent, nothing new. The same key for another kind: refused, nothing new.
  const again = await send(call, "admin", who.recipient, "message", key, BODY);
  assert.equal(again.status, 200);
  assert.equal((await again.json() as { status: string }).status, "already_sent");
  assert.equal((await send(call, "staff", who.recipient, "civil_id_request", photoKey)).status, 409);
  assert.equal((await send(call, "staff", who.other, "profile_photo_request", photoKey)).status, 409, "a key cannot be reused for another person");
  // Invalid messages store nothing: empty, one character over the limit, a body on a request.
  assert.equal((await send(call, "staff", who.recipient, "message", randomUUID(), "")).status, 400);
  assert.equal((await send(call, "staff", who.recipient, "message", randomUUID(), "x".repeat(1001))).status, 400);
  assert.equal((await send(call, "staff", who.recipient, "civil_id_request", randomUUID(), "extra")).status, 400);
  assert.deepEqual(await owned(), sent, "repeats, conflicts and invalid sends wrote nothing");
  // Exactly the limit is accepted.
  const longKey = randomUUID();
  assert.equal((await send(call, "staff", who.other, "message", longKey, "y".repeat(1000))).status, 201, "1000 characters is allowed");

  // The person's feed: exactly the three lines, newest first, unread, with their links; the bell counts them.
  const mine = await feed(call, "recipient");
  assert.deepEqual(mine.items.map(i => [i.text, i.href, i.read]), [
    [`Message from StudentHub: ${BODY}`, "/notifications", false],
    ["StudentHub asked you to add your civil ID.", "/profile/civil-id", false],
    ["StudentHub asked you to add a profile photo.", "/profile/documents", false],
  ]);
  assert.equal(mine.unreadCount, 3);
  assert.deepEqual((await feed(call, "recipient", "?types=staff.message")).items.map(i => i.id), mine.items.map(i => i.id));
  assert.deepEqual((await feed(call, "recipient", "?types=work.assigned")).items, []);
  assert.equal((await call("recipient", "/notifications?types=nope")).status, 400);
  const page = await (await call("recipient", "/notifications", { accept: "text/html" })).text();
  assert.ok(page.includes(`aria-label="Notifications (3 unread)">Notifications <span class="badge">3</span></a>`), "the bell shows 3");
  assert.ok(page.includes(`<a href="/notifications">Message from StudentHub: Please bring your contract on Sunday &amp; ask for Huda &lt;front desk&gt;.</a>`), "the message is escaped");
  for (const item of mine.items) assert.ok(page.includes(`<form method="post" action="/notifications/${item.id}/read">`), `the row "${item.text}" has its own mark-read form`);

  // The other person sees only their own message, never the recipient's.
  const theirs = await feed(call, "other");
  assert.deepEqual(theirs.items.map(i => i.text), [`Message from StudentHub: ${"y".repeat(1000)}`]);
  assert.equal(theirs.unreadCount, 1);

  // Marking one read: only the owner can, same-origin only.
  const [first, second] = mine.items;
  const before = await owned();
  for (const [persona, path, origin, site] of [["other", `/notifications/${first!.id}/read`, ORIGIN, undefined], ["recipient", `/notifications/${first!.id}/read`, "https://elsewhere.test.invalid", undefined],
    ["recipient", `/notifications/${first!.id}/read`, null, "same-origin"], ["recipient", `/notifications/${first!.id}/read`, ORIGIN, "cross-site"],
    ["recipient", "/notifications/not-a-uuid/read", ORIGIN, undefined]] as const) {
    const res = await call(persona, path, { method: "POST", origin, site });
    assert.equal(res.status, 404, `${persona} ${path} from ${origin} (${site ?? "default"})`);
    await res.arrayBuffer();
  }
  const signedOut = await call(null, `/notifications/${first!.id}/read`, { method: "POST" });
  assert.equal(signedOut.status, 401, "signed out, like the feed itself"); await signedOut.arrayBuffer();
  assert.deepEqual(await owned(), before, "refused reads changed nothing");
  const read = await call("recipient", `/notifications/${first!.id}/read`, { method: "POST" });
  assert.equal(read.status, 303); assert.equal(read.headers.get("location"), "/notifications");
  const once = await feed(call, "recipient");
  assert.deepEqual(once.items.map(i => i.read), [true, false, false]);
  assert.equal(once.unreadCount, 2);
  assert.equal((await feed(call, "other")).unreadCount, 1, "the other person's count is untouched");

  // Mark all read: cross-site or with no origin changes nothing; same-origin reads the rest, the other person's stay unread.
  for (const [origin, site] of [["https://elsewhere.test.invalid", undefined], [null, "same-origin"], [ORIGIN, "cross-site"]] as const)
    assert.equal((await call("recipient", "/notifications/read-all", { method: "POST", origin, site })).status, 404, `read-all from ${origin} (${site ?? "default"})`);
  assert.equal((await feed(call, "recipient")).unreadCount, 2);
  const all = await call("recipient", "/notifications/read-all", { method: "POST" });
  assert.equal(all.status, 303);
  const done = await feed(call, "recipient");
  assert.deepEqual([done.items.map(i => i.read), done.unreadCount], [[true, true, true], 0]);
  assert.equal(second!.id, done.items[1]!.id);
  assert.deepEqual((await feed(call, "other")).items.map(i => i.read), [false]);
  const end = await owned();
  assert.equal(end.messages.length, 4);
  assert.deepEqual(end.feed.filter(r => r.startsWith(who.recipient)).map(r => r.endsWith("|true")), [true, true, true]);
  assert.deepEqual(end.feed.filter(r => r.startsWith(who.other)).map(r => r.endsWith("|false")), [true]);
  // Across the whole database: four messages and four feed rows more, and of those only the other person's still unread.
  const [m0, n0, u0] = startTotals.split("/").map(Number), [m1, n1, u1] = (await totals()).split("/").map(Number);
  assert.deepEqual([m1! - m0!, n1! - n0!, u1! - u0!], [4, 4, 1], "the journey wrote exactly its own rows");
});

test("MSG_ACCEPT_DENIED a company admin, the person, operator finance, an unknown session and signed out get the same not found; staff cross-site is refused; nothing is written", async (t) => {
  const call = await gateway(t);
  const before = await owned(), beforeTotals = await totals();
  const path = messagePath(who.recipient);
  for (const accept of ["text/html", "application/json"]) {
    const send = () => ({ kind: "message", send_key: randomUUID(), body: "Hello" });
    // A signed-out reference for each method, so a denied POST is compared with a signed-out POST.
    const nobodyGet = await call(null, path, { accept });
    assert.equal(nobodyGet.status, 404, `signed out GET ${accept}`);
    const expectedGet = await nobodyGet.text();
    const nobodyPost = await call(null, path, { accept, method: "POST", body: send() });
    assert.equal(nobodyPost.status, 404, `signed out POST ${accept}`);
    const expectedPost = await nobodyPost.text();
    for (const persona of ["company", "recipient", "finance", "unknown"] as const) {
      const get = await call(persona, path, { accept });
      assert.equal(get.status, 404, `${persona} GET ${accept}`);
      assert.equal(await get.text(), expectedGet, `${persona} GET ${accept}: same bytes as a signed-out GET`);
      const post = await call(persona, path, { accept, method: "POST", body: send() });
      assert.equal(post.status, 404, `${persona} POST ${accept}`);
      assert.equal(await post.text(), expectedPost, `${persona} POST ${accept}: same bytes as a signed-out POST`);
    }
  }
  // Staff may send only from the site itself.
  for (const [origin, site] of [["https://elsewhere.test.invalid", undefined], [null, "same-origin"], [ORIGIN, "cross-site"]] as const) {
    const res = await call("staff", path, { method: "POST", origin, site, body: { kind: "message", send_key: randomUUID(), body: "Hello" } });
    assert.equal(res.status, 403, `staff POST from ${origin} (${site ?? "default"})`);
    await res.arrayBuffer();
  }
  // A person who does not exist is the same not found as no access.
  const ghost = await send(call, "staff", `${TAG}-nobody-${randomUUID()}`, "message", randomUUID(), "Hello");
  assert.equal(ghost.status, 404);
  await ghost.arrayBuffer();
  // Signed out, the feed and its actions are not found.
  assert.equal((await call(null, "/notifications")).status, 401);
  assert.deepEqual(await owned(), before, "no denied call wrote anything for the fixture's people");
  assert.equal(await totals(), beforeTotals, "no denied call wrote anything at all");
});
