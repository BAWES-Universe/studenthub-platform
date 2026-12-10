import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { organizationAuditRef, PostgresAuthzStore, PostgresLoginStore, runMigrations } from "@studenthub/db";
import { ORGANIZATION_NOTES_OPERATION } from "@studenthub/db/organizations";
import { DEFAULT_OPERATOR_ORG_IDS } from "@studenthub/organizations";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const OPERATOR_ORG = DEFAULT_OPERATOR_ORG_IDS[0]!;
const ORIGIN = "https://studenthub-company-notes.test.invalid";
const HTML = { accept: "text/html" };
let pool: pg.Pool;
let authz: PostgresAuthzStore;
let rootAdmin: string;

before(async () => {
  if (!DATABASE_URL) throw new Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: DATABASE_URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  const slot = (await pool.query<{ principal_id: string; scope: string }>(
    "SELECT principal_id,scope FROM grants WHERE org_id=$1 AND role='admin' LIMIT 1", [OPERATOR_ORG],
  )).rows[0];
  if (slot && slot.scope !== "subtree") throw new Error(`root admin grant has scope ${slot.scope}; expected subtree`);
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES($1,'StudentHub',NULL) ON CONFLICT (id) DO NOTHING", [OPERATOR_ORG]);
  rootAdmin = slot?.principal_id ?? await principal("root-admin", [{ orgId: OPERATOR_ORG, role: "admin", scope: "subtree" }]);
});

after(async () => {
  if (pool) await pool.end();
});

type Grant = { orgId: string; role: "admin" | "staff" | "org-owner"; scope: "self" | "subtree" };

async function principal(prefix: string, grants: Grant[] = []): Promise<string> {
  const id = `notes-accept-${prefix}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, displayName: `Synthetic ${prefix}`, email: `${id}@example.invalid`, pbuuids: [] }));
  if (grants.length) await authz.grantMany(id, grants);
  return id;
}

async function company(prefix: string): Promise<string> {
  const id = `notes-accept-${prefix}-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id, name: `Synthetic ${prefix}`, parentOrgId: OPERATOR_ORG }));
  return id;
}

const companyAdmin = (prefix: string, orgId: string) => principal(prefix, [{ orgId, role: "admin", scope: "subtree" }]);
const operatorStaff = (prefix: string) => principal(prefix, [{ orgId: OPERATOR_ORG, role: "staff", scope: "subtree" }]);

async function state(orgId: string) {
  const [notes, audit] = await Promise.all([
    pool.query("SELECT id,org_id,author_principal_id,body,receipt_ref,note_type FROM organization_notes WHERE org_id=$1 ORDER BY id", [orgId]),
    pool.query("SELECT request_ref,actor_principal_ref,operation,target_org_refs FROM authorization_mutation_audit WHERE operation=$1 AND target_org_refs=$2::text[] ORDER BY id", [ORGANIZATION_NOTES_OPERATION, [organizationAuditRef(orgId)]]),
  ]);
  return { notes: notes.rows, audit: audit.rows };
}

function unescape(value: string): string {
  return value.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

function renderedForm(page: string, action: string): URLSearchParams {
  const escaped = action.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`<form[^>]*action="${escaped}"[^>]*>([\\s\\S]*?)<\\/form>`).exec(page);
  assert.ok(match, `rendered form ${action}`);
  const values = new URLSearchParams();
  for (const hidden of match[1]!.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) values.set(hidden[1]!, unescape(hidden[2]!));
  return values;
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
    DATABASE_URL, SAFE_WRITE_SIGNING_KEY: Buffer.alloc(32, 17).toString("base64"),
    OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic-company-notes", OIDC_CLIENT_SECRET: "synthetic-unused",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/workspace`,
  });
  assert.ok(runtime);
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await runtime.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (personId: string | undefined, path: string) => fetch(base + path, { headers: { ...HTML, ...(personId ? { cookie: cookies.get(personId)! } : {}) } });
  const post = (personId: string | undefined, path: string, body: URLSearchParams, headers: Record<string, string> = {}) => fetch(base + path, {
    method: "POST", redirect: "manual", body: new URLSearchParams(body),
    headers: { ...HTML, origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded", ...(personId ? { cookie: cookies.get(personId)! } : {}), ...headers },
  });
  return { get, post };
}

