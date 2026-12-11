import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { createRuntimeCandidateDocumentsFromEnv } from "../../../apps/gateway/src/candidate-documents-runtime.js";
import { FileDocumentStore } from "../../private-documents/src/index.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row A-03 (one person's documents for operator staff:
// /workspace/people/:personId/documents). It is not release verification: the row stays "built" until the separate
// release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv and the candidate documents runtime on synthetic
// file storage, cookie sessions in login_sessions) runs over a migrated PostgreSQL fixture. A candidate uploads a photo,
// a CV and a civil ID front through their own documents page. Operator staff and the operator admin see, for that person, each document
// type with its state, format and size, and an Open form for the photo and the CV only; another candidate's page shows
// the photo and CV missing. Staff open the photo through a short signed link that serves the uploaded bytes to them and not
// to someone else; a civil ID photo does not open here. Candidates, staff granted only for themselves, a company's
// staff and a caller with no role get the not-found page, signed-out and unknown sessions get the sign-in page,
// cross-site opens are refused. Across these reads principals, grants, person_profiles,
// authorization_mutation_audit and the document storage's state.json hash the same.
//
// The suite runs in a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards.
// Teardown drops only it, after closing every pool. This scopes the suite's own connections; it is not a claim
// about anything else on that server.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `a03acc${randomUUID().slice(0, 8)}`;
const WRITE_TABLES = ["principals", "grants", "person_profiles", "authorization_mutation_audit"] as const;
const EDIT = "/profile/edit/displayName";
const PEOPLE = "/workspace/people";
const WORD = TAG.replace(/[0-9]/g, (d) => "abcdefghij"[Number(d)]!);
const SEEKER = `Noor Seeker${WORD}`;
const QUIET = `Huda Quiet${WORD}`;

type Persona = "staff" | "admin" | "seeker" | "quiet" | "selfstaff" | "companystaff" | "caller" | "unknown";
let documentRoot = "", documentParent = "";
const bases = new Map<TestContext, string>();
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore | undefined;
const who = {} as Record<Exclude<Persona, "unknown">, string>;
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

