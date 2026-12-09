import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore, runMigrations } from "@studenthub/db";
import { DEFAULT_OPERATOR_ORG_IDS } from "@studenthub/organizations";
import { createRuntimeCatalogueFromEnv } from "../../../apps/gateway/src/catalogue-runtime.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const OPERATOR_ORG = DEFAULT_OPERATOR_ORG_IDS[0]!;
const ORIGIN = "https://studenthub-reference-data.test.invalid";
const HTML = { accept: "text/html" };
let pool: pg.Pool;
let authz: PostgresAuthzStore;
let rootAdmin: string;

before(async () => {
  if (!DATABASE_URL) throw new Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: DATABASE_URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  const held = await pool.query<{ principal_id: string; scope: string }>(
    "SELECT principal_id,scope FROM grants WHERE org_id=$1 AND role='admin' ORDER BY principal_id LIMIT 1", [OPERATOR_ORG],
  );
  if (held.rows[0] && held.rows[0].scope !== "subtree") {
    throw new Error(`The root admin grant slot has scope ${held.rows[0].scope}; expected subtree`);
  }
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES($1,'StudentHub',NULL) ON CONFLICT (id) DO NOTHING", [OPERATOR_ORG]);
  rootAdmin = held.rows[0]?.principal_id ?? await principal("root-admin", "Root Admin", [
    { orgId: OPERATOR_ORG, role: "admin", scope: "subtree" },
  ]);
});

after(async () => { await pool.end(); });

type Grant = { orgId: string; role: "admin" | "staff"; scope: "self" | "subtree" };
type Stored = {
  id: string; catalogue_type: string; name: string; normalized_name: string; code: string | null; status: string;
  created_by_ref: string; updated_by_ref: string; created_at: Date; updated_at: Date; deleted_at: Date | null;
};

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const suffix = () => randomUUID();
const entry = (prefix: string) => ({ name: `Refdata accept ${prefix} ${suffix()}`, code: `ra-${randomUUID().replaceAll("-", "").slice(0, 8)}` });

async function principal(prefix: string, displayName: string, grants: Grant[] = []): Promise<string> {
  const id = `refdata-${prefix}-${suffix()}`;
  await authz.registerPrincipal(createPrincipal({ id, displayName, email: `${id}@example.invalid`, pbuuids: [] }));
  if (grants.length) await authz.grantMany(id, grants);
  return id;
}

async function company(prefix: string) {
  const id = `refdata-${prefix}-${suffix()}`;
  await authz.upsertOrganization(createOrganization({ id, name: `Synthetic ${prefix} ${suffix()}`, parentOrgId: OPERATOR_ORG }));
  return id;
}

async function rows(ids: string[] = [], names: string[] = []): Promise<Stored[]> {
  if (!ids.length && !names.length) return [];
  return (await pool.query<Stored>(
    `SELECT id,catalogue_type,name,normalized_name,code,status,created_by_ref,updated_by_ref,created_at,updated_at,deleted_at
       FROM catalogue_items WHERE catalogue_type='tag' AND (id=ANY($1::uuid[]) OR name=ANY($2::text[])) ORDER BY id`, [ids, names],
  )).rows;
}

