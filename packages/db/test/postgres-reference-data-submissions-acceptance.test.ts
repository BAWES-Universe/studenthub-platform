import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { DEFAULT_OPERATOR_ORG_IDS } from "@studenthub/organizations";
import { createRuntimeCatalogueFromEnv } from "../../../apps/gateway/src/catalogue-runtime.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { createRuntimeProfileRecordsFromEnv } from "../../../apps/gateway/src/profile-records-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for A-07 suggested entries: a candidate who saves an education at a school that isn't
// listed suggests it (legacy onboarding let the candidate create the university); operator staff list the suggestions
// at /reference-data/submissions and approve or reject each through review and confirm; an approved school is offered on
// the education form from then on. Refusals write nothing. It is not release verification: the row stays "built" until
// the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, the PostgreSQL catalogue from
// createRuntimeCatalogueFromEnv and the profile records runtime from createRuntimeProfileRecordsFromEnv) runs in a database of its own (helpers/isolated-import-database): created on the
// DATABASE_URL server, proven new and empty, migrated, and dropped afterwards. Every write the suite causes lands in
// that database; this is not a claim about anything else on the server. Each journey uses its own candidates, staff
// member and school names, so each passes alone.

const URL = process.env.DATABASE_URL ?? "";
const OPERATOR = DEFAULT_OPERATOR_ORG_IDS[0]!;
const ORIGIN = "https://studenthub-reference-suggestions.test.invalid";
const KEY = Buffer.alloc(32, 23).toString("base64");
const TAG = `rsub${randomUUID().slice(0, 6)}`;
/** The abuse gate counts each signed-in POST per person (A8). A refused or reviewed request touches only that table. */
const COUNTER = "public.person_request_counts";
const SUBMISSIONS = "public.catalogue_submissions";
const ITEMS = "public.catalogue_items";

type Persona = "coadmin";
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
  db = await isolatedImportDatabase(URL, "refsub", (drop) => { cleanups.push(drop); }, "refdata_acceptance_");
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
  for (const persona of ["coadmin"] as const) {
    who[persona] = `${TAG}-${persona}-${randomUUID()}`;
    await authz.registerPrincipal(createPrincipal({ id: who[persona], pbuuids: [], displayName: `${persona} ${TAG}`, email: `${persona}.${TAG}@example.invalid` }));
    sessions[persona] = token();
    await logins.sessions.put({ id: sessions[persona], personId: who[persona] });
  }
  await authz.grantMany(who.coadmin, [{ orgId: company, role: "admin", scope: "subtree" }]);
});
/** A person of this journey's own with one grant: operator staff, or a candidate (the candidate grant is self-scoped). */
async function person(label: string, role: "staff" | "candidate"): Promise<string> {
  const id = `${TAG}-${label}-${role}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `${label} ${role} ${TAG}`, email: `${label}.${role}.${randomUUID().slice(0, 6)}@example.invalid` }));
  await authz.grantMany(id, [{ orgId: OPERATOR, role, scope: role === "staff" ? "subtree" : "self" }]);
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
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/reference-data,${ORIGIN}/profile`, ...(keyed ? { SAFE_WRITE_SIGNING_KEY: KEY } : {}),
  };
  const runtime = createRuntimeLoginFromEnv(env)!;
  const catalogue = createRuntimeCatalogueFromEnv({ DATABASE_URL: db!.own(db!.url) })!;
  const records = createRuntimeProfileRecordsFromEnv(env)!;
  assert.ok(runtime && catalogue && records);
  let server: ReturnType<typeof createGatewayServer> | undefined;
  t.after(async () => { try { server?.closeAllConnections(); server?.close(); } finally { await records.close(); await catalogue.close(); await runtime.close(); } });
  server = createGatewayServer(undefined, undefined, undefined, runtime.application, undefined, undefined, undefined, catalogue.service, records);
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
/** The queue's one preview form for this suggestion and decision. */
function decisionForm(page: string, id: string, decision: "approved" | "rejected"): URLSearchParams {
  const found = forms(page, "/reference-data/submissions/preview").filter((f) => f.get("id") === id && f.get("decision") === decision);
  assert.equal(found.length, 1, `the queue renders exactly one ${decision} form for the suggestion`);
  return found[0]!;
}
/** The review page's one confirm form. */
function confirmForm(page: string): URLSearchParams {
  const found = forms(page, "/reference-data/submissions/confirm");
  assert.equal(found.length, 1, "the review renders exactly one confirm form");
  assert.deepEqual([...found[0]!.keys()], ["intent"]);
  return found[0]!;
}

