import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore, runMigrations } from "@studenthub/db";
import { DEFAULT_OPERATOR_ORG_IDS } from "@studenthub/organizations";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "";
const OPERATOR_ORG = DEFAULT_OPERATOR_ORG_IDS[0]!;
const ORIGIN = "https://studenthub-person-lifecycle.test.invalid";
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
  rootAdmin = slot?.principal_id ?? await principal("root-admin", "Synthetic Root Admin", [{ orgId: OPERATOR_ORG, role: "admin", scope: "subtree" }]);
});

after(async () => { if (pool) await pool.end(); });

type Grant = { orgId: string; role: "admin" | "staff"; scope: "self" | "subtree" };
async function principal(prefix: string, name = `Synthetic ${prefix} ${randomUUID()}`, grants: Grant[] = []) {
  const id = `lifecycle-accept-${prefix}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, displayName: name, email: `${id}@example.invalid`, pbuuids: [] }));
  if (grants.length) await authz.grantMany(id, grants);
  return id;
}
const operatorStaff = (prefix: string) => principal(prefix, undefined, [{ orgId: OPERATOR_ORG, role: "staff", scope: "subtree" }]);
async function company(prefix: string) {
  const id = `lifecycle-accept-${prefix}-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id, name: `Synthetic ${prefix}`, parentOrgId: OPERATOR_ORG }));
  return id;
}
const verify = (id: string) => pool.query(
  "INSERT INTO principal_email_verifications(principal_id,email,verified,source) SELECT id,principal_email_key(email),true,'oidc' FROM principals WHERE id=$1", [id],
);

async function state(personId: string) {
  const [warnings, edits, notices, tags, outbox] = await Promise.all([
    pool.query("SELECT id,principal_id,title,message,created_by,version,updated_by,updated_at FROM person_warnings WHERE principal_id=$1 ORDER BY created_at,id", [personId]),
    pool.query("SELECT e.warning_id,e.version,e.title,e.message,e.written_by,e.written_at FROM person_warning_edits e JOIN person_warnings w ON w.id=e.warning_id WHERE w.principal_id=$1 ORDER BY e.warning_id,e.version", [personId]),
    pool.query("SELECT n.warning_id,n.email_key FROM person_warning_notices n JOIN person_warnings w ON w.id=n.warning_id WHERE w.principal_id=$1 ORDER BY n.warning_id", [personId]),
    pool.query("SELECT id,principal_id,tag,reason,created_by,removed_by,removed_at FROM person_tags WHERE principal_id=$1 ORDER BY created_at,id", [personId]),
    pool.query("SELECT class,recipient_principal_id,template_parameters,idempotency_key FROM email_outbox WHERE recipient_principal_id=$1 AND class='person.warning' ORDER BY id", [personId]),
  ]);
  return { warnings: warnings.rows, edits: edits.rows, notices: notices.rows, tags: tags.rows, outbox: outbox.rows };
}