function hidden(page: string): URLSearchParams {
  const values = new URLSearchParams();
  for (const match of page.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) {
    values.set(match[1]!, match[2]!.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"));
  }
  return values;
}

function actionForm(page: string, action: "change" | "remove"): URLSearchParams {
  const forms = [...page.matchAll(/<form method="post" action="\/reference-data\/tag\/preview">([\s\S]*?)<\/form>/g)].map((match) => hidden(match[0]));
  const found = forms.find((form) => form.get("action") === action);
  assert.ok(found, `expected the rendered ${action} form`);
  return found;
}

async function browser(t: TestContext, people: string[]) {
  const sessions = new PostgresLoginStore({ connectionString: DATABASE_URL });
  const cookies = new Map<string, string>();
  for (const personId of people) {
    const sessionId = randomUUID().replaceAll("-", "").padEnd(43, "x");
    await sessions.sessions.put({ id: sessionId, personId });
    cookies.set(personId, `__Host-studenthub_session=${sessionId}`);
  }
  await sessions.close();
  const runtime = createRuntimeLoginFromEnv({
    DATABASE_URL, OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic-reference-data",
    OIDC_CLIENT_SECRET: "synthetic-unused", OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`,
    OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize", OIDC_TOKEN_URL: "https://identity.test.invalid/token",
    OIDC_JWKS_URL: "https://identity.test.invalid/jwks", LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/reference-data/tag`,
    SAFE_WRITE_SIGNING_KEY: Buffer.alloc(32, 9).toString("base64"),
  });
  const catalogue = createRuntimeCatalogueFromEnv({ DATABASE_URL });
  assert.ok(runtime); assert.ok(catalogue);
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application, undefined, undefined, undefined, catalogue.service);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await catalogue.close(); await runtime.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (personId: string | undefined, path: string) => fetch(base + path, { headers: { ...HTML, ...(personId ? { cookie: cookies.get(personId)! } : {}) } });
  const post = (personId: string | undefined, path: string, body: URLSearchParams, headers: Record<string, string> = {}) => fetch(base + path, {
    method: "POST", redirect: "manual", headers: { ...HTML, origin: ORIGIN, "sec-fetch-site": "same-origin",
      "content-type": "application/x-www-form-urlencoded", ...(personId ? { cookie: cookies.get(personId)! } : {}), ...headers }, body,
  });
  return { get, post };
}

async function previewAdd(http: Awaited<ReturnType<typeof browser>>, person: string | undefined, value: { name: string; code: string }) {
  return http.post(person, "/reference-data/tag/preview", new URLSearchParams({ action: "add", ...value }));
}

async function add(http: Awaited<ReturnType<typeof browser>>, person: string, value = entry("add")) {
  const preview = await previewAdd(http, person, value);
  assert.equal(preview.status, 200);
  const confirm = await http.post(person, "/reference-data/tag/confirm", hidden(await preview.text()));
  assert.equal(confirm.status, 303);
  const found = await rows([], [value.name]);
  const active = found.filter((row) => row.status === "active");
  assert.equal(active.length, 1);
  return { value, row: active[0]! };
}

async function assertRefused(response: Response, status: number, text: RegExp) {
  const page = await response.text();
  assert.equal(response.status, status); assert.match(page, text);
}

test("REFDATA_ACCEPT_ADD_PREVIEW_STORES_NOTHING real review derives values without storing them", async (t) => {
  const http = await browser(t, [rootAdmin]);
  const list = await http.get(rootAdmin, "/reference-data/tag");
  const listPage = await list.text();
  assert.equal(list.status, 200); assert.match(listPage, /<h1>Tags<\/h1>/); assert.match(listPage, /action="\/reference-data\/tag\/preview"/);
  assert.match(listPage, /value="add"/); assert.match(listPage, /Review new entry/);
  const value = entry("preview");
  const before = await rows([], [value.name]);
  const preview = await previewAdd(http, rootAdmin, value);
  const page = await preview.text();
  assert.equal(preview.status, 200); assert.match(page, /<h1>Review the change<\/h1>/); assert.match(page, /Add this entry to Tags\./);
  assert.match(page, new RegExp(`<th scope="row">Name</th><td>—</td><td>${value.name}</td>`));
  assert.match(page, new RegExp(`<th scope="row">Code</th><td>—</td><td>${value.code.toUpperCase()}</td>`));
  assert.deepEqual([...hidden(page).keys()], ["intent"]); assert.deepEqual(await rows([], [value.name]), before);
});

