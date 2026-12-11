import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { PostgresCatalogueStore } from "@studenthub/db/catalogue";
import { ReferenceCatalogue } from "@studenthub/reference-catalogue";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row C-15 (a candidate's own bank details: /profile/bank). It is not
// release verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions, the safe
// write signing key) runs over a migrated PostgreSQL fixture with two catalogue banks. A candidate with no bank details
// adds them through the page's form: the review page shows the bank and a masked IBAN, confirming saves them, and the
// page then shows them masked with a "saved" notice that a hand-typed link cannot fake. A change reviewed before
// another change was confirmed is refused as stale. Missing and invalid values are named and leave
// candidate_bank_details and authorization_mutation_audit unchanged.
// Signed-out and unknown sessions, cross-site posts, people without the candidate role and another candidate
// confirming someone else's review are refused, and those two tables hash the same afterwards. The full IBAN never appears on a
// page.
//
// The suite runs in a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards.
// Teardown drops only it, after closing every pool. This scopes the suite's own connections; it is not a claim
// about anything else on that server.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `c15acc${randomUUID().slice(0, 8)}`;
const WRITE_TABLES = ["candidate_bank_details", "authorization_mutation_audit"] as const;
const BANK_WRITE = "candidate.bank_details.safe_write";
const PAGE = "/profile/bank";
const REVIEW = `${PAGE}/review`;
const CONFIRM = `${PAGE}/confirm`;
const BANK_A = `Gulf Synthetic Bank ${TAG}`;
const BANK_B = `Coast Synthetic Bank ${TAG}`;

type Persona = "owner" | "changer" | "other" | "caller" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore | undefined;
const who = {} as Record<Exclude<Persona, "unknown">, string>;
const sessions = {} as Record<Persona, string>;
const banks = {} as Record<"a" | "b", string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

/** A Kuwaiti IBAN with valid check digits for a 26-character bank account part. */
function kwIban(bban: string): string {
  assert.equal(bban.length, 26, "fixture: a Kuwaiti BBAN has 26 characters");
  const digits = `${bban}KW00`.replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  const check = 98 - Number(BigInt(digits) % 97n);
  return `KW${String(check).padStart(2, "0")}${bban}`;
}
const IBAN_FIRST = kwIban("CBKU0000000000001234560101");
const IBAN_SECOND = kwIban("NBOK0000000000002345678902");
const IBAN_THIRD = kwIban("GULB0000000000003456789003");
const masked = (iban: string) => `${iban.slice(0, 4)}${"•".repeat(iban.length - 8)}${iban.slice(-4)}`;

async function principal(prefix: string): Promise<string> {
  const id = `${TAG}-${prefix.toLowerCase()}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `Person ${prefix} ${TAG}`, email: `${id}@example.invalid` }));
  return id;
}

/** Row count and an order-independent hash of every table a bank details save writes. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of WRITE_TABLES) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
const held = async (principalId: string) => (await pool.query("SELECT 1 FROM grants WHERE principal_id = $1", [principalId])).rowCount;
const stored = async (principalId: string) => (await pool.query<{ bank_id: string; iban: string; beneficiary_name: string }>(
  "SELECT bank_id::text, iban, beneficiary_name FROM candidate_bank_details WHERE principal_id = $1", [principalId])).rows;
const audited = async () => (await pool.query("SELECT 1 FROM authorization_mutation_audit WHERE operation = $1", [BANK_WRITE])).rowCount;

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(URL, "c15", (drop) => { dropDb = drop; }, "people_acceptance_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.equal((await pool.query("SELECT 1 FROM grants")).rowCount, 0, "the suite's own database starts with no grant");
  assert.equal((await pool.query("SELECT 1 FROM candidate_bank_details")).rowCount, 0, "the suite's own database starts with no bank details");
  assert.equal((await pool.query("SELECT 1 FROM catalogue_items")).rowCount, 0, "the suite's own database starts with no catalogue item");
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  // Two active banks, added through the reference catalogue as an operator admin would.
  const catalogue = new ReferenceCatalogue(new PostgresCatalogueStore(pool));
  const admin = { principalRef: "a".repeat(64), orgId: ROOT, role: "admin" as const };
  banks.a = (await catalogue.create(admin, "bank", { name: BANK_A })).id;
  banks.b = (await catalogue.create(admin, "bank", { name: BANK_B })).id;
  for (const key of ["owner", "changer", "other", "caller"] as const) who[key] = await principal(key);
  for (const key of ["owner", "changer", "other"] as const) await authz.grantMany(who[key], [{ orgId: ROOT, role: "candidate", scope: "self" }]);
  for (const key of Object.keys(who) as (keyof typeof who)[]) { sessions[key] = token(); await logins.sessions.put({ id: sessions[key], personId: who[key] }); }
  sessions.unknown = token();
});
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), SAFE_WRITE_SIGNING_KEY: Buffer.alloc(32, 23).toString("base64"),
    OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`,
  };
  const saved = process.env.OPERATOR_READER_PAGES;
  delete process.env.OPERATOR_READER_PAGES;
  let runtime;
  try { runtime = createRuntimeLoginFromEnv(env)!; } finally { if (saved !== undefined) process.env.OPERATOR_READER_PAGES = saved; }
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  t.after(async () => { try { server.closeAllConnections(); server.close(); } finally { await runtime.close(); } });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  return (path: string, persona: Persona | null, body?: Record<string, string>, options: { origin?: string; cookie?: string } = {}) => {
    const origin = options.origin ?? ORIGIN;
    const cookies = [...(persona ? [`__Host-studenthub_session=${sessions[persona]}`] : []), ...(options.cookie ? [options.cookie] : [])];
    return fetch(base + path, {
      method: body ? "POST" : "GET", redirect: "manual",
      headers: { accept: "text/html", ...(cookies.length ? { cookie: cookies.join("; ") } : {}), origin,
        "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site", "content-type": "application/x-www-form-urlencoded" },
      ...(body ? { body: new URLSearchParams(body).toString() } : {}),
    });
  };
}
type Call = Awaited<ReturnType<typeof gateway>>;

