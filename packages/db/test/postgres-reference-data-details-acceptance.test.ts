import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { DEFAULT_OPERATOR_ORG_IDS } from "@studenthub/organizations";
import { createRuntimeCatalogueFromEnv } from "../../../apps/gateway/src/catalogue-runtime.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for A-07: an operator admin sets a bank's payment details (SWIFT code, IBAN bank code,
// ABK code, transfer type) and a currency's details (symbol, decimal places) from the entry page, through review and
// confirm; a review the details changed under writes nothing; staff see the details without a form, and staff, a
// company admin, bad values, a removed bank and a gateway without the signing key are refused. It is not release
// verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, and the PostgreSQL catalogue from
// createRuntimeCatalogueFromEnv) runs in a database of its own (helpers/isolated-import-database): created on the
// DATABASE_URL server, proven new and empty, migrated, and dropped afterwards. Every write the suite causes lands in
// that database; this is not a claim about anything else on the server. Each journey uses its own entries and its own
// staff member; the one operator admin (the database allows one root admin) is made in before(), so each journey passes
// alone.

const URL = process.env.DATABASE_URL ?? "";
const OPERATOR = DEFAULT_OPERATOR_ORG_IDS[0]!;
const ORIGIN = "https://studenthub-reference-details.test.invalid";
const KEY = Buffer.alloc(32, 23).toString("base64");
const TAG = `rdet${randomUUID().slice(0, 6)}`;
/** The abuse gate counts each signed-in POST per person (A8). A refused or reviewed request touches only that table. */
const COUNTER = "public.person_request_counts";
const BANK_DETAILS = "public.catalogue_bank_payment_details";
const CURRENCY_DETAILS = "public.catalogue_currency_details";

type Persona = "admin" | "coadmin";
let db: IsolatedImportDatabase | undefined;
/** Teardown steps, each registered the moment its resource exists; run last-first, every one even if another fails. */
const cleanups: (() => Promise<unknown>)[] = [];
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore;
const who = {} as Record<Persona, string>;
const sessions = {} as Record<string, string>;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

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

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(URL, "refdet", (drop) => { cleanups.push(drop); }, "refdata_acceptance_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  const loginStore = logins;
  cleanups.push(async () => loginStore.close?.());
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM principals) AS p, (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM login_sessions) AS s")).rows,
    [{ p: 0, g: 0, s: 0 }], "the suite's own database starts with no person, grant or session");
  await authz.upsertOrganization(createOrganization({ id: OPERATOR, name: "StudentHub" }));
  const company = `${TAG}-company-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id: company, name: `Company ${TAG}`, parentOrgId: OPERATOR }));
  for (const persona of ["admin", "coadmin"] as const) {
    who[persona] = `${TAG}-${persona}-${randomUUID()}`;
    await authz.registerPrincipal(createPrincipal({ id: who[persona], pbuuids: [], displayName: `${persona} ${TAG}`, email: `${persona}.${TAG}@example.invalid` }));
    sessions[persona] = token();
    await logins.sessions.put({ id: sessions[persona], personId: who[persona] });
  }
  // The operator admin also holds staff: the page writes as admin when a person holds both.
  await authz.grantMany(who.admin, [{ orgId: OPERATOR, role: "staff", scope: "subtree" }, { orgId: OPERATOR, role: "admin", scope: "subtree" }]);
  await authz.grantMany(who.coadmin, [{ orgId: company, role: "admin", scope: "subtree" }]);
});
/** A staff member of this journey's own (operator staff, not admin). */
async function staffMember(label: string): Promise<string> {
  const id = `${TAG}-${label}-staff-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `${label} staff ${TAG}`, email: `${label}.staff.${TAG}@example.invalid` }));
  await authz.grantMany(id, [{ orgId: OPERATOR, role: "staff", scope: "subtree" }]);
  sessions[id] = token();
  await logins.sessions.put({ id: sessions[id]!, personId: id });
  return id;
}
after(async () => {
  const errors: unknown[] = [];
  for (const step of cleanups.reverse()) { try { await step(); } catch (error) { errors.push(error); } }
  if (errors.length) throw errors[0];
});