test("REFDATA_ACCEPT_ADD_CONFIRM_ONCE rendered intent commits once and duplicate active names are refused", async (t) => {
  const http = await browser(t, [rootAdmin]); const value = entry("confirm");
  const preview = await previewAdd(http, rootAdmin, value); const intent = hidden(await preview.text());
  assert.deepEqual([...intent.keys()], ["intent"]);
  const confirm = await http.post(rootAdmin, "/reference-data/tag/confirm", intent);
  assert.equal(confirm.status, 303); assert.equal(confirm.headers.get("location"), "/reference-data/tag");
  const stored = await rows([], [value.name]); assert.equal(stored.length, 1); const row = stored[0]!;
  assert.equal(row.catalogue_type, "tag"); assert.equal(row.code, value.code.toUpperCase()); assert.equal(row.normalized_name, value.name.toLowerCase());
  assert.equal(row.status, "active"); assert.equal(row.deleted_at, null); assert.equal(row.created_by_ref, hash(rootAdmin)); assert.equal(row.updated_by_ref, hash(rootAdmin));
  const detail = await http.get(rootAdmin, `/reference-data/tag/${row.id}`); const detailPage = await detail.text();
  assert.equal(detail.status, 200); assert.match(detailPage, new RegExp(`<h1>${value.name}</h1>`)); assert.match(detailPage, /<dt>Code<\/dt>/);
  assert.match(detailPage, /<dt>State<\/dt><dd>Active<\/dd>/); assert.match(detailPage, /Review change/); assert.match(detailPage, /Review removal/);
  let path = "/reference-data/tag", seen = 0;
  do { const response = await http.get(rootAdmin, path); const page = await response.text(); seen += (page.match(new RegExp(`>${value.name}<`, "g")) ?? []).length;
    const next = /href="([^"]+)">Next page<\/a>/.exec(page)?.[1]; path = next?.replaceAll("&amp;", "&") ?? ""; } while (path);
  assert.equal(seen, 1);
  const beforeReplay = await rows([row.id]); const replay = await http.post(rootAdmin, "/reference-data/tag/confirm", intent);
  assert.equal(replay.status, 303); assert.deepEqual(await rows([row.id]), beforeReplay);
  const duplicate = { name: value.name.toUpperCase(), code: entry("duplicate").code };
  const duplicatePreview = await previewAdd(http, rootAdmin, duplicate);
  const duplicateConfirm = await http.post(rootAdmin, "/reference-data/tag/confirm", hidden(await duplicatePreview.text()));
  await assertRefused(duplicateConfirm, 409, /Tags already has an entry with that name\./); assert.deepEqual(await rows([], [duplicate.name]), []);
});