/** Sends the change form and returns the review reference the review page carries. */
async function review(call: Call, persona: Persona, bankId: string, iban: string, beneficiaryName: string): Promise<{ ref: string; page: string }> {
  const res = await call(REVIEW, persona, { bankId, beneficiaryName, iban });
  assert.equal(res.status, 200, `review ${persona}: status`);
  const page = await res.text();
  const ref = /<input type="hidden" name="review" value="([^"]+)">/.exec(page)?.[1];
  assert.ok(ref, `review ${persona}: the page carries a review reference`);
  return { ref, page };
}
async function signedOut(call: Call, path: string, body?: Record<string, string>): Promise<{ status: number; text: string }> {
  const res = await call(path, null, body);
  return { status: res.status, text: await res.text() };
}

test("C15_ACCEPT_ADD a candidate adds bank details through a review, sees them masked with a saved notice, and the full IBAN never reaches a page", async (t) => {
  const call = await gateway(t);
  assert.deepEqual(await stored(who.owner), [], "starting state: no bank details");
  const first = await call(PAGE, "owner");
  assert.equal(first.status, 200, "page: status");
  const empty = await first.text();
  assert.ok(empty.includes("You haven’t added bank details yet.") && empty.includes("<h2>Add your bank details</h2>"), "page: nothing saved, with the add form");
  assert.ok(empty.includes(`<option value="${banks.a}">${BANK_A}</option>`) && empty.includes(`<option value="${banks.b}">${BANK_B}</option>`), "page: both catalogue banks are offered");

  const { ref, page: reviewPage } = await review(call, "owner", banks.a, IBAN_FIRST, "Noor Al Sabah");
  assert.ok(reviewPage.includes(BANK_A) && reviewPage.includes(masked(IBAN_FIRST)) && reviewPage.includes("Noor Al Sabah"), "review: the bank, masked IBAN and holder");
  assert.ok(!reviewPage.includes(IBAN_FIRST), "review: no full IBAN");
  assert.deepEqual(await stored(who.owner), [], "review: nothing is saved yet");

  const confirmed = await call(CONFIRM, "owner", { review: ref });
  assert.equal(confirmed.status, 303, "confirm: status");
  const location = confirmed.headers.get("location") ?? "";
  assert.match(location, /^\/profile\/bank\?saved=[0-9a-f]{64}$/, "confirm: back to the page with the receipt");
  assert.deepEqual(await stored(who.owner), [{ bank_id: banks.a, iban: IBAN_FIRST, beneficiary_name: "Noor Al Sabah" }], "confirm: the details are stored");
  assert.equal(await audited(), 1, "confirm: one audited bank details write");

  const savedPage = await (await call(location, "owner")).text();
  assert.ok(savedPage.includes('<p class="notice" role="status">Your bank details were saved.</p>'), "saved: the notice is shown");
  assert.ok(savedPage.includes(BANK_A) && savedPage.includes(`<span class="masked">${masked(IBAN_FIRST)}</span>`) && savedPage.includes("<h2>Change your bank details</h2>"), "saved: masked details and the change form");
  assert.ok(!savedPage.includes(IBAN_FIRST), "saved: no full IBAN");
  const before = await snapshot();
  const typed = await (await call(`${PAGE}?saved=${"f".repeat(64)}`, "owner")).text();
  assert.ok(!typed.includes("Your bank details were saved."), "a hand-typed receipt: no saved notice");
  const borrowed = await call(location, "other");
  assert.equal(borrowed.status, 200, "another candidate with the receipt link: status");
  const borrowedPage = await borrowed.text();
  assert.ok(!borrowedPage.includes("Your bank details were saved.") && !borrowedPage.includes(masked(IBAN_FIRST)), "another candidate with the receipt link: no notice and none of the details");
  assert.deepEqual(await snapshot(), before, "reading the page: candidate_bank_details and authorization_mutation_audit unchanged");
});