type Http = Awaited<ReturnType<typeof browser>>;
const notesPath = (orgId: string) => `/organization/${orgId}/notes`;

async function preview(http: Http, personId: string, orgId: string, field: string, value: string) {
  const path = notesPath(orgId);
  const list = await http.get(personId, path);
  assert.equal(list.status, 200);
  const form = renderedForm(await list.text(), `${path}/preview`);
  form.set("field", field);
  form.set("value", value);
  return http.post(personId, `${path}/preview`, form);
}

async function addForm(http: Http, personId: string, orgId: string, field: string, value: string) {
  const path = notesPath(orgId); const response = await http.get(personId, path); assert.equal(response.status, 200);
  const form = renderedForm(await response.text(), `${path}/preview`); form.set("field", field); form.set("value", value); return form;
}

async function confirmForm(http: Http, personId: string, orgId: string, field: string, value: string) {
  const response = await preview(http, personId, orgId, field, value);
  assert.equal(response.status, 200);
  const page = await response.text();
  return { page, form: renderedForm(page, `${notesPath(orgId)}/confirm`) };
}

async function save(http: Http, personId: string, orgId: string, field: string, value: string) {
  const { form } = await confirmForm(http, personId, orgId, field, value);
  const response = await http.post(personId, `${notesPath(orgId)}/confirm`, form);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), `${notesPath(orgId)}?saved=note`);
  return form;
}

async function assertUnknown(response: Response) {
  assert.equal(response.status, 404);
  assert.match(await response.text(), /This profile isn’t available\./);
}

async function assertConflict(response: Response) {
  assert.equal(response.status, 409);
  const page = await response.text();
  assert.match(page, /Note not saved/);
  assert.match(page, /This note was already saved or its preview expired\. Open the notes again and retry\./);
}

test("NOTES_ACCEPT_PREVIEW_STORES_NOTHING company admin previews a typed note without storing it", async (t) => {
  const orgId = await company("preview");
  const admin = await companyAdmin("preview-admin", orgId);
  const http = await browser(t, [admin]);
  const path = notesPath(orgId);
  const first = await http.get(admin, path); const firstPage = await first.text();
  assert.equal(first.status, 200); assert.match(firstPage, /<h1>Notes<\/h1>/); assert.match(firstPage, /No notes yet\./); assert.match(firstPage, /<h2>Add a note<\/h2>/);
  assert.match(firstPage, new RegExp(`action="${path}/preview"`)); assert.match(firstPage, /<option value="note_meeting">Meeting<\/option>/);
  const before = await state(orgId); const value = `Synthetic preview ${randomUUID()}`;
  const form = renderedForm(firstPage, `${path}/preview`); form.set("field", "note_meeting"); form.set("value", value);
  const response = await http.post(admin, `${path}/preview`, form); const page = await response.text();
  assert.equal(response.status, 200); assert.match(page, /<h1>Preview note<\/h1>/); assert.match(page, /<dt>Type<\/dt><dd>Meeting<\/dd>/); assert.match(page, new RegExp(value));
  assert.match(page, new RegExp(`action="${path}/confirm"`)); assert.match(page, /Save note/);
  const confirm = renderedForm(page, `${path}/confirm`);
  assert.deepEqual([...confirm.keys()].sort(), ["field", "token.changeSetDigest", "token.expectedBeforeDigest", "token.expiresAt", "token.issuedAt", "token.mac", "token.principalRef", "token.tokenId", "value"]);
  assert.equal(confirm.get("field"), "note_meeting"); assert.equal(confirm.get("value"), value);
  assert.deepEqual(await state(orgId), before);
});

