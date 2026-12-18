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

// Synthetic acceptance evidence for A-07: the reference data index page (/reference-data), paging a catalogue past 50
// entries, a gateway started without the safe-write signing key, and the 503 page when the catalogue or the operator
// check can't be read. It is not release verification: the row stays "built" until the separate release check signs
// it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, and the PostgreSQL catalogue from
// createRuntimeCatalogueFromEnv) runs in a database of its own (helpers/isolated-import-database): created on the
// DATABASE_URL server, proven new and empty, migrated, and dropped afterwards. Every write the suite causes lands in
// that database, including two table renames that make reads fail, each put back before its journey ends; this is not a
// claim about anything else on the server. Each journey uses its own operators and entries, so each passes alone.

const URL = process.env.DATABASE_URL ?? "";
const OPERATOR = DEFAULT_OPERATOR_ORG_IDS[0]!;
const ORIGIN = "https://studenthub-reference-data.test.invalid";
const KEY = Buffer.alloc(32, 23).toString("base64");
const TAG = `ridx${randomUUID().slice(0, 6)}`;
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
  // A mutation harness names each child run (REFIDX_RUN), so its cleanup finds this run's database and no other.
  const run = process.env.REFIDX_RUN;
  if (run !== undefined && !/^r[0-9a-f]{10}$/.test(run)) throw Error("REFIDX_RUN is not a harness run token");
  db = await isolatedImportDatabase(URL, run ?? "refidx", (drop) => { cleanups.push(drop); }, "refdata_acceptance_");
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