test("C15_ACCEPT_CHANGE a confirmed change replaces the details; a review replaced by a newer one is refused", async (t) => {
  const call = await gateway(t);
  const added = await review(call, "changer", banks.a, IBAN_FIRST, "Huda Al Ali");
  assert.equal((await call(CONFIRM, "changer", { review: added.ref })).status, 303, "fixture: first details saved");
  const first = await review(call, "changer", banks.b, IBAN_SECOND, "Huda Al Ali");
  assert.ok(first.page.includes("<h2>Now</h2>") && first.page.includes(masked(IBAN_FIRST)) && first.page.includes(masked(IBAN_SECOND)), "change review: now and after, both masked");
  const second = await review(call, "changer", banks.b, IBAN_THIRD, "Huda Al Ali");

  const before = await snapshot();
  const replaced = await call(CONFIRM, "changer", { review: first.ref });
  assert.equal(replaced.status, 409, "replaced review: status");
  assert.ok((await replaced.text()).includes("This review has expired, or your bank details changed while you were reviewing."), "replaced review: the person is told");
  assert.deepEqual(await snapshot(), before, "replaced review: candidate_bank_details and authorization_mutation_audit unchanged");

  assert.equal((await call(CONFIRM, "changer", { review: second.ref })).status, 303, "change: the newest review is confirmed");
  assert.deepEqual(await stored(who.changer), [{ bank_id: banks.b, iban: IBAN_THIRD, beneficiary_name: "Huda Al Ali" }], "change: the new details replace the old");
  const after = await snapshot();
  const again = await call(CONFIRM, "changer", { review: second.ref });
  assert.equal(again.status, 409, "confirming the same review again: status");
  assert.deepEqual(await snapshot(), after, "confirming the same review again: candidate_bank_details and authorization_mutation_audit unchanged");
});