test("REFDATA_ACCEPT_CHANGE_REMOVE operator staff changes and softly removes its own fixture", async (t) => {
  const staff = await principal("change-staff", "Synthetic Staff", [{ orgId: OPERATOR_ORG, role: "staff", scope: "self" }]);
  const http = await browser(t, [rootAdmin, staff]); const created = await add(http, rootAdmin, entry("change-original"));
  const detail = await http.get(staff, `/reference-data/tag/${created.row.id}`); const detailPage = await detail.text();
  const change = entry("changed"); const changeForm = actionForm(detailPage, "change"); changeForm.set("name", change.name); changeForm.set("code", change.code);
  const review = await http.post(staff, "/reference-data/tag/preview", changeForm); const reviewPage = await review.text();
  assert.equal(review.status, 200); assert.match(reviewPage, /Change this entry in Tags\./); assert.match(reviewPage, /<th>Now<\/th><th>After<\/th>/);
  assert.match(reviewPage, new RegExp(created.value.name)); assert.match(reviewPage, new RegExp(change.name));
  const confirmed = await http.post(staff, "/reference-data/tag/confirm", hidden(reviewPage));
  assert.equal(confirmed.status, 303); assert.equal(confirmed.headers.get("location"), `/reference-data/tag/${created.row.id}`);
  let current = (await rows([created.row.id]))[0]!; assert.equal(current.name, change.name); assert.equal(current.code, change.code.toUpperCase());
  assert.ok(current.updated_at > created.row.updated_at); assert.equal(current.updated_by_ref, hash(staff)); assert.equal(current.created_by_ref, created.row.created_by_ref);
  const changedPage = await (await http.get(staff, `/reference-data/tag/${current.id}`)).text();
  const removeForm = actionForm(changedPage, "remove");
  const removeReview = await http.post(staff, "/reference-data/tag/preview", removeForm); const removePage = await removeReview.text();
  assert.equal(removeReview.status, 200); assert.match(removePage, new RegExp(`Remove <strong>${change.name}</strong> \\(code ${change.code.toUpperCase()}\\) from Tags\\.`));
  const countBefore = (await rows([current.id])).length; const removed = await http.post(staff, "/reference-data/tag/confirm", hidden(removePage));
  assert.equal(removed.status, 303); assert.equal(removed.headers.get("location"), "/reference-data/tag"); current = (await rows([current.id]))[0]!;
  assert.equal(current.status, "deleted"); assert.ok(current.deleted_at); assert.equal((await rows([current.id])).length, countBefore);
  const removedDetail = await http.get(staff, `/reference-data/tag/${current.id}`); const removedPage = await removedDetail.text();
  assert.equal(removedDetail.status, 200); assert.match(removedPage, /<dt>State<\/dt><dd>Removed<\/dd>/); assert.doesNotMatch(removedPage, /Review change|Review removal/);
  await assertRefused(await http.post(staff, "/reference-data/tag/preview", new URLSearchParams({ action: "change", id: current.id, name: entry("nope").name, code: "NOPE" })), 404, /We can’t find that page\./);
  const replacement = await add(http, staff, { name: change.name, code: entry("replacement").code }); assert.notEqual(replacement.row.id, current.id);
});

test("REFDATA_ACCEPT_DENIED scope, identity, session and sign-in boundaries store nothing", async (t) => {
  const companyId = await company("denied-company");
  const companyAdmin = await principal("denied-admin", "Company Admin", [{ orgId: companyId, role: "admin", scope: "subtree" }]);
  const ungranted = await principal("denied-none", "No Grant");
  const operatorStaff = await principal("denied-staff", "Other Staff", [{ orgId: OPERATOR_ORG, role: "staff", scope: "self" }]);
  const http = await browser(t, [rootAdmin, companyAdmin, ungranted, operatorStaff]); const secondRootSession = await browser(t, [rootAdmin]);
  const value = entry("denied"); const rootReview = await previewAdd(http, rootAdmin, value); const intent = hidden(await rootReview.text());
  const own = () => rows([], [value.name]);
  for (const denied of [companyAdmin, ungranted]) {
    for (const request of [() => http.get(denied, "/reference-data/tag"), () => previewAdd(http, denied, value), () => http.post(denied, "/reference-data/tag/confirm", intent)]) {
      const beforeState = await own(); await assertRefused(await request(), 404, /We can’t find that page\./); assert.deepEqual(await own(), beforeState);
    }
  }
  for (const request of [() => http.post(operatorStaff, "/reference-data/tag/confirm", intent), () => secondRootSession.post(rootAdmin, "/reference-data/tag/confirm", intent)]) {
    const beforeState = await own(); await assertRefused(await request(), 400, /This review has expired or was not made by you here\. Review the change again\./); assert.deepEqual(await own(), beforeState);
  }
  for (const request of [() => http.get(undefined, "/reference-data/tag"), () => previewAdd(http, undefined, value), () => http.post(undefined, "/reference-data/tag/confirm", intent)]) {
    const beforeState = await own(); await assertRefused(await request(), 401, /Let’s get you signed in\./); assert.deepEqual(await own(), beforeState);
  }
  const allowed = await http.post(rootAdmin, "/reference-data/tag/confirm", intent); assert.equal(allowed.status, 303); assert.equal((await own()).length, 1);
});