function unescape(value: string) { return value.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"); }
function form(page: string, action: string) {
  const escaped = action.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`<form[^>]*action="${escaped}"[^>]*>([\\s\\S]*?)<\\/form>`).exec(page);
  assert.ok(match, `rendered form ${action}`);
  const values = new URLSearchParams();
  for (const input of match[1]!.matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"[^>]*>/g)) values.set(input[1]!, unescape(input[2]!));
  for (const area of match[1]!.matchAll(/<textarea[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/textarea>/g)) values.set(area[1]!, unescape(area[2]!));
  return values;
}

async function browser(t: TestContext, people: string[]) {
  const sessions = new PostgresLoginStore({ connectionString: DATABASE_URL });
  const cookies = new Map<string, string>();
  for (const id of people) { const sid = randomUUID().replaceAll("-", "").padEnd(43, "x"); await sessions.sessions.put({ id: sid, personId: id }); cookies.set(id, `__Host-studenthub_session=${sid}`); }
  await sessions.close();
  const runtime = createRuntimeLoginFromEnv({ DATABASE_URL, SAFE_WRITE_SIGNING_KEY: Buffer.alloc(32, 23).toString("base64"), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic-person-lifecycle", OIDC_CLIENT_SECRET: "synthetic-unused", OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize", OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks", LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/workspace` });
  assert.ok(runtime);
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); await runtime.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (id: string | undefined, path: string, accept = "text/html") => fetch(base + path, { headers: { accept, ...(id ? { cookie: cookies.get(id)! } : {}) } });
  const post = (id: string | undefined, path: string, body: URLSearchParams, headers: Record<string, string> = {}) => fetch(base + path, { method: "POST", redirect: "manual", body, headers: { ...HTML, origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded", ...(id ? { cookie: cookies.get(id)! } : {}), ...headers } });
  return { get, post };
}
type Http = Awaited<ReturnType<typeof browser>>;
const pagePath = (id: string) => `/workspace/people/${id}/lifecycle`;
async function pageAndForms(http: Http, actor: string, person: string) { const response = await http.get(actor, pagePath(person)); assert.equal(response.status, 200); const page = await response.text(); return { page, warn: form(page, `/workspace/people/${person}/warnings`), tag: form(page, `/workspace/people/${person}/tags`) }; }
async function postWarning(http: Http, actor: string, person: string, title: string, message: string) { const rendered = await pageAndForms(http, actor, person); rendered.warn.set("title", title); rendered.warn.set("message", message); return http.post(actor, `/workspace/people/${person}/warnings`, rendered.warn); }
async function assertUnknown(response: Response) { assert.equal(response.status, 404); assert.match(await response.text(), /We can’t find that page\./); }
async function assertUnchanged(person: string, before: Awaited<ReturnType<typeof state>>, request: () => Promise<Response>, status: number, text: RegExp) { const response = await request(); assert.equal(response.status, status); assert.match(await response.text(), text); assert.deepEqual(await state(person), before); }

test("LIFECYCLE_ACCEPT_WARN staff warning journey queues only a confirmed person's notice and lists newest first", async (t) => {
  const staff = await operatorStaff("warn-staff"), confirmedName = `Synthetic O'Neil ${randomUUID()}`, confirmed = await principal("warn-confirmed", confirmedName), unconfirmed = await principal("warn-unconfirmed");
  await verify(confirmed); const http = await browser(t, [staff]);
  const initial = await http.get(staff, pagePath(confirmed)); const initialPage = await initial.text(); assert.equal(initial.status, 200);
  for (const expected of [`Warnings and tags for Synthetic O&#39;Neil`, "No warnings.", "No tags.", 'value="Not appearing for interview"', "Only StudentHub staff see warnings and tags. Companies and the person do not."]) assert.match(initialPage, new RegExp(expected));
  const title = `Synthetic warning ${randomUUID()}`, message = "First line\nSecond line"; const warned = await postWarning(http, staff, confirmed, title, message);
  assert.equal(warned.status, 303); assert.equal(warned.headers.get("location"), `${pagePath(confirmed)}?done=warned`);
  const shown = await http.get(staff, warned.headers.get("location")!); const shownPage = await shown.text(); assert.equal(shown.status, 200); assert.match(shownPage, /Warning saved\. A notice email is queued/); assert.match(shownPage, /Notice email: queued, not yet delivered/); assert.match(shownPage, new RegExp(title)); assert.match(shownPage, /First line\nSecond line/);
  const stored = await state(confirmed); assert.equal(stored.warnings.length, 1); const warning = stored.warnings[0]!;
  assert.deepEqual({ ...warning, id: "id" }, { id: "id", principal_id: confirmed, title, message, created_by: staff, version: 1, updated_by: null, updated_at: null });
  assert.equal(stored.notices.length, 1); assert.deepEqual(stored.outbox, [{ class: "person.warning", recipient_principal_id: confirmed, template_parameters: { title, message }, idempotency_key: `person.warning:${warning.id}` }]);
  const noNotice = await postWarning(http, staff, unconfirmed, `No notice ${randomUUID()}`, "Synthetic message"); assert.equal(noNotice.status, 303); assert.equal(noNotice.headers.get("location"), `${pagePath(unconfirmed)}?done=warned_no_notice`);
  const noNoticePage = await (await http.get(staff, noNotice.headers.get("location")!)).text(); assert.match(noNoticePage, /Warning saved\. No notice email was queued/); assert.match(noNoticePage, /Notice email: none queued/); const noNoticeState = await state(unconfirmed); assert.equal(noNoticeState.warnings.length, 1); assert.deepEqual(noNoticeState.notices, []); assert.deepEqual(noNoticeState.outbox, []);
  const secondTitle = `Newest ${randomUUID()}`; assert.equal((await postWarning(http, staff, confirmed, secondTitle, "Newest message")).status, 303);
  const html = await (await http.get(staff, pagePath(confirmed))).text(); assert.ok(html.indexOf(secondTitle) < html.indexOf(title));
  const jsonResponse = await http.get(staff, pagePath(confirmed), "application/json"); assert.equal(jsonResponse.status, 200); const json = await jsonResponse.json() as Record<string, unknown>; assert.deepEqual(Object.keys(json).sort(), ["person", "tags", "warnings"]); assert.deepEqual(json.person, { principalId: confirmed, name: confirmedName }); assert.deepEqual((json.warnings as { title: string }[]).map((w) => w.title), [secondTitle, title]);
});

test("LIFECYCLE_ACCEPT_CORRECT_AND_STALE correction keeps earlier wording, sends no email and rejects stale or bad ids", async (t) => {
  const staff = await operatorStaff("correct-staff"), person = await principal("correct-person"); await verify(person); const http = await browser(t, [staff]);
  const oldTitle = `Old ${randomUUID()}`, oldMessage = "Old synthetic message"; assert.equal((await postWarning(http, staff, person, oldTitle, oldMessage)).status, 303);
  const first = await state(person), warningId = first.warnings[0]!.id as string; const renderedPage = await (await http.get(staff, pagePath(person))).text(); const correction = form(renderedPage, `/workspace/people/${person}/warnings/${warningId}`); assert.equal(correction.get("version"), "1");
  const newTitle = `Corrected ${randomUUID()}`, newMessage = "Corrected synthetic message"; correction.set("title", newTitle); correction.set("message", newMessage);
  const done = await http.post(staff, `/workspace/people/${person}/warnings/${warningId}`, correction); assert.equal(done.status, 303); assert.equal(done.headers.get("location"), `${pagePath(person)}?done=corrected`);
  const donePage = await (await http.get(staff, done.headers.get("location")!)).text(); assert.match(donePage, /Warning corrected\. The earlier wording is kept\./); assert.match(donePage, new RegExp(newTitle)); assert.match(donePage, new RegExp(newMessage));
  const corrected = await state(person); assert.deepEqual({ ...corrected.warnings[0], updated_at: "set" }, { ...first.warnings[0], title: newTitle, message: newMessage, version: 2, updated_by: staff, updated_at: "set" }); assert.ok(corrected.warnings[0]!.updated_at); assert.equal(corrected.edits.length, 1); assert.deepEqual({ ...corrected.edits[0], written_at: "time" }, { warning_id: warningId, version: 1, title: oldTitle, message: oldMessage, written_by: staff, written_at: "time" }); assert.deepEqual(corrected.outbox, first.outbox);
  await assertUnchanged(person, corrected, () => http.post(staff, `/workspace/people/${person}/warnings/${warningId}`, correction), 409, /Someone corrected this warning meanwhile\. Check the wording below and try again\./);
  const badVersion = new URLSearchParams(correction); badVersion.set("version", "0"); await assertUnchanged(person, corrected, () => http.post(staff, `/workspace/people/${person}/warnings/${warningId}`, badVersion), 400, /Open the page again and retry the correction\./);
  for (const id of [randomUUID(), "not-a-uuid"]) await assertUnchanged(person, corrected, () => http.post(staff, `/workspace/people/${person}/warnings/${id}`, correction), 404, /We can’t find that page\./);
});

test("LIFECYCLE_ACCEPT_TAG_REMOVE duplicate tags and repeated removal are refused while removed rows stay", async (t) => {
  const staff = await operatorStaff("tag-staff"), person = await principal("tag-person"), http = await browser(t, [staff]); const tag = `Priority-${randomUUID()}`, reason = "Synthetic priority";
  let rendered = await pageAndForms(http, staff, person); rendered.tag.set("tag", tag); rendered.tag.set("reason", reason); let response = await http.post(staff, `/workspace/people/${person}/tags`, rendered.tag); assert.equal(response.status, 303); assert.equal(response.headers.get("location"), `${pagePath(person)}?done=tagged`);
  let page = await (await http.get(staff, response.headers.get("location")!)).text(); assert.match(page, /Tag added\./); assert.match(page, new RegExp(tag)); assert.match(page, new RegExp(reason)); let stored = await state(person); assert.equal(stored.tags.length, 1); assert.equal(stored.tags[0]!.removed_by, null); assert.equal(stored.tags[0]!.removed_at, null);
  const duplicate = new URLSearchParams(rendered.tag); duplicate.set("tag", tag.toUpperCase()); await assertUnchanged(person, stored, () => http.post(staff, `/workspace/people/${person}/tags`, duplicate), 409, /This person already has that tag\./);
  const tagId = stored.tags[0]!.id as string; const remove = form(page, `/workspace/people/${person}/tags/${tagId}/remove`); response = await http.post(staff, `/workspace/people/${person}/tags/${tagId}/remove`, remove); assert.equal(response.status, 303); assert.equal(response.headers.get("location"), `${pagePath(person)}?done=removed`); page = await (await http.get(staff, response.headers.get("location")!)).text(); assert.match(page, /Tag removed\./); assert.match(page, /No tags\./); stored = await state(person); assert.equal(stored.tags[0]!.removed_by, staff); assert.ok(stored.tags[0]!.removed_at);
  await assertUnchanged(person, stored, () => http.post(staff, `/workspace/people/${person}/tags/${tagId}/remove`, remove), 409, /That tag was already removed\./);
  rendered = await pageAndForms(http, staff, person); rendered.tag.set("tag", tag); rendered.tag.set("reason", "Synthetic replacement"); response = await http.post(staff, `/workspace/people/${person}/tags`, rendered.tag); assert.equal(response.status, 303); assert.equal(response.headers.get("location"), `${pagePath(person)}?done=tagged`); const final = await state(person); assert.equal(final.tags.length, 2); assert.deepEqual(final.tags[0], stored.tags[0]); assert.equal(final.tags.filter((row) => row.removed_at === null).length, 1);
});

test("LIFECYCLE_ACCEPT_INVALID named invalid forms and malformed paths store nothing", async (t) => {
  const staff = await operatorStaff("invalid-staff"), person = await principal("invalid-person"), http = await browser(t, [staff]); const rendered = await pageAndForms(http, staff, person), warnPath = `/workspace/people/${person}/warnings`, tagPath = `/workspace/people/${person}/tags`; const empty = await state(person);
  for (const [title, message] of [["x".repeat(101), "m"], ["bad\ntitle", "m"], ["title", ""]]) { const body = new URLSearchParams(rendered.warn); body.set("title", title); body.set("message", message); await assertUnchanged(person, empty, () => http.post(staff, warnPath, body), 400, /A warning needs a title of up to 100 characters and a message of up to 5000\./); }
  for (const [tag, reason] of [["x".repeat(129), "r"], ["tag", ""]]) { const body = new URLSearchParams(rendered.tag); body.set("tag", tag); body.set("reason", reason); await assertUnchanged(person, empty, () => http.post(staff, tagPath, body), 400, /A tag needs a name of up to 128 characters and a reason of up to 1000\./); }
  const extra = new URLSearchParams(rendered.warn); extra.set("extra", "x"); const duplicate = new URLSearchParams(rendered.warn); duplicate.append("title", "again");
  for (const [body, headers] of [[extra, {}], [duplicate, {}], [rendered.warn, { "content-type": "text/plain" }]] as const) await assertUnchanged(person, empty, () => http.post(staff, warnPath, body, headers), 400, /Fill in every field\./);
  const huge = new URLSearchParams(rendered.warn); huge.set("message", "x".repeat(70000)); await assertUnchanged(person, empty, () => http.post(staff, warnPath, huge), 400, /That text is too long\./);
  await assertUnchanged(person, empty, () => http.post(staff, `${warnPath}?x=1`, rendered.warn), 404, /We can’t find that page\./); await assertUnchanged(person, empty, () => http.get(staff, `${pagePath(person)}?done=unknown`), 404, /We can’t find that page\./);
});

test("LIFECYCLE_ACCEPT_DENIED signed-out and unauthorized callers cannot see or change lifecycle rows", async (t) => {
  const staff = await operatorStaff("denied-staff"), person = await principal("denied-person"), zero = await principal("denied-zero"), selfStaff = await principal("denied-self-staff", undefined, [{ orgId: OPERATOR_ORG, role: "staff", scope: "self" }]); const org = await company("denied-company"), companyAdmin = await principal("denied-company-admin", undefined, [{ orgId: org, role: "admin", scope: "subtree" }]);
  const http = await browser(t, [staff, person, zero, selfStaff, companyAdmin, rootAdmin]); assert.equal((await postWarning(http, staff, person, "Synthetic denied warning", "Synthetic warning message")).status, 303); let rendered = await pageAndForms(http, staff, person); rendered.tag.set("tag", "Synthetic denied tag"); rendered.tag.set("reason", "Synthetic reason"); assert.equal((await http.post(staff, `/workspace/people/${person}/tags`, rendered.tag)).status, 303);
  rendered.warn.set("message", "Synthetic refused warning");
  const staffPage = await (await http.get(staff, pagePath(person))).text(), stored = await state(person), warningId = stored.warnings[0]!.id as string, tagId = stored.tags[0]!.id as string; const correct = form(staffPage, `/workspace/people/${person}/warnings/${warningId}`), remove = form(staffPage, `/workspace/people/${person}/tags/${tagId}/remove`);
  await assertUnchanged(person, stored, () => http.get(undefined, pagePath(person)), 401, /Let’s get you signed in\./); await assertUnchanged(person, stored, () => http.post(undefined, `/workspace/people/${person}/warnings`, rendered.warn), 401, /Let’s get you signed in\./);
  for (const caller of [zero, person, selfStaff, companyAdmin]) for (const request of [() => http.get(caller, pagePath(person)), () => http.post(caller, `/workspace/people/${person}/warnings`, rendered.warn), () => http.post(caller, `/workspace/people/${person}/warnings/${warningId}`, correct), () => http.post(caller, `/workspace/people/${person}/tags`, rendered.tag), () => http.post(caller, `/workspace/people/${person}/tags/${tagId}/remove`, remove)]) await assertUnchanged(person, stored, request, 404, /We can’t find that page\./);
  const absent = `lifecycle-accept-missing-${randomUUID()}`; const absentBefore = await state(absent); await assertUnchanged(absent, absentBefore, () => http.get(staff, pagePath(absent)), 404, /We can’t find that page\./);
  const adminPage = await http.get(rootAdmin, pagePath(person)); assert.equal(adminPage.status, 200); const adminText = await adminPage.text(); assert.match(adminText, /Synthetic denied warning/); assert.match(adminText, /Synthetic denied tag/);
});

test("LIFECYCLE_ACCEPT_ORIGIN origin checks precede sessions and reject every write without changes", async (t) => {
  const staff = await operatorStaff("origin-staff"), person = await principal("origin-person"), http = await browser(t, [staff]); assert.equal((await postWarning(http, staff, person, "Synthetic origin warning", "Synthetic message")).status, 303); let rendered = await pageAndForms(http, staff, person); rendered.tag.set("tag", "Synthetic origin tag"); rendered.tag.set("reason", "Synthetic reason"); assert.equal((await http.post(staff, `/workspace/people/${person}/tags`, rendered.tag)).status, 303);
  rendered.warn.set("message", "Synthetic foreign-origin warning");
  const page = await (await http.get(staff, pagePath(person))).text(), stored = await state(person), warningId = stored.warnings[0]!.id as string, tagId = stored.tags[0]!.id as string; const correct = form(page, `/workspace/people/${person}/warnings/${warningId}`), remove = form(page, `/workspace/people/${person}/tags/${tagId}/remove`); const writes: [string, URLSearchParams][] = [[`/workspace/people/${person}/warnings`, rendered.warn], [`/workspace/people/${person}/warnings/${warningId}`, correct], [`/workspace/people/${person}/tags`, rendered.tag], [`/workspace/people/${person}/tags/${tagId}/remove`, remove]];
  const rejectedHeaders: Record<string, string>[] = [{ origin: "https://foreign.test.invalid" }, { "sec-fetch-site": "cross-site" }];
  for (const [path, body] of writes) for (const headers of rejectedHeaders) await assertUnchanged(person, stored, () => http.post(staff, path, body, headers), 403, /This form must be sent from StudentHub itself\./);
  await assertUnchanged(person, stored, () => http.post(undefined, writes[0]![0], writes[0]![1], { origin: "https://foreign.test.invalid" }), 403, /This form must be sent from StudentHub itself\./);
});
