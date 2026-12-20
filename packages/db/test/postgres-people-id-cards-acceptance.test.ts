import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row A-04, the staff ID cards page (/workspace/id-cards, its batch issue,
// renew and re-issue, and /workspace/id-cards/print), with the person's own card (/profile/id-card and its PDF) as the
// other end of the journey. It is not release verification: the row stays "built" until the separate release check
// signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// synthetic PostgreSQL fixture of people and store assignments around a pinned day, 15 June 1990 in Kuwait. The staff
// lists cover every person in the database, so every list call searches by the run's own word, which only the
// fixture's names carry; the totals are then exact. Every write is checked against id_card_events.

const BASE_URL = process.env.DATABASE_URL ?? "";
/** This run's own database (helpers/isolated-import-database), set in before(); every connection uses only it. */
let URL = "";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `idacc-${randomUUID().slice(0, 8)}`;
// Display names take letters only, so the names carry the tag spelled in letters.
const WORD = `w${TAG.slice(6).replace(/[0-9]/g, d => "ghijklmnop"[Number(d)]!)}`;
const DAY = 24 * 60 * 60 * 1000, at = (day: string) => Date.parse(`${day}T09:00:00Z`);
const PAGE = "/workspace/id-cards", PRINT = "/workspace/id-cards/print", OWN = "/profile/id-card", OWN_PDF = "/profile/id-card.pdf";
const SULTAN = `Sultan & <Co> "One"`, AVENUES = "Avenues 'A'";

type Person = "alia" | "badr" | "dana" | "faris" | "omar" | "zed";
type Persona = Person | "staff" | "revoked" | "company" | "unknown";
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore;
const who = {} as Record<Exclude<Persona, "unknown">, string>;
const names = {} as Record<Person, string>;
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

async function principal(prefix: string, name?: string): Promise<string> {
  const id = `${TAG}-${prefix}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid` }));
  if (name) await pool.query("INSERT INTO person_profiles(principal_id,display_name,display_name_written_at) VALUES($1,$2,now())", [id, name]);
  return id;
}
async function assign(person: string, org: string, store: string, start: string, end: string | null): Promise<void> {
  await pool.query(`INSERT INTO work_assignments(id,person_principal_id,org_id,store_id,contract_resolution,start_date,end_date,source,created_by)
    VALUES($1,$2,$3,$4,'{}',$5,$6,'staff',$7)`, [randomUUID(), person, org, store, start, end, who.staff]);
}

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  // The suite runs in a database of its own on the DATABASE_URL server. The drop is registered the moment it exists,
  // before anything else can fail; the helper proves the pool reaches that new, empty database before it migrates, and
  // every fixture write, the login store and the gateway use only its exact URL.
  db = await isolatedImportDatabase(BASE_URL, "a04", (drop) => { dropDb = drop; }, "idcards_acceptance_");
  pool = db.pool;
  URL = db.own(db.url);
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(URL) });
  if (!(await pool.query("SELECT 1 FROM organizations WHERE id = $1", [ROOT])).rowCount) await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  for (const key of ["staff", "revoked", "company"] as const) who[key] = await principal(key);
  for (const key of ["staff", "revoked"] as const) await authz.grantMany(who[key], [{ orgId: ROOT, role: "staff", scope: "subtree" }]);
  for (const [key, first] of [["alia", "Alia"], ["badr", "Badr"], ["dana", "Dana"], ["faris", "Faris"], ["omar", "Omar"], ["zed", "Zed"]] as const) {
    names[key] = `${first} ${WORD}`; who[key] = await principal(key, names[key]);
  }
  // The trading name is what a card prints; it carries characters the page must escape.
  const org = `${TAG}-org-${randomUUID()}`, store = randomUUID();
  await authz.upsertOrganization(createOrganization({ id: org, name: "Sultan Legal Name" }));
  await pool.query("INSERT INTO organization_profiles(org_id,name_en) VALUES($1,$2)", [org, SULTAN]);
  await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,$3,$4,$4)", [store, org, AVENUES, "a".repeat(64)]);
  await authz.grantMany(who.company, [{ orgId: org, role: "admin", scope: "subtree" }]);
  // On 15 June 1990: Alia works there, Badr starts in July, Omar's last day is today, Faris works there too, Dana
  // stopped yesterday, and Zed has never been placed.
  await assign(who.alia, org, store, "1990-01-01", null);
  await assign(who.badr, org, store, "1990-07-01", null);
  await assign(who.omar, org, store, "1990-03-01", "1990-06-15");
  await assign(who.faris, org, store, "1990-02-01", null);
  await assign(who.dana, org, store, "1990-01-01", "1990-06-14");
  for (const key of Object.keys(who) as (keyof typeof who)[]) { sessions[key] = token(); await logins.sessions.put({ id: sessions[key], personId: who[key] }); }
  sessions.unknown = token();
});
after(async () => {
  // Close the login store, then drop the suite's own database (which ends its pool), even if the close fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(URL), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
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
  // Origin and Sec-Fetch-Site are set independently, so each refusal is pinned to one condition.
  return async (persona: Persona | null, path: string, { method = "GET", accept = "application/json", form, origin = ORIGIN as string | null, site, contentType = "application/x-www-form-urlencoded" }:
    { method?: string; accept?: string; form?: [string, string][]; origin?: string | null; site?: "same-origin" | "cross-site"; contentType?: string } = {}) => {
    const hasBody = method === "POST" || method === "PUT";
    const res = await fetch(base + path, { method, redirect: "manual",
      headers: { accept, ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), ...(origin ? { origin } : {}),
        "sec-fetch-site": site ?? (origin !== null && origin !== ORIGIN ? "cross-site" : "same-origin"), ...(hasBody ? { "content-type": contentType } : {}) },
      ...(hasBody ? { body: new URLSearchParams(form ?? []).toString() } : {}) });
    return { status: res.status, headers: res.headers, bytes: Buffer.from(await res.arrayBuffer()) };
  };
}
type Call = Awaited<ReturnType<typeof gateway>>;
type Answer = Awaited<ReturnType<Call>>;
const body = (a: Answer) => JSON.parse(a.bytes.toString("utf8")) as Record<string, unknown>;
const html = (a: Answer) => a.bytes.toString("utf8");
/** Status, content type and body: what a caller can tell two answers apart by. */
const shape = (a: Answer) => ({ status: a.status, type: a.headers.get("content-type"), body: a.bytes.toString("utf8") });
/** The words a PDF draws. */
const words = (a: Answer) => [...a.bytes.toString("latin1").matchAll(/\((.*?)\) Tj/g)].map(m => m[1]!).join(" | ");
const esc = (v: string) => v.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const issue = (action: string, people: Person[]): [string, string][] => [["action", action], ...people.map((p): [string, string] => ["person", who[p]])];

