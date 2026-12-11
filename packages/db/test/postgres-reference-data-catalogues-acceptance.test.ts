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
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for A-07 (`/reference-data/:catalogue`) on the ten catalogues the older tag suite
// (postgres-reference-data-acceptance.test.ts) does not open: country, currency, bank, brand, mall, university, major,
// degree, degree-group and area. It is not release verification: the row stays "built" until the separate release check
// signs it off.
//
// Each catalogue is driven through the real gateway (createGatewayServer over createRuntimeLoginFromEnv with
// SAFE_WRITE_SIGNING_KEY, and the PostgreSQL catalogue from createRuntimeCatalogueFromEnv). Every form posted is read
// from the page before it: the list's add form, the review's confirm form, the entry page's change and remove forms. The
// suite runs in a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server, proven new
// and empty, migrated, used by every fixture write, the login store, the catalogue and the gateway, and dropped afterwards.
// Each journey writes only entries it names itself, so each journey also passes alone.

const URL = process.env.DATABASE_URL ?? "";
const OPERATOR = DEFAULT_OPERATOR_ORG_IDS[0]!;
const ORIGIN = "https://studenthub-reference-data.test.invalid";
const KEY = Buffer.alloc(32, 23).toString("base64");
const TAG = `rcat${randomUUID().slice(0, 6)}`;
/** The ten catalogues this suite opens, with the label each page names it by. */
const CATALOGUES = {
  country: "Countries", currency: "Currencies", bank: "Banks", brand: "Brands", mall: "Malls",
  university: "Universities", major: "Majors", degree: "Degrees", "degree-group": "Degree groups", area: "Areas",
} as const;
type Catalogue = keyof typeof CATALOGUES;
const TYPES = Object.keys(CATALOGUES) as Catalogue[];
/** The abuse gate counts each signed-in POST per person (A8). A refused or reviewed request touches only that table. */
const COUNTER = "public.person_request_counts";
const ITEMS = "public.catalogue_items";

type Persona = "coadmin" | "nobody";
let db: IsolatedImportDatabase | undefined;
/** Teardown steps, each registered the moment its resource exists; run last-first, every one even if another fails. */
const cleanups: (() => Promise<unknown>)[] = [];
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore;
const who = {} as Record<Persona, string>;
const sessions = {} as Record<string, string>;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
const entry = (label: string) => ({ name: `${label} ${TAG} ${randomUUID().slice(0, 8)}`, code: `rc-${randomUUID().replaceAll("-", "").slice(0, 8)}` });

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

type Stored = { id: string; catalogue_type: string; name: string; normalized_name: string; code: string | null; status: string; created_by_ref: string; updated_by_ref: string; deleted: boolean };
/** Every stored row with this name, in any catalogue. */
async function stored(name: string): Promise<Stored[]> {
  return (await pool.query<Stored>(`SELECT id::text, catalogue_type, name, normalized_name, code, status, created_by_ref, updated_by_ref, deleted_at IS NOT NULL AS deleted
    FROM catalogue_items WHERE name = $1 ORDER BY catalogue_type, id`, [name])).rows;
}

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(URL, "refcat", (drop) => { cleanups.push(drop); }, "refdata_acceptance_");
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
  for (const persona of ["coadmin", "nobody"] as const) {
    who[persona] = `${TAG}-${persona}-${randomUUID()}`;
    await authz.registerPrincipal(createPrincipal({ id: who[persona], pbuuids: [], displayName: `${persona} ${TAG}`, email: `${persona}.${TAG}@example.invalid` }));
    sessions[persona] = token();
    await logins.sessions.put({ id: sessions[persona], personId: who[persona] });
  }
  await authz.grantMany(who.coadmin, [{ orgId: company, role: "admin", scope: "subtree" }]);
});
/**
 * Two operator staff members of this journey's own, both catalogue writers: the gateway allows one person 120 signed-in
 * writes per 10 minutes, so journeys that shared one writer would trip that limit when run together (and the operator
 * has room for one root admin only).
 */