test("C15_ACCEPT_INVALID missing and invalid values are named and leave the bank details and audit tables unchanged", async (t) => {
  const call = await gateway(t);
  const before = await snapshot();
  const blank = await call(REVIEW, "other", { bankId: "", beneficiaryName: " ", iban: "" });
  assert.equal(blank.status, 400, "blank form: status");
  const blankPage = await blank.text();
  for (const text of ["Choose your bank.", "Enter your IBAN.", "Enter the account holder&#39;s name."]) assert.ok(blankPage.includes(text), `blank form: says "${text}"`);
  const bad = await call(REVIEW, "other", { bankId: banks.a, beneficiaryName: "Mariam Al Ali", iban: "KW00CBKU0000000000001234560101" });
  assert.equal(bad.status, 400, "bad IBAN: status");
  assert.ok((await bad.text()).includes("Enter a valid IBAN. A Kuwaiti IBAN starts with KW and has 30 characters."), "bad IBAN: the reason");
  const unknownBank = await call(REVIEW, "other", { bankId: randomUUID(), beneficiaryName: "Mariam Al Ali", iban: IBAN_FIRST });
  assert.equal(unknownBank.status, 400, "a bank not in the list: status");
  assert.ok((await unknownBank.text()).includes("Choose your bank from the list."), "a bank not in the list: the reason");
  assert.deepEqual(await snapshot(), before, "invalid values: candidate_bank_details and authorization_mutation_audit unchanged");
  assert.deepEqual(await stored(who.other), [], "invalid values: no bank details");
});

test("C15_ACCEPT_DENIED signed-out, unknown, cross-site, role-less and cross-person requests are refused and leave the bank details and audit tables unchanged", async (t) => {
  const call = await gateway(t);
  // A fresh signed-in caller with no grant, separate from every target.
  assert.equal(await held(who.caller), 0, "starting state: the caller holds no role");
  const pending = await review(call, "other", banks.a, IBAN_FIRST, "Mariam Al Ali");
  const before = await snapshot();
  const form = { bankId: banks.a, beneficiaryName: "Mariam Al Ali", iban: IBAN_FIRST };

  const expected = await signedOut(call, PAGE);
  assert.equal(expected.status, 401, `signed out: ${PAGE} asks to sign in`);
  const unknown = await call(PAGE, "unknown");
  assert.equal(unknown.status, 401, "unknown session: page status as signed out");
  assert.equal(await unknown.text(), expected.text, "unknown session: the same bytes as signed out");
  for (const persona of [null, "unknown"] as const) {
    assert.equal((await call(REVIEW, persona, form)).status, 401, `${persona ?? "signed out"}: review status`);
    assert.equal((await call(CONFIRM, persona, { review: pending.ref })).status, 401, `${persona ?? "signed out"}: confirm status`);
  }
  assert.equal((await call(REVIEW, "other", form, { origin: "https://elsewhere.test.invalid" })).status, 403, "cross-site review: status");
  assert.equal((await call(CONFIRM, "other", { review: pending.ref }, { origin: "https://elsewhere.test.invalid" })).status, 403, "cross-site confirm: status");
  assert.equal((await call(PAGE, "caller")).status, 404, "no candidate role: page status");
  assert.equal((await call(REVIEW, "caller", form)).status, 404, "no candidate role: review status");
  const stolen = await call(CONFIRM, "owner", { review: pending.ref });
  assert.equal(stolen.status, 409, "another candidate's review: status");
  assert.deepEqual(await snapshot(), before, "refused requests: candidate_bank_details and authorization_mutation_audit unchanged");
  assert.deepEqual(await stored(who.other), [], "the reviewing candidate has no saved details");
});