async function gateway(t: TestContext, keyed = true) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/reference-data`, ...(keyed ? { SAFE_WRITE_SIGNING_KEY: KEY } : {}),
  };
  const runtime = createRuntimeLoginFromEnv(env)!;
  const catalogue = createRuntimeCatalogueFromEnv({ DATABASE_URL: db!.own(db!.url) })!;
  assert.ok(runtime && catalogue);
  let server: ReturnType<typeof createGatewayServer> | undefined;
  t.after(async () => { try { server?.closeAllConnections(); server?.close(); } finally { await catalogue.close(); await runtime.close(); } });
  server = createGatewayServer(undefined, undefined, undefined, runtime.application, undefined, undefined, undefined, catalogue.service);
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  /** `as` is a persona or a person id (their own session), null (signed out) or any other text (an unknown session). */
  return async (path: string, as: Persona | string | null, body?: URLSearchParams) => {
    const cookie = as === null ? undefined : sessions[as] ?? as;
    const res = await fetch(base + path, {
      method: body ? "POST" : "GET", redirect: "manual",
      headers: { accept: "text/html", ...(cookie ? { cookie: `__Host-studenthub_session=${cookie}` } : {}), origin: ORIGIN, "sec-fetch-site": "same-origin",
        "content-type": "application/x-www-form-urlencoded" },
      ...(body ? { body: body.toString() } : {}),
    });
    return { status: res.status, location: res.headers.get("location"), html: await res.text() };
  };
}
type Call = Awaited<ReturnType<typeof gateway>>;

const unescape = (value: string) => value.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
/** The posted forms on a page whose action is `action`, each as its hidden fields. */
function forms(page: string, action: string): URLSearchParams[] {
  return [...page.matchAll(/<form method="post" action="([^"]+)">([\s\S]*?)<\/form>/g)].filter((m) => m[1] === action).map((m) => {
    const values = new URLSearchParams();
    for (const field of m[2]!.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) values.set(field[1]!, unescape(field[2]!));
    return values;
  });
}
/** The one preview form on the page with this action hidden field. */
function previewForm(page: string, type: string, action: "details"): URLSearchParams {
  const found = forms(page, `/reference-data/${type}/preview`).filter((f) => f.get("action") === action);
  assert.equal(found.length, 1, `the ${type} page renders exactly one ${action} form`);
  return found[0]!;
}
/** The review page's one confirm form. */
function confirmForm(page: string, type: string): URLSearchParams {
  const found = forms(page, `/reference-data/${type}/confirm`);
  assert.equal(found.length, 1, `the ${type} review renders exactly one confirm form`);
  assert.deepEqual([...found[0]!.keys()], ["intent"]);
  return found[0]!;
}

/** A catalogue entry written straight into the suite's own database (a fixture, not through a page). */
async function seed(type: "bank" | "currency", name: string, status: "active" | "deleted" = "active"): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO catalogue_items (id, catalogue_type, name, normalized_name, code, status, created_by_ref, updated_by_ref, created_at, updated_at, deleted_at)
    VALUES ($1, $2, $3, lower($3), NULL, $4, $5, $5, clock_timestamp(), clock_timestamp(), CASE WHEN $4 = 'deleted' THEN clock_timestamp() END)`, [id, type, name, status, "0".repeat(64)]);
  return id;
}
type BankRow = { swift_code: string; iban_bank_code: string; abk_code: string; transfer_type: string; created_by_ref: string; updated_by_ref: string; updated_at: string };
async function bankRow(id: string): Promise<BankRow[]> {
  return (await pool.query<BankRow>(`SELECT swift_code, iban_bank_code, abk_code, transfer_type, created_by_ref, updated_by_ref,
    to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at FROM catalogue_bank_payment_details WHERE bank_id = $1`, [id])).rows;
}
type CurrencyRow = { symbol: string; decimal_places: number; created_by_ref: string; updated_by_ref: string };
async function currencyRow(id: string): Promise<CurrencyRow[]> {
  return (await pool.query<CurrencyRow>("SELECT symbol, decimal_places, created_by_ref, updated_by_ref FROM catalogue_currency_details WHERE currency_id = $1", [id])).rows;
}
/** What a review signed, read back from its token. */
const intentOf = (form: URLSearchParams) => JSON.parse(Buffer.from(form.get("intent")!.split(".")[0]!, "base64url").toString("utf8")) as Record<string, unknown>;
const bankValues = (id: string, values: Record<string, string> = {}) =>
  new URLSearchParams({ action: "details", id, swift_code: "nbokkwkw", iban_bank_code: "nbok", abk_code: "3", transfer_type: "local", ...values });