interface Row { personId: string; name: string; employeeId: null; cardNumber: number | null; expiresOn: string | null; placement: { company: string; store: string } | null }
const placed = { company: SULTAN, store: AVENUES };
/** One staff list view, searched by the run's word, as JSON. */
async function list(call: Call, view: string, page = 1): Promise<{ total: number; today: string; rows: Row[] }> {
  const res = await call("staff", `${PAGE}?view=${view}&name=${WORD}${page > 1 ? `&page=${page}` : ""}`);
  assert.equal(res.status, 200, `the ${view} list`);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const b = body(res) as { status: string; view: string; page: number; total: number; today: string; rows: Row[] };
  assert.deepEqual([b.status, b.view, b.page], ["ok", view, page]);
  return { total: b.total, today: b.today, rows: b.rows };
}
const row = (p: Person, cardNumber: number | null, expiresOn: string | null, placement: Row["placement"] = placed): Row =>
  ({ personId: who[p], name: names[p], employeeId: null, cardNumber, expiresOn, placement });
/** The fixture people's card events, oldest first. */
async function events(): Promise<[Person, string, string][]> {
  const byId = new Map(Object.entries(who).map(([k, v]) => [v, k as Person]));
  return (await pool.query<{ person: string; kind: string; expires_on: string; actor: string }>(`SELECT person_principal_id AS person, kind, to_char(expires_on, 'YYYY-MM-DD') AS expires_on, actor_principal_id AS actor
    FROM id_card_events WHERE person_principal_id = ANY($1::text[]) ORDER BY id`, [Object.values(who)])).rows.map(r => { assert.equal(r.actor, who.staff); return [byId.get(r.person)!, r.kind, r.expires_on]; });
}
async function ownCard(call: Call, p: Person): Promise<Record<string, unknown>> {
  const res = await call(p, OWN);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const b = body(res) as { status: string; card?: Record<string, unknown> };
  if (b.status === "none") return b;
  assert.equal(b.status, "ok");
  assert.match(String(b.card!.issuedAt), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  delete b.card!.issuedAt;
  return b.card!;
}

test("ID_ACCEPT_NORMAL staff find who needs a card, issue a batch all or nothing, print it, and renew or re-issue once cards expire; the person sees their own card", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: at("1990-06-15") });
  const call = await gateway(t);

  // Who needs a card on 15 June: everyone whose assignment has not ended, Badr's upcoming one included and Omar on his
  // last day; not Dana, whose assignment ended yesterday, and not Zed. Sorted by name.
  assert.deepEqual(await list(call, "needs"), { total: 4, today: "1990-06-15", rows: [row("alia", null, null), row("badr", null, null), row("faris", null, null), row("omar", null, null)] });
  const page = await call("staff", `${PAGE}?view=needs&name=${WORD}`, { accept: "text/html" });
  assert.equal(page.status, 200);
  const view = html(page);
  assert.ok(view.includes(`<p><strong>Need a card</strong> · <a href="${PAGE}?view=expired&amp;name=${WORD}">Expired</a> · <a href="${PAGE}?view=issued&amp;name=${WORD}">All cards</a></p>`), "the tabs keep the search");
  assert.ok(view.includes(`<tr><td><input type="checkbox" name="person" value="${who.alia}" aria-label="Select ${names.alia}"></td><td>${names.alia}</td><td></td><td>${esc(`${SULTAN}, ${AVENUES}`)}</td><td>No card</td><td></td></tr>`), "a row, escaped");
  assert.ok(view.includes(`<p>4 people.</p>`) && view.includes(`<button type="submit" name="action" value="issue">Issue cards</button>`));
  assert.deepEqual((await list(call, "needs", 2)), { total: 4, today: "1990-06-15", rows: [] }, "a page past the end still counts");

  // All or nothing: one person who is not assigned refuses the whole batch, and nothing is written.
  const refused = await call("staff", PAGE, { method: "POST", form: issue("issue", ["alia", "dana", "zed"]) });
  assert.equal(refused.status, 409);
  assert.deepEqual(body(refused), { status: "refused", refusals: [{ personId: who.dana, code: "not_assigned" }, { personId: who.zed, code: "not_assigned" }] });
  assert.deepEqual(await events(), []);
  assert.equal((await list(call, "needs")).total, 4);

  // The batch from the page's form: three cards valid until 15 September, a link to print them.
  const saved = await call("staff", PAGE, { method: "POST", accept: "text/html", form: issue("issue", ["omar", "alia", "badr"]) });
  assert.equal(saved.status, 200);
  const printLink = `${PRINT}?${new URLSearchParams([["person", who.omar], ["person", who.alia], ["person", who.badr]]).toString()}`;
  assert.ok(html(saved).includes(`<main class="profile-main"><h1>Saved</h1><p>3 cards issued, valid until 1990-09-15.</p><p><a href="${esc(printLink)}">Download these cards to print (PDF)</a></p>`));
  assert.deepEqual(await events(), [["omar", "issued", "1990-09-15"], ["alia", "issued", "1990-09-15"], ["badr", "issued", "1990-09-15"]]);
  const issued = await list(call, "issued");
  assert.equal(issued.total, 3);
  const number = Object.fromEntries(issued.rows.map(r => [r.personId, r.cardNumber!]));
  assert.ok(number[who.omar]! < number[who.alia]! && number[who.alia]! < number[who.badr]!, "card numbers in the order issued");
  assert.deepEqual(issued.rows, [row("alia", number[who.alia]!, "1990-09-15"), row("badr", number[who.badr]!, "1990-09-15"), row("omar", number[who.omar]!, "1990-09-15")]);
  assert.deepEqual(await list(call, "needs"), { total: 1, today: "1990-06-15", rows: [row("faris", null, null)] });
  // Renewing a card that was never issued is refused, and nothing is written.
  const noCard = await call("staff", PAGE, { method: "POST", form: issue("renew", ["faris"]) });
  assert.equal(noCard.status, 409);
  assert.deepEqual(body(noCard), { status: "refused", refusals: [{ personId: who.faris, code: "no_card" }] });
  assert.equal((await events()).length, 3);

  // The print link: one PDF of the batch; a person without a card is refused.
  const printed = await call("staff", printLink);
  assert.equal(printed.status, 200);
  assert.deepEqual(["content-type", "content-disposition", "cache-control", "x-content-type-options", "referrer-policy"].map(h => printed.headers.get(h)),
    ["application/pdf", 'attachment; filename="id-cards.pdf"', "no-store", "nosniff", "no-referrer"]);
  assert.equal(printed.bytes.subarray(0, 5).toString("latin1"), "%PDF-");
  for (const p of ["omar", "alia", "badr"] as const) assert.ok(words(printed).includes(`No. ${String(number[who[p]]).padStart(6, "0")}`), `${p}'s card is printed`);
  const missing = await call("staff", `${PRINT}?person=${encodeURIComponent(who.alia)}&person=${encodeURIComponent(who.faris)}`);
  assert.equal(missing.status, 409);
  assert.deepEqual(body(missing), { status: "refused", refusals: [{ personId: who.faris, code: "no_card" }] });

  // The person's own card: valid, with the store they work at (Badr's is the one he starts at in July).
  const alia = { name: names.alia, arabicName: null, employeeId: null, cardNumber: number[who.alia], expiresOn: "1990-09-15", placement: placed, valid: true };
  assert.deepEqual(await ownCard(call, "alia"), alia);
  assert.deepEqual(await ownCard(call, "badr"), { ...alia, name: names.badr, cardNumber: number[who.badr] });
  assert.deepEqual(await ownCard(call, "zed"), { status: "none" });
  const mine = await call("alia", OWN_PDF);
  assert.equal(mine.status, 200);
  assert.equal(mine.headers.get("content-disposition"), 'attachment; filename="studenthub-id-card.pdf"');
  assert.ok(words(mine).includes(`No. ${String(number[who.alia]).padStart(6, "0")}`));
  assert.ok(words(mine).includes("Valid until") && words(mine).includes("15 September 1990"));
  // The next day Omar's assignment has ended: his card shows no store, and he no longer counts as assigned.
  t.mock.timers.tick(DAY);
  assert.deepEqual(await ownCard(call, "omar"), { ...alia, name: names.omar, cardNumber: number[who.omar], placement: null });

  // 15 September: the cards are valid through their last day. 16 September: Alia's and Badr's have expired (Omar's
  // too, but he is not assigned, so he is not listed).
  t.mock.timers.setTime(at("1990-09-15"));
  assert.equal((await ownCard(call, "alia")).valid, true, "valid on its last day");
  assert.equal((await list(call, "expired")).total, 0);
  t.mock.timers.setTime(at("1990-09-16"));
  assert.equal((await ownCard(call, "alia")).valid, false);
  assert.ok(html(await call("alia", OWN, { accept: "text/html" })).includes(`<p role="alert">This card expired on 1990-09-15. Ask StudentHub staff to renew it.</p>`));
  assert.deepEqual(await list(call, "expired"), { total: 2, today: "1990-09-16", rows: [row("alia", number[who.alia]!, "1990-09-15"), row("badr", number[who.badr]!, "1990-09-15")] });
  const expiredPage = html(await call("staff", `${PAGE}?view=expired&name=${WORD}`, { accept: "text/html" }));
  assert.ok(expiredPage.includes(`<td>${number[who.alia]} <a href="${PRINT}?person=${encodeURIComponent(who.alia)}">PDF</a></td><td>1990-09-15 (expired)</td>`));
  assert.ok(expiredPage.includes(`<button type="submit" name="action" value="renew">Renew cards</button> <button type="submit" name="action" value="issue">Re-issue cards</button>`));

  // Renew Alia and re-issue Badr: three months from today, the same card numbers, each recorded as what it was.
  for (const [action, p] of [["renew", "alia"], ["issue", "badr"]] as const) {
    const res = await call("staff", PAGE, { method: "POST", form: issue(action, [p]) });
    assert.equal(res.status, 200);
    assert.deepEqual(body(res), { status: "ok", action, count: 1, expiresOn: "1990-12-16" });
  }
  assert.deepEqual((await events()).slice(3), [["alia", "renewed", "1990-12-16"], ["badr", "reissued", "1990-12-16"]]);
  assert.deepEqual(await list(call, "expired"), { total: 0, today: "1990-09-16", rows: [] });
  assert.deepEqual(await ownCard(call, "alia"), { ...alia, expiresOn: "1990-12-16" });
  assert.deepEqual((await list(call, "issued")).rows.map(r => [r.personId, r.cardNumber, r.expiresOn]),
    [[who.omar, number[who.omar], "1990-09-15"], [who.alia, number[who.alia], "1990-12-16"], [who.badr, number[who.badr], "1990-12-16"]], "all cards, the soonest to expire first");
});