async function principal(prefix: string): Promise<string> {
  const id = `${TAG}-${prefix.toLowerCase()}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `Person ${prefix} ${TAG}`, email: `${id}@example.invalid` }));
  return id;
}

/** Row count and an order-independent hash of each compared table, plus a hash of the document storage's state.json. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of WRITE_TABLES) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  out.documents = createHash("sha256").update(await readFile(join(documentRoot, "state.json"))).digest("hex");
  return out;
}
const held = async (principalId: string) => (await pool.query("SELECT 1 FROM grants WHERE principal_id = $1", [principalId])).rowCount;

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  documentParent = await mkdtemp(join(tmpdir(), "a03-acceptance-"));
  // Synthetic file storage for the documents, provisioned empty as an operator would.
  documentRoot = join(documentParent, "store");
  await FileDocumentStore.create(documentRoot);
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(URL, "a03", (drop) => { dropDb = drop; }, "people_acceptance_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.equal((await pool.query("SELECT 1 FROM grants")).rowCount, 0, "the suite's own database starts with no grant");
  assert.equal((await pool.query("SELECT 1 FROM principals")).rowCount, 0, "the suite's own database starts with no person");
  assert.equal((await pool.query("SELECT 1 FROM person_profiles")).rowCount, 0, "the suite's own database starts with no profile");
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  for (const key of ["staff", "admin", "seeker", "quiet", "selfstaff", "companystaff", "caller"] as const) who[key] = await principal(key);
  await authz.grantMany(who.staff, [{ orgId: ROOT, role: "staff", scope: "subtree" }]);
  await authz.grantMany(who.admin, [{ orgId: ROOT, role: "admin", scope: "subtree" }]);
  for (const key of ["seeker", "quiet"] as const) await authz.grantMany(who[key], [{ orgId: ROOT, role: "candidate", scope: "self" }]);
  await authz.grantMany(who.selfstaff, [{ orgId: ROOT, role: "staff", scope: "self" }]);
  const company = `${TAG}-company`;
  await authz.upsertOrganization(createOrganization({ id: company, name: `Sultan Co ${TAG}`, parentOrgId: ROOT }));
  await authz.grantMany(who.companystaff, [{ orgId: company, role: "staff", scope: "subtree" }]);
  for (const key of Object.keys(who) as (keyof typeof who)[]) { sessions[key] = token(); await logins.sessions.put({ id: sessions[key], personId: who[key] }); }
  sessions.unknown = token();
});
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await logins?.close?.(); } finally { try { await dropDb?.(); } finally { if (documentParent) await rm(documentParent, { recursive: true, force: true }); } }
});

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), SAFE_WRITE_SIGNING_KEY: Buffer.alloc(32, 23).toString("base64"),
    OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`,
    DOCUMENT_STORAGE: "synthetic-file", DOCUMENT_ROOT: documentRoot, DOCUMENT_ORG_ID: ROOT, DOCUMENT_ORIGIN: ORIGIN,
    DOCUMENT_SIGNING_KEY: Buffer.alloc(32, 41).toString("base64"),
  };
  const saved = { reader: process.env.OPERATOR_READER_PAGES, civil: process.env.CIVIL_ID_ENCRYPTION_KEY };
  delete process.env.OPERATOR_READER_PAGES;
  // The staff documents page is wired with the civil ID review, which reads its key from the process environment.
  process.env.CIVIL_ID_ENCRYPTION_KEY = Buffer.alloc(32, 59).toString("base64");
  // Each resource is closed in reverse order of acquisition, and its cleanup is registered as soon as it is acquired, so a
  // later setup failure cannot leak it. Every step runs; the first failure is rethrown.
  const cleanups: Array<() => unknown> = [];
  t.after(async () => {
    let failure: unknown;
    for (const step of cleanups.reverse()) { try { await step(); } catch (error) { failure ??= error; } }
    if (failure !== undefined) throw failure;
  });
  let runtime;
  try { runtime = createRuntimeLoginFromEnv(env)!; } finally {
    if (saved.reader !== undefined) process.env.OPERATOR_READER_PAGES = saved.reader;
    if (saved.civil === undefined) delete process.env.CIVIL_ID_ENCRYPTION_KEY; else process.env.CIVIL_ID_ENCRYPTION_KEY = saved.civil;
  }
  const login = runtime;
  cleanups.push(() => login.close());
  const documents = await createRuntimeCandidateDocumentsFromEnv(env);
  assert.ok(documents, "the documents runtime is configured");
  cleanups.push(() => documents.close());
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application, undefined, undefined, documents.service);
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  bases.set(t, base);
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

const unescape = (value: string) => value.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
/** Opens a field's form as `persona` and returns the signed write token the page carries. */
async function openForm(call: Call, persona: Persona, path = EDIT): Promise<string> {
  const res = await call(path, persona);
  assert.equal(res.status, 200, `open ${path}: status`);
  const page = await res.text();
  assert.ok(page.includes(`<form class="p-stack" id="profile-edit-form" method="post" action="${path}/save">`), `open ${path}: the form posts to its save route`);
  const value = /name="token" value="([^"]*)"/.exec(page)?.[1];
  assert.ok(value, `open ${path}: the form carries a write token`);
  return unescape(value);
}
async function signedOut(call: Call, path: string, body?: Record<string, string>): Promise<{ status: number; text: string }> {
  const res = await call(path, null, body);
  return { status: res.status, text: await res.text() };
}

/** Saves one field through the profile editor, as the browser does. */
async function save(call: Call, persona: Persona, field: string, value: string): Promise<void> {
  const form = await openForm(call, persona, `/profile/edit/${field}`);
  const res = await call(`/profile/edit/${field}/save`, persona, { token: form, value });
  assert.equal(res.status, 303, `save ${field}: status`);
}

const validPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC", "base64");
const validJpeg = Buffer.from("ffd8ffc0000b080001000101011100ffda0008010100003f0001ffd9", "hex");
function validPdf(): Buffer {
  let value = "%PDF-1.4\n"; const offsets = [0];
  for (const [index, object] of ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>"].entries()) {
    offsets.push(value.length); value += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = value.length;
  value += `xref\n0 4\n0000000000 65535 f \n${offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(value);
}
async function upload(t: TestContext, persona: Persona, slot: string, bytes: Buffer, mime: string) {
  const form = new FormData(); form.set("submission", `${Date.now()}.${randomUUID()}`); form.set("file", new Blob([Uint8Array.from(bytes)], { type: mime }), "synthetic");
  return fetch(`${bases.get(t)}/profile/documents/${slot}/upload`, { method: "POST", redirect: "manual", headers: { cookie: `__Host-studenthub_session=${sessions[persona]}`, origin: ORIGIN, "sec-fetch-site": "same-origin" }, body: form });
}
const documentsPage = (id: string) => `${PEOPLE}/${encodeURIComponent(id)}/documents`;
const openPath = (id: string, type: string) => `${documentsPage(id)}/${type}/open`;
let seeded: Promise<void> | undefined;
/** Both candidates save their name through the profile editor, and the seeker uploads a photo, a CV and a civil ID front through their own documents page (once). */
function seed(t: TestContext, call: Call): Promise<void> {
  seeded ??= (async () => {
    await save(call, "seeker", "displayName", SEEKER);
    await save(call, "quiet", "displayName", QUIET);
    for (const [slot, bytes, mime] of [["personal-photo", validJpeg, "image/jpeg"], ["resume", validPdf(), "application/pdf"], ["civil-id-front", validPng, "image/png"]] as const) {
      const res = await upload(t, "seeker", slot, bytes, mime);
      assert.equal(res.status, 303, `fixture: the seeker uploads ${slot}`);
    }
  })();
  return seeded;
}
const row = (page: string, label: string) => {
  const start = page.indexOf(`<tr><th scope="row">${label}</th>`);
  assert.ok(start >= 0, `the page has the ${label} row`);
  return page.slice(start, page.indexOf("</tr>", start));
};

test("A03_ACCEPT_LIST operator staff and the admin see each document's state, format and size, with Open for the photo and the CV only", async (t) => {
  const call = await gateway(t);
  await seed(t, call);
  const before = await snapshot();
  for (const persona of ["staff", "admin"] as const) {
    const res = await call(documentsPage(who.seeker), persona);
    assert.equal(res.status, 200, `${persona} documents page: status`);
    const page = await res.text();
    assert.ok(page.includes(`<h1>Documents for ${SEEKER}</h1>`), `${persona} documents page: the person's name`);
    const photo = row(page, "Personal photo"), cv = row(page, "CV");
    assert.ok(photo.includes("<td>On file</td><td>JPEG image</td>") && photo.includes(`<td>${validJpeg.length} bytes</td>`), `${persona}: the photo is on file with its format and size`);
    assert.ok(photo.includes(`action="${openPath(who.seeker, "personal-photo")}"`), `${persona}: the photo can be opened`);
    assert.ok(cv.includes("<td>On file</td><td>PDF</td>") && cv.includes(`<td>${validPdf().length} bytes</td>`) && cv.includes(`action="${openPath(who.seeker, "resume")}"`), `${persona}: the CV is on file and can be opened`);
    const front = row(page, "Civil ID front"), back = row(page, "Civil ID back");
    assert.ok(front.includes("<td>On file</td><td>PNG image</td>") && !front.includes("<form"), `${persona}: the civil ID front is on file, with no Open form`);
    assert.ok(back.includes("<td>Missing</td>") && !back.includes("<form"), `${persona}: the civil ID back is missing, with no Open form`);
  }
  const quiet = await call(documentsPage(who.quiet), "staff");
  assert.equal(quiet.status, 200, "the other candidate's page: status");
  const quietPage = await quiet.text();
  assert.ok(row(quietPage, "Personal photo").includes("<td>Missing</td>") && row(quietPage, "CV").includes("<td>Missing</td>") && !quietPage.includes("/open\""), "the other candidate's page: the photo and CV missing, nothing to open");
  assert.equal((await call(`${documentsPage(who.seeker)}?type=resume`, "staff")).status, 404, "a query string: status");
  assert.equal((await call(documentsPage(`${TAG}-nobody-${randomUUID()}`), "staff")).status, 404, "an unknown person: status");
  assert.deepEqual(await snapshot(), before, "reading the documents page: principals, grants, person_profiles, authorization_mutation_audit and state.json unchanged");
});