test("REFDET_ACCEPT_BANK an admin sets a bank's payment details through review and confirm, then changes them; each write lands once, as reviewed, from the version the review showed", async (t) => {
  const call = await gateway(t);
  const name = `Bank ${TAG} ${randomUUID().slice(0, 8)}`;
  const id = await seed("bank", name);
  const page = await call(`/reference-data/bank/${id}`, "admin");
  assert.equal(page.status, 200, "bank: the entry opens");
  assert.ok(page.html.includes('<h2 id="details-title">Payment details</h2><dl><dt>SWIFT code</dt><dd>Not set</dd><dt>IBAN bank code</dt><dd>Not set</dd><dt>ABK code</dt><dd>Not set</dd><dt>Transfer type</dt><dd>Not set</dd></dl>'), "bank: no details yet");
  assert.deepEqual([...previewForm(page.html, "bank", "details").entries()], [["action", "details"], ["id", id]], "bank: one details form for this bank");
  const before = await snapshot();
  const review = await call("/reference-data/bank/preview", "admin", bankValues(id));
  assert.equal(review.status, 200, "bank: the review opens");
  assert.ok(review.html.includes('<tbody><tr><th scope="row">SWIFT code</th><td>Not set</td><td>NBOKKWKW</td></tr><tr><th scope="row">IBAN bank code</th><td>Not set</td><td>NBOK</td></tr><tr><th scope="row">ABK code</th><td>Not set</td><td>3</td></tr><tr><th scope="row">Transfer type</th><td>Not set</td><td>Local transfer</td></tr></tbody>'), "bank: the review shows now and the normalized values");
  assert.deepEqual(changed(before, await snapshot()), [COUNTER], "bank: the review writes only the request counter");
  const reviewed = await snapshot();
  const confirm = await call("/reference-data/bank/confirm", "admin", confirmForm(review.html, "bank"));
  assert.deepEqual([confirm.status, confirm.location], [303, `/reference-data/bank/${id}`], "bank: the confirm returns to the entry");
  assert.deepEqual(changed(reviewed, await snapshot()), [BANK_DETAILS, COUNTER], "bank: the confirm writes the details and the request counter only");
  const [first] = await bankRow(id);
  assert.deepEqual({ ...first, updated_at: "" }, { swift_code: "NBOKKWKW", iban_bank_code: "NBOK", abk_code: "3", transfer_type: "local", created_by_ref: hash(who.admin), updated_by_ref: hash(who.admin), updated_at: "" }, "bank: one row, as reviewed, by the admin");
  const shown = await call(`/reference-data/bank/${id}`, "admin");
  assert.ok(shown.html.includes(`<dt>SWIFT code</dt><dd>NBOKKWKW</dd><dt>IBAN bank code</dt><dd>NBOK</dd><dt>ABK code</dt><dd>3</dd><dt>Transfer type</dt><dd>Local transfer</dd><dt>Details updated</dt><dd>${first!.updated_at}</dd>`), "bank: the page shows the stored details");
  const again = await call("/reference-data/bank/preview", "admin", bankValues(id, { abk_code: "45", transfer_type: "within_bank" }));
  assert.ok(again.html.includes('<tr><th scope="row">ABK code</th><td>3</td><td>45</td></tr><tr><th scope="row">Transfer type</th><td>Local transfer</td><td>Within the bank</td></tr>'), "bank: the second review shows the stored values as now");
  assert.equal(intentOf(confirmForm(again.html, "bank")).seenDetails, first!.updated_at, "bank: the second review signs the version it showed");
  assert.equal((await call("/reference-data/bank/confirm", "admin", confirmForm(again.html, "bank"))).status, 303, "bank: the change is confirmed");
  const [second] = await bankRow(id);
  assert.deepEqual([second!.abk_code, second!.transfer_type, second!.swift_code], ["45", "within_bank", "NBOKKWKW"], "bank: the change is stored");
  assert.ok(second!.updated_at > first!.updated_at, "bank: the version moved on");
});