const ALL = {
  country: "Countries", currency: "Currencies", bank: "Banks", tag: "Tags", brand: "Brands", mall: "Malls",
  university: "Universities", major: "Majors", degree: "Degrees", "degree-group": "Degree groups", area: "Areas",
} as const;
const UNAVAILABLE = "Reference data is unavailable right now.";
/** A catalogue entry written straight into the suite's own database (a fixture, not through a page). */
async function seed(type: string, name: string, code: string | null = null): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO catalogue_items (id, catalogue_type, name, normalized_name, code, status, created_by_ref, updated_by_ref, created_at, updated_at)
    VALUES ($1, $2, $3, lower($3), $4, 'active', $5, $5, clock_timestamp(), clock_timestamp())`, [id, type, name, code, "0".repeat(64)]);
  return id;
}
/** Run `work` with a table of the suite's own database renamed away, so reads of it fail; the name is put back after. */
async function without<T>(table: string, work: () => Promise<T>): Promise<T> {
  await pool.query(`ALTER TABLE ${table} RENAME TO ${table}_away`);
  try { return await work(); } finally { await pool.query(`ALTER TABLE ${table}_away RENAME TO ${table}`); }
}
function unavailable(res: { status: number; html: string }, which: string): void {
  assert.equal(res.status, 503, `${which}: status`);
  assert.ok(res.html.includes(UNAVAILABLE), `${which}: the unavailable page`);
}

test("REFIDX_ACCEPT_INDEX operator staff see the index linking all eleven catalogues in order; a query, a signed-out caller, a company admin and a person with no role are refused; nothing is written", async (t) => {
  const call = await gateway(t);
  const { writer } = await operators("index");
  const before = await snapshot();
  const index = await call("/reference-data", writer);
  assert.equal(index.status, 200, "operator: status");
  const links = [...index.html.matchAll(/<li><a href="\/reference-data\/([a-z-]+)">([^<]+)<\/a><\/li>/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(links, Object.entries(ALL), "operator: one link per catalogue, in order, with its name");
  assert.equal((await call("/reference-data?x=1", writer)).status, 400, "a query: status");
  const signedOut = await call("/reference-data", null);
  assert.equal(signedOut.status, 401, "signed out: status");
  const notFound = await call(`/no-such-page-${TAG}`, null);
  for (const persona of ["coadmin", "nobody"] as const) {
    const res = await call("/reference-data", persona);
    assert.deepEqual([res.status, res.html === notFound.html], [404, true], `${persona}: the unknown-path 404`);
  }
  assert.deepEqual(changed(before, await snapshot()), [], "the index and its refusals write nothing");
});

test("REFIDX_ACCEPT_PAGING a catalogue with 51 entries lists 50 in name order with a next page link; the next page lists the last one and no link; a forged cursor is refused", async (t) => {
  const call = await gateway(t);
  const { writer } = await operators("paging");
  const names = Array.from({ length: 51 }, (_, i) => `Paging area ${TAG} ${String(i).padStart(3, "0")}`);
  for (const name of [...names].reverse()) await seed("area", name);
  const rowsOf = (html: string) => [...html.matchAll(/<tr><th scope="row"><a href="\/reference-data\/area\/[0-9a-f-]+">([^<]+)<\/a><\/th>/g)].map((m) => m[1]);
  const first = await call("/reference-data/area", writer);
  assert.equal(first.status, 200, "page 1: status");
  assert.deepEqual(rowsOf(first.html), names.slice(0, 50), "page 1: the first 50 by name");
  const next = /<p><a href="(\/reference-data\/area\?cursor=[^"]+)">Next page<\/a><\/p>/.exec(first.html);
  assert.ok(next, "page 1: a next page link");
  const second = await call(unescape(next[1]!), writer);
  assert.equal(second.status, 200, "page 2: status");
  assert.deepEqual(rowsOf(second.html), names.slice(50), "page 2: the 51st entry only");
  assert.ok(!second.html.includes("Next page"), "page 2: no next page link");
  assert.equal((await call("/reference-data/area?cursor=not-a-cursor", writer)).status, 400, "a forged cursor: status");
});

test("REFIDX_ACCEPT_NO_KEY without the signing key the list and entry pages show no change forms, and a change answers the 503 page and stores nothing", async (t) => {
  const call = await gateway(t, false);
  const { writer } = await operators("no-key");
  const name = `No key country ${TAG}`;
  const id = await seed("country", name, "NK");
  const list = await call("/reference-data/country", writer);
  assert.equal(list.status, 200, "no key: the list opens");
  assert.ok(list.html.includes(name), "no key: the list shows the entry");
  assert.deepEqual(forms(list.html, "/reference-data/country/preview"), [], "no key: no add form");
  const item = await call(`/reference-data/country/${id}`, writer);
  assert.equal(item.status, 200, "no key: the entry opens");
  assert.deepEqual(forms(item.html, "/reference-data/country/preview"), [], "no key: no change or remove form");
  const before = await snapshot();
  const preview = await call("/reference-data/country/preview", writer, new URLSearchParams({ action: "add", name: `Added ${TAG}`, code: "AD" }));
  unavailable(preview, "no key: preview");
  assert.deepEqual(changed(before, await snapshot()), [COUNTER], "no key: only the request counter changes");
});

test("REFIDX_ACCEPT_UNAVAILABLE when the catalogue can't be read the list and entry pages answer 503; when the operator check can't read grants the index does too; both recover", async (t) => {
  const call = await gateway(t);
  const { writer } = await operators("unavailable");
  const name = `Unavailable brand ${TAG}`;
  const id = await seed("brand", name);
  await without("catalogue_items", async () => {
    unavailable(await call("/reference-data/brand", writer), "catalogue unreadable: list");
    unavailable(await call(`/reference-data/brand/${id}`, writer), "catalogue unreadable: entry");
    assert.equal((await call("/reference-data", writer)).status, 200, "catalogue unreadable: the index still opens");
  });
  await without("grants", async () => {
    unavailable(await call("/reference-data", writer), "grants unreadable: index");
  });
  const list = await call("/reference-data/brand", writer);
  assert.equal(list.status, 200, "readable again: the list opens");
  assert.ok(list.html.includes(name), "readable again: the list shows the entry");
});