type Suggestion = { id: string; catalogue_type: string; name: string; status: string; submitted_by_ref: string; created_item_id: string | null };
/** Every suggestion with this name. */
async function suggestions(name: string): Promise<Suggestion[]> {
  return (await pool.query<Suggestion>("SELECT id::text, catalogue_type, name, status, submitted_by_ref, created_item_id::text FROM catalogue_submissions WHERE name = $1 ORDER BY submitted_at, id", [name])).rows;
}
async function universities(name: string): Promise<{ id: string; status: string }[]> {
  return (await pool.query<{ id: string; status: string }>("SELECT id::text, status FROM catalogue_items WHERE catalogue_type = 'university' AND name = $1 ORDER BY id", [name])).rows;
}
const school = (label: string) => `${label} College ${TAG} ${randomUUID().slice(0, 6)}`;
/** A candidate saves an education at a school that isn't listed, from the background page's form. */
const saveSchool = (call: Call, as: string, name: string, educationType = "custom_university") =>
  call("/profile/background/education", as, new URLSearchParams({ educationType, institutionName: name }));
/** A suggestion made the way a candidate makes it: saving an education at an unlisted school. */
async function suggested(call: Call, label: string): Promise<{ name: string; id: string }> {
  const candidate = await person(label, "candidate");
  const name = school(label);
  assert.equal((await saveSchool(call, candidate, name)).status, 303, `${label}: the education is saved`);
  const [row] = await suggestions(name);
  assert.ok(row, `${label}: the school is suggested`);
  return { name, id: row.id };
}

test("REFSUB_ACCEPT_SUGGEST a candidate who saves an education at an unlisted school suggests it once; other study types and other people suggest nothing", async (t) => {
  const call = await gateway(t);
  const candidate = await person("suggest", "candidate");
  const name = school("Suggest");
  const before = await snapshot();
  const saved = await saveSchool(call, candidate, name);
  assert.equal(saved.status, 303, "suggest: the education is saved");
  assert.deepEqual((await suggestions(name)).map(({ id: _id, ...row }) => row), [{ catalogue_type: "university", name, status: "pending", submitted_by_ref: hash(candidate), created_item_id: null }], "suggest: one pending university suggestion, by the candidate");
  assert.deepEqual(changed(before, await snapshot()), ["public.authorization_mutation_audit", "public.candidate_profile_records", SUBMISSIONS, COUNTER].sort(), "suggest: the education and its audit row, the suggestion and the request counter");
  assert.equal((await saveSchool(call, candidate, name)).status, 303, "suggest again: the second education is saved");
  assert.equal((await suggestions(name)).length, 1, "suggest again: the waiting suggestion is not repeated");
  const abroad = school("Abroad");
  assert.equal((await saveSchool(call, candidate, abroad, "studying_abroad")).status, 303, "abroad: saved");
  assert.deepEqual(await suggestions(abroad), [], "abroad: a school abroad is not suggested");
  const staff = await person("suggest", "staff");
  const staffSchool = school("Staff");
  assert.equal((await saveSchool(call, staff, staffSchool)).status, 303, "staff: saved");
  assert.deepEqual(await suggestions(staffSchool), [], "a staff member's school is not suggested");
});

test("REFSUB_ACCEPT_APPROVE operator staff approve a suggestion through review and confirm; it is added once and offered on the education form", async (t) => {
  const call = await gateway(t);
  const staff = await person("approve", "staff");
  const { name, id } = await suggested(call, "Approve");
  const queue = await call("/reference-data/submissions", staff);
  assert.equal(queue.status, 200, "approve: the queue opens");
  assert.ok(queue.html.includes(`<tr><th scope="row">${name}</th><td>University</td>`), "approve: the queue lists the suggestion");
  const before = await snapshot();
  const review = await call("/reference-data/submissions/preview", staff, decisionForm(queue.html, id, "approved"));
  assert.equal(review.status, 200, "approve: the review opens");
  assert.ok(review.html.includes(`<p>Approve <strong>${name}</strong>. It is added to Universities and offered from then on.</p>`), "approve: the review says what happens");
  assert.deepEqual(changed(before, await snapshot()), [COUNTER], "approve: the review writes only the request counter");
  const reviewed = await snapshot();
  const confirm = await call("/reference-data/submissions/confirm", staff, confirmForm(review.html));
  assert.deepEqual([confirm.status, confirm.location], [303, "/reference-data/submissions"], "approve: the confirm returns to the queue");
  assert.deepEqual(changed(reviewed, await snapshot()), [ITEMS, SUBMISSIONS, COUNTER].sort(), "approve: the confirm writes the entry, the decision and the request counter");
  const [entry] = await universities(name);
  assert.deepEqual([entry?.status, (await suggestions(name))[0]?.status, (await suggestions(name))[0]?.created_item_id], ["active", "approved", entry?.id], "approve: one active university, linked from the approved suggestion");
  assert.ok(!(await call("/reference-data/submissions", staff)).html.includes(name), "approve: the queue no longer lists it");
  const again = await call("/reference-data/submissions/confirm", staff, confirmForm(review.html));
  assert.deepEqual([again.status, again.html.includes("This suggestion was already decided.")], [409, true], "approve: the same review confirmed again is refused");
  assert.equal((await call("/reference-data/submissions/preview", staff, new URLSearchParams({ decision: "rejected", id }))).status, 409, "approve: a decided suggestion can't be reviewed again");
  assert.equal((await universities(name)).length, 1, "approve: added once");
  const candidate = await person("approve-reader", "candidate");
  assert.ok((await call("/profile/background", candidate)).html.includes(`>${name}</option>`), "approve: the education form offers it");
});