test("NOTES_ACCEPT_CONFIRM_ONCE saved notes open on their page and replay or concurrent confirm stores once", async (t) => {
  const orgId = await company("confirm"); const admin = await companyAdmin("confirm-admin", orgId); const http = await browser(t, [admin]);
  const value = `Synthetic meeting ${randomUUID()}`; const { form } = await confirmForm(http, admin, orgId, "note_meeting", value);
  const done = await http.post(admin, `${notesPath(orgId)}/confirm`, form);
  assert.equal(done.status, 303); assert.equal(done.headers.get("location"), `${notesPath(orgId)}?saved=note`);
  const shown = await http.get(admin, done.headers.get("location")!); const page = await shown.text();
  assert.equal(shown.status, 200); assert.match(page, /Note saved\./); assert.equal((page.match(new RegExp(value, "g")) ?? []).length, 1); assert.match(page, /Meeting/);
  let stored = await state(orgId); assert.equal(stored.notes.length, 1); assert.equal(stored.audit.length, 1);
  assert.deepEqual({ ...stored.notes[0], id: "id", receipt_ref: "receipt" }, { id: "id", org_id: orgId, author_principal_id: admin, body: value, receipt_ref: "receipt", note_type: "meeting" });
  assert.equal(stored.audit[0].request_ref, stored.notes[0].receipt_ref);
  const detail = await http.get(admin, `${notesPath(orgId)}/${stored.notes[0].id}`); const detailPage = await detail.text();
  assert.equal(detail.status, 200); assert.match(detailPage, /<h1>Meeting<\/h1>/); assert.match(detailPage, new RegExp(value));
  const beforeReplay = await state(orgId); await assertConflict(await http.post(admin, `${notesPath(orgId)}/confirm`, form)); assert.deepEqual(await state(orgId), beforeReplay);
  const secondValue = `Synthetic concurrent ${randomUUID()}`; const second = await confirmForm(http, admin, orgId, "note_task", secondValue);
  const results = await Promise.all([http.post(admin, `${notesPath(orgId)}/confirm`, second.form), http.post(admin, `${notesPath(orgId)}/confirm`, second.form)]);
  assert.deepEqual(results.map((response) => response.status).sort(), [303, 409]); await assertConflict(results.find((response) => response.status === 409)!);
  stored = await state(orgId); assert.equal(stored.notes.length, 2); assert.equal(stored.audit.length, 2); assert.equal(stored.notes.filter((row) => row.body === secondValue).length, 1);
});

test("NOTES_ACCEPT_OPERATOR_STAFF operator staff and root admin add notes visible to a company admin", async (t) => {
  const orgId = await company("operator"); const staff = await operatorStaff("operator-staff"); const admin = await companyAdmin("operator-admin", orgId);
  const http = await browser(t, [staff, rootAdmin, admin]);
  const phone = `Synthetic phone ${randomUUID()}`; await save(http, staff, orgId, "note_phone_call", phone);
  const task = `Synthetic task ${randomUUID()}`; await save(http, rootAdmin, orgId, "note_task", task);
  const stored = await state(orgId); assert.equal(stored.notes.length, 2);
  const phoneRow = stored.notes.find((row) => row.body === phone)!; const taskRow = stored.notes.find((row) => row.body === task)!;
  assert.equal(phoneRow.author_principal_id, staff); assert.equal(phoneRow.note_type, "phone_call"); assert.equal(taskRow.author_principal_id, rootAdmin); assert.equal(taskRow.note_type, "task");
  const list = await http.get(admin, notesPath(orgId)); const page = await list.text(); assert.equal(list.status, 200);
  assert.match(page, /Phone call/); assert.match(page, /Task/); assert.ok(page.indexOf(task) < page.indexOf(phone), "newest note is shown first");
  for (const [row, heading, text] of [[phoneRow, "Phone call", phone], [taskRow, "Task", task]] as const) {
    const response = await http.get(admin, `${notesPath(orgId)}/${row.id}`); const detail = await response.text();
    assert.equal(response.status, 200); assert.match(detail, new RegExp(`<h1>${heading}</h1>`)); assert.match(detail, new RegExp(text));
  }
});