test("REFDET_ACCEPT_CURRENCY an admin sets a currency's symbol and decimal places through review and confirm", async (t) => {
  const call = await gateway(t);
  const id = await seed("currency", `Currency ${TAG} ${randomUUID().slice(0, 8)}`);
  const page = await call(`/reference-data/currency/${id}`, "admin");
  assert.ok(page.html.includes('<h2 id="details-title">Currency details</h2><dl><dt>Symbol</dt><dd>Not set</dd><dt>Decimal places</dt><dd>Not set</dd></dl>'), "currency: no details yet");
  assert.deepEqual([...previewForm(page.html, "currency", "details").entries()], [["action", "details"], ["id", id]], "currency: one details form");
  const review = await call("/reference-data/currency/preview", "admin", new URLSearchParams({ action: "details", id, symbol: " د.ك ", decimal_places: "3" }));
  assert.equal(review.status, 200, "currency: the review opens");
  assert.ok(review.html.includes('<tbody><tr><th scope="row">Symbol</th><td>Not set</td><td>د.ك</td></tr><tr><th scope="row">Decimal places</th><td>Not set</td><td>3</td></tr></tbody>'), "currency: the review shows the trimmed symbol");
  const reviewed = await snapshot();
  const confirm = await call("/reference-data/currency/confirm", "admin", confirmForm(review.html, "currency"));
  assert.deepEqual([confirm.status, confirm.location], [303, `/reference-data/currency/${id}`], "currency: the confirm returns to the entry");
  assert.deepEqual(changed(reviewed, await snapshot()), [CURRENCY_DETAILS, COUNTER], "currency: the confirm writes the details and the request counter only");
  assert.deepEqual(await currencyRow(id), [{ symbol: "د.ك", decimal_places: 3, created_by_ref: hash(who.admin), updated_by_ref: hash(who.admin) }], "currency: one row, as reviewed");
  assert.ok((await call(`/reference-data/currency/${id}`, "admin")).html.includes("<dt>Symbol</dt><dd>د.ك</dd><dt>Decimal places</dt><dd>3</dd>"), "currency: the page shows them");
});