test("REFSUB_ACCEPT_REJECT operator staff reject a suggestion through review and confirm; nothing is added", async (t) => {
  const call = await gateway(t);
  const staff = await person("reject", "staff");
  const { name, id } = await suggested(call, "Reject");
  const queue = await call("/reference-data/submissions", staff);
  const review = await call("/reference-data/submissions/preview", staff, decisionForm(queue.html, id, "rejected"));
  assert.ok(review.html.includes(`<p>Reject <strong>${name}</strong>. No university is added.</p>`), "reject: the review says what happens");
  const reviewed = await snapshot();
  assert.equal((await call("/reference-data/submissions/confirm", staff, confirmForm(review.html))).status, 303, "reject: confirmed");
  assert.deepEqual(changed(reviewed, await snapshot()), [SUBMISSIONS, COUNTER].sort(), "reject: the confirm writes the decision and the request counter only");
  assert.deepEqual([(await suggestions(name))[0]?.status, (await suggestions(name))[0]?.created_item_id, await universities(name)], ["rejected", null, []], "reject: rejected, no entry");
});

test("REFSUB_ACCEPT_REFUSED a company admin, a candidate, bad forms, a changed review, a name already listed and a gateway without the key write nothing", async (t) => {
  const call = await gateway(t);
  const staff = await person("refused", "staff");
  const candidate = await person("refused", "candidate");
  const { name, id } = await suggested(call, "Refused");
  // The same name is listed meanwhile, so approving it would add a second entry with that name.
  await pool.query(`INSERT INTO catalogue_items (id, catalogue_type, name, normalized_name, code, status, created_by_ref, updated_by_ref, created_at, updated_at)
    VALUES ($1, 'university', $2, lower($2), NULL, 'active', $3, $3, clock_timestamp(), clock_timestamp())`, [randomUUID(), name, "0".repeat(64)]);
  const before = await snapshot();
  const notFound = await call(`/no-such-page-${TAG}`, null);
  for (const [as, label] of [["coadmin", "a company admin"], [candidate, "a candidate"]] as const) {
    const res = await call("/reference-data/submissions", as);
    assert.deepEqual([res.status, res.html === notFound.html], [404, true], `${label}: the unknown-path 404`);
    assert.equal((await call("/reference-data/submissions/preview", as, new URLSearchParams({ decision: "approved", id }))).status, 404, `${label}: preview refused`);
  }
  assert.equal((await call("/reference-data/submissions/preview", staff, new URLSearchParams({ decision: "maybe", id }))).status, 400, "a bad decision: refused");
  assert.equal((await call("/reference-data/submissions/preview", staff, new URLSearchParams({ decision: "approved", id: randomUUID() }))).status, 404, "an unknown suggestion: refused");
  const review = await call("/reference-data/submissions/preview", staff, new URLSearchParams({ decision: "approved", id }));
  const [payload, signature] = confirmForm(review.html).get("intent")!.split(".");
  const flipped = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload!, "base64url").toString("utf8")), decision: "rejected" })).toString("base64url");
  assert.equal((await call("/reference-data/submissions/confirm", staff, new URLSearchParams({ intent: `${flipped}.${signature}` }))).status, 400, "a changed review: refused");
  const listed = await call("/reference-data/submissions/confirm", staff, confirmForm(review.html));
  assert.deepEqual([listed.status, listed.html.includes("The catalogue already has an entry with that name.")], [409, true], "a name already listed: refused and named");
  assert.deepEqual(changed(before, await snapshot()), [COUNTER], "refusals: only the request counter changes");
  assert.equal((await suggestions(name))[0]?.status, "pending", "refusals: the suggestion still waits");
  const noKey = await gateway(t, false);
  const page = await noKey("/reference-data/submissions", staff);
  assert.ok(page.html.includes(name), "no key: the queue still lists it");
  assert.deepEqual(forms(page.html, "/reference-data/submissions/preview"), [], "no key: no decision forms");
  assert.equal((await noKey("/reference-data/submissions/preview", staff, new URLSearchParams({ decision: "rejected", id }))).status, 503, "no key: preview answers 503");
});