test("ID_ACCEPT_DENIED only staff reach the ID cards page and print, a write needs this site's form, a bad batch writes nothing, and the own card needs a session", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: at("1990-06-15") });
  const call = await gateway(t);
  const total = async () => (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM id_card_events")).rows[0]!.n;
  const before = await total();

  // Everyone who is not staff, a staff member whose grant was taken away included, gets the signed-out answer, byte for
  // byte, whatever the method, and nothing is written.
  await authz.revokeMany(who.revoked, [{ orgId: ROOT, role: "staff" }] as never);
  const form = issue("issue", ["alia"]);
  for (const accept of ["application/json", "text/html"]) for (const method of ["GET", "POST", "PUT"]) for (const path of [`${PAGE}?view=needs`, `${PRINT}?person=${encodeURIComponent(who.alia)}`]) {
    const out = shape(await call(null, path, { method, accept, form }));
    assert.equal(out.status, 404, `signed out ${method} ${path}`);
    for (const persona of ["alia", "zed", "company", "revoked", "unknown"] as const)
      assert.deepEqual(shape(await call(persona, path, { method, accept, form })), out, `${persona} ${method} ${path} as ${accept}`);
  }
  assert.equal(await total(), before, "no card was written for anyone who is not staff");

  // A staff member's write must come from this site's own form. Each refusal writes nothing.
  const refusals: [Parameters<Call>[2], number, unknown][] = [
    [{ origin: "https://elsewhere.test.invalid", site: "same-origin" }, 403, { status: "forbidden" }],
    [{ origin: null, site: "same-origin" }, 403, { status: "forbidden" }],
    [{ site: "cross-site" }, 403, { status: "forbidden" }],
    [{ contentType: "application/json" }, 400, { status: "invalid" }],
    [{ form: [...form, ["extra", "1"]] }, 400, { status: "invalid" }],
    [{ form: [["action", "issue"], ["action", "renew"], ["person", who.alia]] }, 400, { status: "invalid" }],
    [{ form: [["action", "revoke"], ["person", who.alia]] }, 400, { status: "invalid" }],
    [{ form: [["action", "issue"]] }, 400, { status: "invalid", field: "person" }],
    [{ form: [["action", "issue"], ["person", who.alia], ["person", who.alia]] }, 400, { status: "invalid" }],
    [{ form: [["action", "issue"], ...Array.from({ length: 101 }, (_, i): [string, string] => ["person", `${TAG}-many-${i}`])] }, 400, { status: "invalid" }],
  ];
  for (const [options, status, answer] of refusals) {
    const res = await call("staff", PAGE, { method: "POST", form, ...options });
    assert.equal(res.status, status, JSON.stringify(options));
    assert.deepEqual(body(res), answer, JSON.stringify(options));
  }
  assert.equal(await total(), before, "the refused writes wrote nothing");

  // Staff: other methods, bad list queries and bad print batches.
  const put = await call("staff", PAGE, { method: "PUT", form });
  assert.deepEqual([put.status, put.headers.get("allow")], [405, "GET, POST"]);
  const printPost = await call("staff", `${PRINT}?person=${encodeURIComponent(who.alia)}`, { method: "POST", form });
  assert.deepEqual([printPost.status, printPost.headers.get("allow")], [405, "GET"]);
  for (const query of ["?view=all", "?page=0", "?page=x", `?name=${"n".repeat(101)}`]) {
    const res = await call("staff", PAGE + query);
    assert.deepEqual([res.status, body(res)], [400, { status: "invalid" }], query);
  }
  for (const query of ["", `?person=${encodeURIComponent(who.alia)}&person=${encodeURIComponent(who.alia)}`, `?person=${encodeURIComponent(who.alia)}&x=1`]) {
    const res = await call("staff", PRINT + query);
    assert.deepEqual([res.status, body(res)], [400, { status: "invalid" }], `print ${query}`);
  }
  assert.equal(await total(), before);

  // The own card: signed out or an unknown session is asked to sign in; only GET is answered.
  for (const path of [OWN, OWN_PDF]) for (const accept of ["application/json", "text/html"]) {
    const out = shape(await call(null, path, { accept }));
    assert.equal(out.status, 401, `signed out ${path}`);
    if (accept === "application/json") assert.deepEqual(JSON.parse(out.body), { status: "unauthenticated" });
    assert.deepEqual(shape(await call("unknown", path, { accept })), out, `unknown session ${path}`);
    for (const persona of ["alia", null] as const) {
      const res = await call(persona, path, { method: "POST", accept, form });
      assert.deepEqual([res.status, res.headers.get("allow"), res.bytes.length], [405, "GET", 0], `POST ${path}`);
    }
  }
  // Someone with no card has no PDF to download.
  const none = await call("zed", OWN_PDF);
  assert.deepEqual([none.status, body(none)], [404, { status: "not_found" }]);
});