test("REFDET_ACCEPT_STALE when the details change between a review and its confirm, the confirm writes nothing and says so", async (t) => {
  const call = await gateway(t);
  const id = await seed("bank", `Stale bank ${TAG} ${randomUUID().slice(0, 8)}`);
  const firstReview = await call("/reference-data/bank/preview", "admin", bankValues(id, { swift_code: "AAAAKWKW" }));
  const secondReview = await call("/reference-data/bank/preview", "admin", bankValues(id, { swift_code: "BBBBKWKW" }));
  assert.equal((await call("/reference-data/bank/confirm", "admin", confirmForm(firstReview.html, "bank"))).status, 303, "stale: the first review is confirmed");
  const stored = await bankRow(id);
  const before = await snapshot();
  const stale = await call("/reference-data/bank/confirm", "admin", confirmForm(secondReview.html, "bank"));
  assert.equal(stale.status, 409, "stale: the second confirm is refused");
  assert.ok(stale.html.includes("<h1>Nothing was changed</h1><p>The entry changed while you were reviewing."), "stale: the page says so");
  assert.deepEqual(await bankRow(id), stored, "stale: the first write stands");
  assert.deepEqual(changed(before, await snapshot()), [COUNTER], "stale: only the request counter changes");
  // The same over stored details: two reviews of the same version, the first confirmed, then the second.
  const thirdReview = await call("/reference-data/bank/preview", "admin", bankValues(id, { swift_code: "CCCCKWKW" }));
  const fourthReview = await call("/reference-data/bank/preview", "admin", bankValues(id, { swift_code: "DDDDKWKW" }));
  assert.equal((await call("/reference-data/bank/confirm", "admin", confirmForm(thirdReview.html, "bank"))).status, 303, "stale over stored details: the third review is confirmed");
  const third = await bankRow(id);
  assert.equal(third[0]!.swift_code, "CCCCKWKW", "stale over stored details: the third write is stored");
  const staleAgain = await call("/reference-data/bank/confirm", "admin", confirmForm(fourthReview.html, "bank"));
  assert.equal(staleAgain.status, 409, "stale over stored details: the fourth confirm is refused");
  assert.deepEqual(await bankRow(id), third, "stale over stored details: the third write stands");
});

test("REFDET_ACCEPT_REFUSED staff see the details without a form and can't preview them; bad values, a removed bank, a company admin and a gateway without the key write nothing", async (t) => {
  const call = await gateway(t);
  const staff = await staffMember("refused");
  const id = await seed("bank", `Refused bank ${TAG} ${randomUUID().slice(0, 8)}`);
  const removed = await seed("bank", `Removed bank ${TAG} ${randomUUID().slice(0, 8)}`, "deleted");
  const before = await snapshot();
  const staffPage = await call(`/reference-data/bank/${id}`, staff);
  assert.equal(staffPage.status, 200, "staff: the entry opens");
  assert.ok(staffPage.html.includes('<h2 id="details-title">Payment details</h2>'), "staff: the details are shown");
  assert.deepEqual(forms(staffPage.html, "/reference-data/bank/preview").filter((f) => f.get("action") === "details"), [], "staff: no details form");
  const staffPreview = await call("/reference-data/bank/preview", staff, bankValues(id));
  assert.equal(staffPreview.status, 403, "staff: preview refused");
  assert.ok(staffPreview.html.includes("Only an operator admin can change these details."), "staff: the page says why");
  const swift = await call("/reference-data/bank/preview", "admin", bankValues(id, { swift_code: "NBOK" }));
  assert.deepEqual([swift.status, swift.html.includes("A SWIFT code is 8 or 11 letters and digits")], [400, true], "a bad SWIFT code: refused and named");
  assert.equal((await call("/reference-data/bank/preview", "admin", bankValues(id, { abk_code: "101" }))).status, 400, "an ABK code over 100: refused");
  // A partial set can't be reviewed: the bank-file payee freeze needs all four codes or none.
  const partial = bankValues(id);
  partial.delete("transfer_type");
  const missing = await call("/reference-data/bank/preview", "admin", partial);
  assert.deepEqual([missing.status, missing.html.includes("The form was not as expected."), forms(missing.html, "/reference-data/bank/confirm").length], [400, true, 0], "a missing transfer type: refused, nothing signed");
  const empty = await call("/reference-data/bank/preview", "admin", bankValues(id, { iban_bank_code: "" }));
  assert.deepEqual([empty.status, empty.html.includes("An IBAN bank code is 4 letters or digits."), forms(empty.html, "/reference-data/bank/confirm").length], [400, true, 0], "an empty IBAN bank code: refused, nothing signed");
  assert.equal((await call("/reference-data/bank/preview", "admin", bankValues(removed))).status, 404, "a removed bank: refused");
  assert.equal((await call(`/reference-data/bank/${id}`, "coadmin")).status, 404, "a company admin: the unknown-path 404");
  assert.equal((await call("/reference-data/bank/preview", "coadmin", bankValues(id))).status, 404, "a company admin's preview: the unknown-path 404");
  assert.deepEqual(changed(before, await snapshot()), [COUNTER], "refusals: only the request counter changes");
  assert.deepEqual(await bankRow(id), [], "refusals: no details stored");
  const noKey = await gateway(t, false);
  assert.deepEqual(forms((await noKey(`/reference-data/bank/${id}`, "admin")).html, "/reference-data/bank/preview"), [], "no key: no form");
  assert.equal((await noKey("/reference-data/bank/preview", "admin", bankValues(id))).status, 503, "no key: preview answers 503");
  assert.deepEqual(await bankRow(id), [], "no key: no details stored");
});