test("REFDATA_ACCEPT_STALE sequential and concurrent stale reviews cannot overwrite the winner", async (t) => {
  const http = await browser(t, [rootAdmin]); const first = await add(http, rootAdmin, entry("stale-one"));
  const change = (value: { name: string; code: string }) => new URLSearchParams({ action: "change", id: first.row.id, ...value });
  const a = await http.post(rootAdmin, "/reference-data/tag/preview", change(entry("stale-a")));
  const b = await http.post(rootAdmin, "/reference-data/tag/preview", change(entry("stale-b")));
  assert.equal((await http.post(rootAdmin, "/reference-data/tag/confirm", hidden(await a.text()))).status, 303);
  let beforeState = await rows([first.row.id]); const stale = await http.post(rootAdmin, "/reference-data/tag/confirm", hidden(await b.text()));
  await assertRefused(stale, 409, /The entry changed while you were reviewing\. Look at it again before you change it\./); assert.deepEqual(await rows([first.row.id]), beforeState);
  const detail = await (await http.get(rootAdmin, `/reference-data/tag/${first.row.id}`)).text();
  const remove = actionForm(detail, "remove");
  const removeReview = await http.post(rootAdmin, "/reference-data/tag/preview", remove);
  const newest = entry("stale-newest"); const updateReview = await http.post(rootAdmin, "/reference-data/tag/preview", change(newest));
  assert.equal((await http.post(rootAdmin, "/reference-data/tag/confirm", hidden(await updateReview.text()))).status, 303);
  beforeState = await rows([first.row.id]); const staleRemove = await http.post(rootAdmin, "/reference-data/tag/confirm", hidden(await removeReview.text()));
  await assertRefused(staleRemove, 409, /The entry changed while you were reviewing/); assert.deepEqual(await rows([first.row.id]), beforeState);
  const second = await add(http, rootAdmin, entry("concurrent")); const left = entry("concurrent-left"), right = entry("concurrent-right");
  const review = async (value: typeof left) => hidden(await (await http.post(rootAdmin, "/reference-data/tag/preview", new URLSearchParams({ action: "change", id: second.row.id, ...value }))).text());
  const [leftIntent, rightIntent] = await Promise.all([review(left), review(right)]);
  const results = await Promise.all([http.post(rootAdmin, "/reference-data/tag/confirm", leftIntent), http.post(rootAdmin, "/reference-data/tag/confirm", rightIntent)]);
  assert.deepEqual(results.map((result) => result.status).sort(), [303, 409]);
  const winner = results[0]!.status === 303 ? left : right; assert.equal((await rows([second.row.id]))[0]!.name, winner.name);
  await assertRefused(results.find((result) => result.status === 409)!, 409, /Nothing was changed[\s\S]*The entry changed while you were reviewing/);
});

test("REFDATA_ACCEPT_ORIGIN foreign origins and cross-site posts are refused without storage", async (t) => {
  const http = await browser(t, [rootAdmin]); const value = entry("origin");
  const validReview = await previewAdd(http, rootAdmin, value); const intent = hidden(await validReview.text());
  const attempts = [
    () => http.post(rootAdmin, "/reference-data/tag/preview", new URLSearchParams({ action: "add", ...value }), { origin: "https://foreign.test.invalid" }),
    () => http.post(rootAdmin, "/reference-data/tag/confirm", intent, { origin: "https://foreign.test.invalid" }),
    () => http.post(rootAdmin, "/reference-data/tag/preview", new URLSearchParams({ action: "add", ...value }), { "sec-fetch-site": "cross-site" }),
    () => http.post(rootAdmin, "/reference-data/tag/confirm", intent, { "sec-fetch-site": "cross-site" }),
  ];
  for (const attempt of attempts) { const beforeState = await rows([], [value.name]);
    await assertRefused(await attempt(), 403, /Nothing was changed[\s\S]*Reference data must be changed from StudentHub itself\./);
    assert.deepEqual(await rows([], [value.name]), beforeState); }
});