test("NOTES_ACCEPT_INVALID invalid input and changed or wrong-principal confirms store nothing", async (t) => {
  const orgId = await company("invalid"); const admin = await companyAdmin("invalid-admin", orgId); const staff = await operatorStaff("invalid-staff");
  const http = await browser(t, [admin, staff]); const path = notesPath(orgId);
  for (const body of [await addForm(http, admin, orgId, "note_meeting", "   "), await addForm(http, admin, orgId, "note_sms", "Synthetic sms"), await addForm(http, admin, orgId, "note", "Synthetic\u0007control")]) {
    const beforeState = await state(orgId); const response = await http.post(admin, `${path}/preview`, body); const page = await response.text();
    assert.equal(response.status, 400); assert.match(page, /Invalid note/); assert.match(page, /That note could not be processed\./); assert.deepEqual(await state(orgId), beforeState);
  }
  const rendered = await confirmForm(http, admin, orgId, "note_meeting", `Synthetic valid ${randomUUID()}`);
  const changed = new URLSearchParams(rendered.form); changed.set("value", `Synthetic changed ${randomUUID()}`);
  let beforeState = await state(orgId); await assertConflict(await http.post(admin, `${path}/confirm`, changed)); assert.deepEqual(await state(orgId), beforeState);
  beforeState = await state(orgId); await assertConflict(await http.post(staff, `${path}/confirm`, rendered.form)); assert.deepEqual(await state(orgId), beforeState);
});

test("NOTES_ACCEPT_DENIED signed-out and unauthorized callers cannot read or add company notes", async (t) => {
  const orgId = await company("denied"); const admin = await companyAdmin("denied-admin", orgId); const zero = await principal("denied-zero");
  const owner = await principal("denied-owner", [{ orgId, role: "org-owner", scope: "self" }]);
  const otherOrg = await company("denied-other"); const otherAdmin = await companyAdmin("denied-other-admin", otherOrg);
  const selfStaff = await principal("denied-self-staff", [{ orgId: OPERATOR_ORG, role: "staff", scope: "self" }]);
  const http = await browser(t, [admin, zero, owner, otherAdmin, selfStaff, rootAdmin]); const path = notesPath(orgId);
  const savedText = `Synthetic saved ${randomUUID()}`; await save(http, admin, orgId, "note", savedText);
  const rendered = await confirmForm(http, admin, orgId, "note_task", `Synthetic pending ${randomUUID()}`);
  const stored = await state(orgId); const noteId = stored.notes.find((row) => row.body === savedText)!.id;
  const add = await addForm(http, admin, orgId, "note_meeting", `Synthetic denied ${randomUUID()}`);
  for (const request of [() => http.get(undefined, path), () => http.post(undefined, `${path}/preview`, add)]) {
    const beforeState = await state(orgId); const response = await request(); assert.equal(response.status, 401); assert.match(await response.text(), /Let’s get you signed in\./); assert.deepEqual(await state(orgId), beforeState);
  }
  for (const caller of [zero, owner, otherAdmin, selfStaff]) {
    for (const request of [() => http.get(caller, path), () => http.get(caller, `${path}/${noteId}`), () => http.post(caller, `${path}/preview`, add), () => http.post(caller, `${path}/confirm`, rendered.form)]) {
      const beforeState = await state(orgId); await assertUnknown(await request()); assert.deepEqual(await state(orgId), beforeState);
    }
  }
  const beforeRoot = await state(orgId); await assertUnknown(await http.get(rootAdmin, `/organization/${OPERATOR_ORG}/notes`)); assert.deepEqual(await state(orgId), beforeRoot);
});

test("NOTES_ACCEPT_ORIGIN foreign-origin and cross-site preview and confirm requests store nothing", async (t) => {
  const orgId = await company("origin"); const admin = await companyAdmin("origin-admin", orgId); const http = await browser(t, [admin]); const path = notesPath(orgId);
  const value = `Synthetic origin ${randomUUID()}`; const rendered = await confirmForm(http, admin, orgId, "note_meeting", value);
  const previewForm = await addForm(http, admin, orgId, "note_meeting", value);
  for (const [requestPath, body, headers] of [[`${path}/preview`, previewForm, { origin: "https://foreign.test.invalid" }], [`${path}/confirm`, rendered.form, { origin: "https://foreign.test.invalid" }], [`${path}/preview`, previewForm, { "sec-fetch-site": "cross-site" }], [`${path}/confirm`, rendered.form, { "sec-fetch-site": "cross-site" }]] as const) {
    const beforeState = await state(orgId); const response = await http.post(admin, requestPath, body, headers); const page = await response.text();
    assert.equal(response.status, 403); assert.match(page, /Note not saved/); assert.match(page, /This note must be added from StudentHub itself\./); assert.deepEqual(await state(orgId), beforeState);
  }
});