/** A signature under the add, change and removal purpose: what a gateway that predates details reviews checks. */
const catalogueMac = (payload: string) => createHmac("sha256", Buffer.from(KEY, "base64")).update(`reference-data-confirm-v1\0${payload}`).digest("base64url");
const active = async (id: string) => (await pool.query<{ status: string }>("SELECT status FROM catalogue_items WHERE id = $1", [id])).rows[0]?.status;

test("REFDET_ACCEPT_PURPOSE a details review is signed for details only, an unknown action never removes, and a removal that commits during a details write leaves no details", async (t) => {
  const call = await gateway(t);
  const id = await seed("bank", `Purpose bank ${TAG} ${randomUUID().slice(0, 8)}`);
  const review = await call("/reference-data/bank/preview", "admin", bankValues(id));
  const [payload, signature] = confirmForm(review.html, "bank").get("intent")!.split(".");
  assert.notEqual(signature, catalogueMac(payload!), "purpose: a details review does not hold as an add, change or removal signature");
  const before = await snapshot();
  const asCatalogue = await call("/reference-data/bank/confirm", "admin", new URLSearchParams({ intent: `${payload}.${catalogueMac(payload!)}` }));
  assert.equal(asCatalogue.status, 400, "purpose: details signed as a catalogue review are refused");
  const { details: _values, seenDetails: _seen, ...rest } = intentOf(confirmForm(review.html, "bank"));
  const unknown = Buffer.from(JSON.stringify({ ...rest, action: "purge" })).toString("base64url");
  const purge = await call("/reference-data/bank/confirm", "admin", new URLSearchParams({ intent: `${unknown}.${catalogueMac(unknown)}` }));
  assert.deepEqual([purge.status, purge.html.includes("<h1>Nothing was changed</h1><p>The form was not as expected.")], [400, true], "purpose: an unknown action is refused");
  assert.equal(await active(id), "active", "purpose: the bank was not removed");
  assert.deepEqual(changed(before, await snapshot()), [COUNTER], "purpose: only the request counter changes");
  // A removal holds the bank's row while a reviewed details confirm runs; when the removal commits, the write finds
  // the bank gone and writes nothing.
  const raced = await call("/reference-data/bank/preview", "admin", bankValues(id, { swift_code: "RACEKWKW" }));
  const remover = new pg.Client({ connectionString: db!.own(db!.url) });
  remover.on("error", () => {});
  await remover.connect();
  t.after(() => remover.end());
  await remover.query("BEGIN");
  await remover.query("UPDATE catalogue_items SET status = 'deleted', deleted_at = clock_timestamp(), updated_at = clock_timestamp() WHERE id = $1", [id]);
  const confirming = call("/reference-data/bank/confirm", "admin", confirmForm(raced.html, "bank"));
  let waiting = 0;
  for (let tries = 0; tries < 200 && waiting === 0; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    waiting = (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'
      AND query LIKE 'INSERT INTO catalogue_bank_payment_details%'`)).rows[0]!.n;
  }
  await remover.query("COMMIT");
  const result = await confirming;
  assert.equal(waiting, 1, "race: the details write waited for the removal");
  assert.equal(result.status, 409, "race: the details confirm writes nothing once the bank is removed");
  assert.deepEqual(await bankRow(id), [], "race: no details stored for the removed bank");
});