test("A03_ACCEPT_OPEN staff open the photo through a short signed link that serves the uploaded bytes to them only; civil ID photos and missing documents do not open here", async (t) => {
  const call = await gateway(t);
  await seed(t, call);
  const opened = await call(openPath(who.seeker, "personal-photo"), "staff", {});
  assert.equal(opened.status, 303, "open the photo: status");
  const link = opened.headers.get("location") ?? "";
  assert.match(link, /^\/workspace\/civil-ids\/delivery\?t=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, "open the photo: a short signed link");
  const served = await call(link, "staff");
  assert.equal(served.status, 200, "the link, for the staff member: status");
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), validJpeg, "the link, for the staff member: the uploaded bytes");
  const borrowed = await call(link, "admin");
  assert.equal(borrowed.status, 404, "the same link, for someone else: status");
  assert.ok(!Buffer.from(await borrowed.arrayBuffer()).equals(validJpeg), "the same link, for someone else: not the bytes");
  const before = await snapshot();
  assert.equal((await call(openPath(who.seeker, "civil-id-front"), "staff", {})).status, 404, "a civil ID photo: status");
  assert.equal((await call(openPath(who.quiet, "personal-photo"), "staff", {})).status, 404, "a missing photo: status");
  assert.deepEqual(await snapshot(), before, "refused opens: principals, grants, person_profiles, authorization_mutation_audit and state.json unchanged");
});

test("A03_ACCEPT_DENIED candidates, self-scoped staff, company staff and a caller with no role get not-found; signed-out and unknown sessions get the sign-in page; cross-site opens are refused", async (t) => {
  const call = await gateway(t);
  await seed(t, call);
  // A fresh signed-in caller with no grant, separate from every target.
  assert.equal(await held(who.caller), 0, "starting state: the caller holds no role");
  const before = await snapshot();
  for (const persona of ["seeker", "selfstaff", "companystaff", "caller"] as const) {
    const page = await call(documentsPage(who.seeker), persona);
    assert.equal(page.status, 404, `${persona}: documents page status`);
    assert.ok(!(await page.text()).includes("On file"), `${persona}: documents page shows nothing`);
    const open = await call(openPath(who.seeker, "personal-photo"), persona, {});
    assert.equal(open.status, 404, `${persona}: open status`);
    assert.equal(open.headers.get("location"), null, `${persona}: open gives no link`);
  }
  for (const [path, body] of [[documentsPage(who.seeker), undefined], [openPath(who.seeker, "personal-photo"), {}]] as const) {
    const expected = await signedOut(call, path, body);
    assert.equal(expected.status, 401, `signed out: ${path} asks to sign in`);
    const res = await call(path, "unknown", body);
    assert.equal(res.status, expected.status, `unknown session: ${path} status as signed out`);
    assert.equal(await res.text(), expected.text, `unknown session: ${path} the same bytes as signed out`);
  }
  const cross = await call(openPath(who.seeker, "personal-photo"), "staff", {}, { origin: "https://elsewhere.test.invalid" });
  assert.equal(cross.status, 403, "cross-site open: status");
  assert.equal(cross.headers.get("location"), null, "cross-site open: no link");
  assert.deepEqual(await snapshot(), before, "refused requests: principals, grants, person_profiles, authorization_mutation_audit and state.json unchanged");
});