async function operators(label: string): Promise<{ writer: string; editor: string }> {
  const out = {} as { writer: string; editor: string };
  for (const [key, role, scope] of [["writer", "staff", "subtree"], ["editor", "staff", "self"]] as const) {
    const id = `${TAG}-${label}-${key}-${randomUUID()}`;
    await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `${label} ${key} ${TAG}`, email: `${label}.${key}.${TAG}@example.invalid` }));
    await authz.grantMany(id, [{ orgId: OPERATOR, role, scope }]);
    sessions[id] = token();
    await logins.sessions.put({ id: sessions[id]!, personId: id });
    out[key] = id;
  }
  return out;
}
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
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/reference-data`, SAFE_WRITE_SIGNING_KEY: KEY,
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
function previewForm(page: string, type: string, action: "add" | "change" | "remove"): URLSearchParams {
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

/** Adds an entry from the list page's form as `as`; returns its stored row. */
async function add(call: Call, type: Catalogue, value: { name: string; code: string }, as: string) {
  const list = await call(`/reference-data/${type}`, as);
  assert.equal(list.status, 200);
  const form = previewForm(list.html, type, "add");
  form.set("name", value.name); form.set("code", value.code);
  const review = await call(`/reference-data/${type}/preview`, as, form);
  assert.equal(review.status, 200);
  const confirmed = await call(`/reference-data/${type}/confirm`, as, confirmForm(review.html, type));
  assert.deepEqual([confirmed.status, confirmed.location], [303, `/reference-data/${type}`]);
  const rows = (await stored(value.name)).filter((row) => row.catalogue_type === type);
  assert.equal(rows.length, 1, `one ${type} entry with that name`);
  return rows[0]!;
}

test("REFCAT_ACCEPT_EACH_CATALOGUE every other catalogue adds, changes and softly removes an entry from its own rendered forms, and only the catalogue table and the request counter change", async (t) => {
  const call = await gateway(t);
  const { writer, editor } = await operators("each");
  const index = await call("/reference-data", writer);
  assert.equal(index.status, 200);
  for (const type of TYPES) assert.ok(index.html.includes(`<li><a href="/reference-data/${type}">${CATALOGUES[type]}</a></li>`), `the index links ${type}`);

  for (const type of TYPES) {
    const label = CATALOGUES[type];
    // Add, as one operator writer, from the list page's form.
    const list = await call(`/reference-data/${type}`, writer);
    assert.equal(list.status, 200, `${type}: the list page`);
    assert.ok(list.html.includes(`<h1>${label}</h1>`), `${type}: the list page names the catalogue`);
    const value = entry(`Added ${type}`);
    const addForm = previewForm(list.html, type, "add");
    addForm.set("name", value.name); addForm.set("code", value.code);
    const beforeReview = await snapshot();
    const review = await call(`/reference-data/${type}/preview`, writer, addForm);
    assert.equal(review.status, 200, `${type}: the add review`);
    assert.ok(review.html.includes(`<p>Add this entry to ${label}.</p>`), `${type}: the review names the catalogue`);
    assert.ok(review.html.includes(value.code.toUpperCase()), `${type}: the review shows the normalized code`);
    assert.deepEqual(changed(beforeReview, await snapshot()), [COUNTER], `${type}: a review stores nothing`);
    const beforeAdd = await snapshot();
    const added = await call(`/reference-data/${type}/confirm`, writer, confirmForm(review.html, type));
    assert.deepEqual([added.status, added.location], [303, `/reference-data/${type}`], `${type}: the add confirm`);
    assert.deepEqual(changed(beforeAdd, await snapshot()), [ITEMS, COUNTER].sort(), `${type}: only the catalogue table and the request counter change`);
    const [row] = await stored(value.name);
    assert.deepEqual(row && { ...row, id: "" }, { id: "", catalogue_type: type, name: value.name, normalized_name: value.name.toLowerCase(), code: value.code.toUpperCase(),
      status: "active", created_by_ref: hash(writer), updated_by_ref: hash(writer), deleted: false }, `${type}: the stored entry`);
    const listed = await call(`/reference-data/${type}`, writer);
    assert.ok(listed.html.includes(`<th scope="row"><a href="/reference-data/${type}/${row!.id}">${value.name}</a></th><td>${value.code.toUpperCase()}</td>`), `${type}: the list shows the entry`);

    // The same name again in the same catalogue is refused at confirm, and nothing is stored.
    const again = previewForm(listed.html, type, "add");
    again.set("name", value.name); again.set("code", entry("again").code);
    const againReview = await call(`/reference-data/${type}/preview`, writer, again);
    const beforeDuplicate = await snapshot();
    const duplicate = await call(`/reference-data/${type}/confirm`, writer, confirmForm(againReview.html, type));
    assert.equal(duplicate.status, 409, `${type}: a second entry with the same name`);
    assert.ok(duplicate.html.includes(`${label} already has an entry with that name.`), `${type}: names the catalogue in the refusal`);
    assert.deepEqual(changed(beforeDuplicate, await snapshot()), [COUNTER], `${type}: the duplicate stores nothing`);

    // Change, as a second operator writer, from the entry page's form.
    const detail = await call(`/reference-data/${type}/${row!.id}`, editor);
    assert.equal(detail.status, 200, `${type}: the entry page`);
    assert.ok(detail.html.includes(`<a href="/reference-data/${type}">Back to ${label}</a>`), `${type}: the entry page links back to its catalogue`);
    const renamed = entry(`Changed ${type}`);
    const changeForm = previewForm(detail.html, type, "change");
    assert.equal(changeForm.get("id"), row!.id);
    changeForm.set("name", renamed.name); changeForm.set("code", renamed.code);
    const changeReview = await call(`/reference-data/${type}/preview`, editor, changeForm);
    assert.ok(changeReview.html.includes(`<p>Change this entry in ${label}.</p>`), `${type}: the change review`);
    const beforeChange = await snapshot();
    const changedEntry = await call(`/reference-data/${type}/confirm`, editor, confirmForm(changeReview.html, type));
    assert.deepEqual([changedEntry.status, changedEntry.location], [303, `/reference-data/${type}/${row!.id}`], `${type}: the change confirm`);
    assert.deepEqual(changed(beforeChange, await snapshot()), [ITEMS, COUNTER].sort(), `${type}: a change touches only the catalogue table and the request counter`);
    const [after] = await stored(renamed.name);
    assert.deepEqual(after && { ...after }, { ...row!, name: renamed.name, normalized_name: renamed.name.toLowerCase(), code: renamed.code.toUpperCase(), updated_by_ref: hash(editor) },
      `${type}: the same entry, renamed by the second writer, still created by the first`);
    assert.deepEqual(await stored(value.name), [], `${type}: the old name is gone`);

    // Remove, as that second writer, from the entry page's form: a soft removal.
    const changedPage = await call(`/reference-data/${type}/${row!.id}`, editor);
    const removeReview = await call(`/reference-data/${type}/preview`, editor, previewForm(changedPage.html, type, "remove"));
    assert.ok(removeReview.html.includes(`Remove <strong>${renamed.name}</strong>`) && removeReview.html.includes(`from ${label}.`), `${type}: the removal review`);
    const beforeRemove = await snapshot();
    const removed = await call(`/reference-data/${type}/confirm`, editor, confirmForm(removeReview.html, type));
    assert.deepEqual([removed.status, removed.location], [303, `/reference-data/${type}`], `${type}: the removal confirm`);
    assert.deepEqual(changed(beforeRemove, await snapshot()), [ITEMS, COUNTER].sort(), `${type}: a removal touches only the catalogue table and the request counter`);
    assert.deepEqual(await stored(renamed.name), [{ ...after!, status: "deleted", deleted: true }], `${type}: the row stays, removed`);
    const gonePage = await call(`/reference-data/${type}/${row!.id}`, editor);
    assert.ok(gonePage.html.includes("<dt>State</dt><dd>Removed</dd>"), `${type}: the entry page says it was removed`);
    assert.equal(forms(gonePage.html, `/reference-data/${type}/preview`).length, 0, `${type}: a removed entry offers no change or removal`);
    assert.ok(!(await call(`/reference-data/${type}`, editor)).html.includes(renamed.name), `${type}: the list no longer shows it`);
  }
});

test("REFCAT_ACCEPT_APART catalogues stay apart: an entry is not found under another catalogue, a review for one catalogue is refused at another, and the same name may live in two catalogues", async (t) => {
  const call = await gateway(t);
  const { writer } = await operators("apart");
  for (const [i, type] of TYPES.entries()) {
    const other = TYPES[(i + 1) % TYPES.length]!;
    const value = entry(`Apart ${type}`);
    const row = await add(call, type, value, writer);
    const before = await snapshot();
    // Under another catalogue the entry is not found: its page, and a change review naming it.
    const elsewhere = await call(`/reference-data/${other}/${row.id}`, writer);
    assert.equal(elsewhere.status, 404, `${type} entry under ${other}: not found`);
    assert.ok(!elsewhere.html.includes(value.name), `${type} entry under ${other}: its name is not shown`);
    const detail = await call(`/reference-data/${type}/${row.id}`, writer);
    const changeForm = previewForm(detail.html, type, "change");
    changeForm.set("name", entry("Moved").name);
    assert.equal((await call(`/reference-data/${other}/preview`, writer, changeForm)).status, 404, `${type} entry: a change review under ${other} is not found`);
    // A review signed for this catalogue is refused at the other one's confirm.
    const review = await call(`/reference-data/${type}/preview`, writer, previewForm(detail.html, type, "remove"));
    const crossed = await call(`/reference-data/${other}/confirm`, writer, confirmForm(review.html, type));
    assert.equal(crossed.status, 400, `a ${type} review confirmed at ${other}`);
    assert.ok(crossed.html.includes("This review has expired or was not made by you here. Review the change again."), `a ${type} review at ${other}: the reason`);
    assert.deepEqual(changed(before, await snapshot()), [COUNTER], `${type} at ${other}: nothing stored`);
    assert.deepEqual(await stored(value.name), [row], `${type}: the entry is untouched`);
    // The same name in the other catalogue is a separate entry.
    const twin = await add(call, other, { name: value.name, code: entry("twin").code }, writer);
    assert.deepEqual((await stored(value.name)).map((x) => x.catalogue_type).sort(), [type, other].sort(), `${type} and ${other} each hold the name once`);
    assert.notEqual(twin.id, row.id);
    // The review signed for this catalogue still applies where it was made.
    const own = await call(`/reference-data/${type}/confirm`, writer, confirmForm(review.html, type));
    assert.equal(own.status, 303, `the ${type} review applies at ${type}`);
    assert.deepEqual((await stored(value.name)).map((x) => [x.catalogue_type, x.status]).sort(), [[other, "active"], [type, "deleted"]].sort(), `only the ${type} entry was removed`);
  }
});

test("REFCAT_ACCEPT_DENIED a company writer, a person with no role, a signed-out request and an unknown session neither see nor change any of these catalogues", async (t) => {
  const call = await gateway(t);
  const { writer, editor } = await operators("denied");
  const notFound = (await call("/reference-data/no-such-catalogue", writer)).html;
  for (const type of TYPES) {
    const row = await add(call, type, entry(`Denied ${type}`), writer);
    const listPage = (await call(`/reference-data/${type}`, writer)).html;
    const detail = (await call(`/reference-data/${type}/${row.id}`, writer)).html;
    const addForm = previewForm(listPage, type, "add");
    addForm.set("name", entry("Denied add").name);
    const review = await call(`/reference-data/${type}/preview`, writer, previewForm(detail, type, "remove"));
    const intent = confirmForm(review.html, type);
    const before = await snapshot();
    for (const as of ["coadmin", "nobody", null, token()] as const) {
      const label = as === null ? "signed out" : as.length > 10 ? "an unknown session" : as;
      const page = await call(`/reference-data/${type}`, as);
      if (as === null || as.length > 10) assert.ok([401, 404].includes(page.status), `${type} list, ${label}: ${page.status}`);
      else assert.deepEqual([page.status, page.html === notFound], [404, true], `${type} list, ${label}: the unknown-path 404`);
      assert.ok(!page.html.includes(row.name), `${type} list, ${label}: no entry shown`);
      const entryPage = await call(`/reference-data/${type}/${row.id}`, as);
      assert.notEqual(entryPage.status, 200, `${type} entry, ${label}`);
      assert.ok(!entryPage.html.includes(row.name), `${type} entry, ${label}: not shown`);
      assert.notEqual((await call(`/reference-data/${type}/preview`, as, addForm)).status, 200, `${type} add review, ${label}`);
      const confirm = await call(`/reference-data/${type}/confirm`, as, intent);
      assert.ok(confirm.status >= 400, `${type} confirm with the writer's review, ${label}: ${confirm.status}`);
    }
    // Another operator writer can't use this writer's review: a review is its maker's own.
    const editorTry = await call(`/reference-data/${type}/confirm`, editor, intent);
    assert.equal(editorTry.status, 400, `${type}: another writer can't use this writer's review`);
    assert.deepEqual(changed(before, await snapshot()).filter((x) => x !== COUNTER), [], `${type}: no refused request stores anything`);
    assert.deepEqual(await stored(row.name), [row], `${type}: the entry is untouched`);
    assert.equal((await call(`/reference-data/${type}/confirm`, writer, intent)).status, 303, `${type}: the writer's own review still applies`);
  }
});
