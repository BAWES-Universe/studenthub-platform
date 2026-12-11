import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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

// Synthetic acceptance evidence for release row C-04, a person's own private documents (/profile/documents with its
// upload, view and remove routes). It is not release verification: the row stays "built" until the separate release
// check signs it off. It is not A-03 (staff reading one person's documents).
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv and the candidate documents runtime on synthetic
// file storage, cookie sessions in login_sessions) runs over a synthetic fixture in a database of its own. A person
// uploads a photo, a CV and a civil ID front through the page's own forms, views each through its short signed link,
// replaces the photo and removes the CV, and the page and the stored documents show exactly that. Each refusal tested
// here (no session, someone else, another site, a wrong or oversized file, a stale stamp, other methods) is checked for
// its status and the response fields named in the test, and for leaving unchanged the storage's document and retired
// arrays and five tables: principals, grants, login_sessions, authorization_mutation_audit and person_profiles. Nothing
// else in storage, and no other side effect, is compared.

const BASE_URL = process.env.DATABASE_URL ?? "";
/** This run's own database (helpers/isolated-import-database), set in before(); every connection uses only it. */
let URL = "";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `docacc-${randomUUID().slice(0, 8)}`;
type Persona = "noor" | "sara" | "omar" | "unknown";
let documentRoot = "", documentParent = "";
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore;
const who = {} as Record<Exclude<Persona, "unknown">, string>;
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  documentParent = await mkdtemp(join(tmpdir(), "c04-acceptance-"));
  // Synthetic file storage for the documents, provisioned empty as an operator would, in a temporary directory of its own.
  documentRoot = join(documentParent, "store");
  await FileDocumentStore.create(documentRoot);
  // The drop is registered the moment the database exists, before anything else can fail; every fixture write, the
  // login store, the gateway and the documents runtime use only its exact URL.
  db = await isolatedImportDatabase(BASE_URL, "c04", (drop) => { dropDb = drop; }, "owndocs_acceptance_");
  pool = db.pool;
  URL = db.own(db.url);
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(URL) });
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  for (const key of ["noor", "sara", "omar"] as const) {
    who[key] = `${TAG}-${key}-${randomUUID()}`;
    await authz.registerPrincipal(createPrincipal({ id: who[key], pbuuids: [], email: `${who[key]}@example.invalid` }));
    sessions[key] = token(); await logins.sessions.put({ id: sessions[key], personId: who[key] });
  }
  sessions.unknown = token();
  // Noor and Sara are candidates; Omar holds no grant and is only ever someone else.
  for (const key of ["noor", "sara"] as const) await authz.grantMany(who[key], [{ orgId: ROOT, role: "candidate", scope: "self" }]);
});
after(async () => {
  // Close the login store, then drop the suite's own database, then delete the storage directory, each even if the
  // step before fails.
  try { await logins?.close?.(); } finally { try { await dropDb?.(); } finally { if (documentParent) await rm(documentParent, { recursive: true, force: true }); } }
});

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(URL), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`,
    DOCUMENT_STORAGE: "synthetic-file", DOCUMENT_ROOT: documentRoot, DOCUMENT_ORG_ID: ROOT, DOCUMENT_ORIGIN: ORIGIN,
    DOCUMENT_SIGNING_KEY: Buffer.alloc(32, 41).toString("base64"),
  };
  const runtime = createRuntimeLoginFromEnv(env)!;
  t.after(() => runtime.close());
  const documents = await createRuntimeCandidateDocumentsFromEnv(env);
  assert.ok(documents);
  t.after(() => documents.close());
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application, undefined, undefined, documents.service);
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  // Origin and Sec-Fetch-Site are set independently, so each refusal is pinned to one condition.
  return async (persona: Persona | null, path: string, { method = "GET", form, multipart, raw, contentType, origin = ORIGIN, site, accept = "text/html" }:
    { method?: string; form?: Record<string, string>; multipart?: FormData; raw?: Buffer; contentType?: string; origin?: string | null; site?: string; accept?: string } = {}) => {
    const type = form ? "application/x-www-form-urlencoded" : raw ? contentType : undefined;
    const res = await fetch(base + path, { method, redirect: "manual",
      headers: { accept, ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), ...(origin ? { origin } : {}),
        "sec-fetch-site": site ?? (origin === ORIGIN ? "same-origin" : "cross-site"), ...(type ? { "content-type": type } : {}) },
      ...(form ? { body: new URLSearchParams(form).toString() } : multipart ? { body: multipart } : raw ? { body: Uint8Array.from(raw) } : {}) });
    return { status: res.status, headers: res.headers, bytes: Buffer.from(await res.arrayBuffer()) };
  };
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
const submission = () => `${Date.now()}.${randomUUID()}`;
/** The browser's upload form: a submission key and one file. */
const file = (bytes: Buffer, mime: string, key = submission()) => { const f = new FormData(); f.set("submission", key); f.set("file", new Blob([Uint8Array.from(bytes)], { type: mime }), "synthetic"); return f; };
type Call = Awaited<ReturnType<typeof gateway>>;
type Answer = Awaited<ReturnType<Call>>;
const SLOTS = [["personal-photo", "Personal photo", "PNG, JPEG", "image/png,image/jpeg"], ["resume", "CV", "PDF", "application/pdf"],
  ["civil-id-front", "Civil ID front", "PNG, JPEG", "image/png,image/jpeg"], ["civil-id-back", "Civil ID back", "PNG, JPEG", "image/png,image/jpeg"]] as const;
type Slot = typeof SLOTS[number][0];
const upload = (call: Call, persona: Persona, slot: string, bytes: Buffer, mime: string, key?: string, options: { origin?: string | null; site?: string } = {}) =>
  call(persona, `/profile/documents/${slot}/upload`, { method: "POST", multipart: file(bytes, mime, key), ...options });
const text = (answer: Answer) => answer.bytes.toString("utf8");
/** One slot of the documents page, from its row to the next. */
function slot(page: Answer, type: Slot): string {
  const html = text(page), start = html.indexOf(`<div id="document-${type}" class="p-row">`);
  assert.ok(start >= 0, `the page has the ${type} slot`);
  const next = html.indexOf('<div id="document-', start + 1);
  return html.slice(start, next < 0 ? html.indexOf("</dl>", start) : next);
}
/** The page's four slots: on file with format and size, View and Remove; or not uploaded with the accepted formats. */
function slots(page: Answer, onFile: Partial<Record<Slot, [string, number]>>, label: string) {
  assert.equal(page.status, 200, label);
  assert.equal(page.headers.get("cache-control"), "no-store", label);
  assert.ok(text(page).includes('<h1 id="documents-heading">My documents</h1>'), label);
  for (const [type, name, formats, accept] of SLOTS) {
    const row = slot(page, type), held = onFile[type];
    assert.ok(row.includes(`<dt>${name}</dt>`), `${label}: ${type} is named`);
    assert.ok(row.includes(`<form method="post" enctype="multipart/form-data" action="/profile/documents/${type}/upload"><input type="file" name="file" accept="${accept}">`), `${label}: ${type} has its upload form`);
    if (held) {
      assert.ok(row.includes(`<strong>On file</strong><p class="p-meta">${held[0]} · ${held[1]} bytes</p>`), `${label}: ${type} is on file as ${held[0]}, ${held[1]} bytes`);
      assert.ok(row.includes('type="submit">Replace</button>'), `${label}: ${type} offers Replace`);
      assert.ok(row.includes(`<a href="/profile/documents/${type}/remove">Remove</a><form method="post" action="/profile/documents/${type}/view"><button class="p-button" type="submit">View</button></form>`), `${label}: ${type} offers Remove and View`);
    } else {
      assert.ok(row.includes(`<strong>Not uploaded</strong><p class="p-meta">Accepted formats: ${formats}. Maximum size: 10 MiB.</p>`), `${label}: ${type} is not uploaded`);
      assert.ok(row.includes('type="submit">Upload</button>') && !row.includes("/view") && !row.includes("/remove"), `${label}: ${type} offers only Upload`);
    }
  }
}
/** The signed link View redirects to, as a path on this gateway. */
async function view(call: Call, persona: Persona, type: Slot): Promise<string> {
  const answer = await call(persona, `/profile/documents/${type}/view`, { method: "POST", form: {} });
  assert.equal(answer.status, 303, `View ${type}`);
  assert.equal(answer.headers.get("cache-control"), "no-store");
  const link = new globalThis.URL(answer.headers.get("location") ?? "");
  assert.equal(link.origin, ORIGIN, "the link is on this site");
  assert.match(link.pathname + link.search, /^\/private-documents\/delivery\?t=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, "a short signed link");
  return link.pathname + link.search;
}
/** A served document: the uploaded bytes, as a private, uncached, sandboxed attachment. */
function served(answer: Answer, bytes: Buffer, mime: string, label: string) {
  assert.equal(answer.status, 200, label);
  assert.deepEqual(answer.bytes, bytes, `${label}: the uploaded bytes`);
  assert.deepEqual([answer.headers.get("content-type"), answer.headers.get("cache-control"), answer.headers.get("content-disposition"), answer.headers.get("x-content-type-options"),
    answer.headers.get("content-security-policy"), answer.headers.get("referrer-policy")], [mime, "private, no-store", "attachment", "nosniff", "default-src 'none'; sandbox", "no-referrer"], label);
}
function refusedLink(answer: Answer, label: string) {
  assert.equal(answer.status, 403, label);
  assert.equal(text(answer), '{"error":"denied"}', label);
  assert.equal(answer.headers.get("cache-control"), "private, no-store", label);
}
/** The documents a person has in storage, and what was retired, exactly as stored (sorted by type and format, since storage order means nothing). */
async function documents(persona: Exclude<Persona, "unknown">) {
  const state = JSON.parse(await readFile(join(documentRoot, "state.json"), "utf8")) as { documents: { scope: { personId: string }; type: string; mime: string; size: number; data: string }[]; retired: { scope: { personId: string }; type: string; mime: string; size: number; data: string }[] };
  const mine = (rows: typeof state.documents) => rows.filter((row) => row.scope.personId === who[persona]).map(({ type, mime, size, data }) => ({ type, mime, size, data }))
    .sort((a, b) => a.type.localeCompare(b.type) || a.mime.localeCompare(b.mime));
  return { held: mine(state.documents), retired: mine(state.retired) };
}
const held = (type: Slot, mime: string, bytes: Buffer) => ({ type, mime, size: bytes.length, data: bytes.toString("base64") });
/** What a refusal is compared on: the stored and retired document arrays in full, and every row of the five compared tables, whole and unfiltered. */
async function stored() {
  const state = JSON.parse(await readFile(join(documentRoot, "state.json"), "utf8")) as { documents: unknown; retired: unknown };
  const rows = async (table: string) => (await pool.query<{ r: string }>(`SELECT t::text AS r FROM ${table} t ORDER BY t::text`)).rows.map((row) => row.r);
  return { documents: state.documents, retired: state.retired, principals: await rows("principals"), grants: await rows("grants"), sessions: await rows("login_sessions"),
    audits: await rows("authorization_mutation_audit"), profiles: await rows("person_profiles") };
}
const pageFor = (title: string, body: string) => `<main id="main" class="profile-ui"><div class="p-shell"><section class="p-main p-card p-stack"><a href="/profile/documents">Back to My documents</a>${title ? `<h1>${title}</h1>` : ""}<p role="alert">${body}</p>`;
function refusal(answer: Answer, status: number, title: string, body: string, label: string) {
  assert.equal(answer.status, status, label);
  assert.equal(answer.headers.get("cache-control"), "no-store", label);
  assert.ok(text(answer).includes(pageFor(title, body)), `${label}: ${text(answer).replace(/^[\s\S]*<main/, "<main").slice(0, 400)}`);
}

test("OWNDOCS_ACCEPT_NORMAL a person uploads, views, replaces and removes their own documents, and the page and storage show exactly that", async (t) => {
  const call = await gateway(t);
  assert.deepEqual(await documents("noor"), { held: [], retired: [] }, "Noor starts with no document");

  // An empty page: four slots, each with its accepted formats and an upload form, nothing to view or remove.
  slots(await call("noor", "/profile/documents"), {}, "the empty page");

  // Upload a photo, a CV and a civil ID front: each lands back on the page, on file with its format and size.
  const pdf = validPdf();
  for (const [type, bytes, mime] of [["personal-photo", validJpeg, "image/jpeg"], ["resume", pdf, "application/pdf"], ["civil-id-front", validPng, "image/png"]] as const) {
    const answer = await upload(call, "noor", type, bytes, mime);
    assert.deepEqual([answer.status, answer.headers.get("location"), answer.headers.get("cache-control")], [303, "/profile/documents", "no-store"], `upload ${type}`);
  }
  slots(await call("noor", "/profile/documents"), { "personal-photo": ["JPEG", validJpeg.length], resume: ["PDF", pdf.length], "civil-id-front": ["PNG", validPng.length] }, "after three uploads");
  assert.deepEqual(await documents("noor"), { held: [held("civil-id-front", "image/png", validPng), held("personal-photo", "image/jpeg", validJpeg), held("resume", "application/pdf", pdf)], retired: [] },
    "storage holds exactly the three uploaded files, byte for byte");

  // View: a short signed link that serves the uploaded bytes to Noor.
  const photoLink = await view(call, "noor", "personal-photo");
  served(await call("noor", photoLink), validJpeg, "image/jpeg", "the photo");
  const cvLink = await view(call, "noor", "resume");
  served(await call("noor", cvLink), pdf, "application/pdf", "the CV");

  // Replace the photo with a PNG: the page and the link show the new file; the old link no longer serves anything; the
  // old file is retired, not kept as current. Sending the same form again writes nothing more.
  const key = submission();
  assert.equal((await upload(call, "noor", "personal-photo", validPng, "image/png", key)).status, 303, "replace the photo");
  slots(await call("noor", "/profile/documents"), { "personal-photo": ["PNG", validPng.length], resume: ["PDF", pdf.length], "civil-id-front": ["PNG", validPng.length] }, "after the replace");
  served(await call("noor", await view(call, "noor", "personal-photo")), validPng, "image/png", "the new photo");
  refusedLink(await call("noor", photoLink), "the old photo's link");
  refusal(await upload(call, "noor", "personal-photo", validPng, "image/png", key), 409, "Personal photo", "Your documents changed, try again.", "the same form sent again");
  assert.deepEqual(await documents("noor"), { held: [held("civil-id-front", "image/png", validPng), held("personal-photo", "image/png", validPng), held("resume", "application/pdf", pdf)],
    retired: [held("personal-photo", "image/jpeg", validJpeg)] }, "the PNG is current and the JPEG is retired; the resend added nothing");

  // Remove the CV: a confirmation page with a signed stamp, then the post removes it once.
  const confirm = await call("noor", "/profile/documents/resume/remove");
  assert.equal(confirm.status, 200);
  assert.ok(text(confirm).includes('<a href="/profile/documents">Cancel</a><h1>Remove your CV?</h1><p>Staff and employers will no longer see it.</p><form method="post" action="/profile/documents/resume/remove">'), "the confirmation names the document");
  const stamp = /name="stamp" value="([A-Za-z0-9_-]{43})"/.exec(text(confirm))?.[1], again = /name="submission" value="(\d{13}\.[0-9a-f-]{36})"/.exec(text(confirm))?.[1];
  assert.ok(stamp && again, "the confirmation carries a stamp and a submission key");
  const removed = await call("noor", "/profile/documents/resume/remove", { method: "POST", form: { stamp, submission: again } });
  assert.deepEqual([removed.status, removed.headers.get("location"), removed.headers.get("cache-control")], [303, "/profile/documents", "no-store"], "remove the CV");
  slots(await call("noor", "/profile/documents"), { "personal-photo": ["PNG", validPng.length], "civil-id-front": ["PNG", validPng.length] }, "after the removal");
  refusedLink(await call("noor", cvLink), "the removed CV's link");
  const nothing = await call("noor", "/profile/documents/resume/view", { method: "POST", form: {} });
  assert.deepEqual([nothing.status, nothing.headers.get("location")], [303, "/profile/documents"], "View on a removed document goes back to the page");
  refusal(await call("noor", "/profile/documents/resume/remove", { method: "POST", form: { stamp, submission: again } }), 409, "", "This document changed, check it and try again.", "the same removal sent again");
  assert.deepEqual(await documents("noor"), { held: [held("civil-id-front", "image/png", validPng), held("personal-photo", "image/png", validPng)],
    retired: [held("personal-photo", "image/jpeg", validJpeg), held("resume", "application/pdf", pdf)] }, "the CV is retired and nothing else changed");
});

test("OWNDOCS_ACCEPT_DENIED no session, someone else, another site, a wrong or oversized file, a stale stamp and other methods are each refused and change no document", async (t) => {
  const call = await gateway(t);
  // Sara's own photo, uploaded here so this journey stands alone.
  assert.equal((await upload(call, "sara", "personal-photo", validJpeg, "image/jpeg")).status, 303, "Sara uploads her photo");
  const saraLink = await view(call, "sara", "personal-photo");
  const before = await stored();
  const saraBefore = await documents("sara");

  // Signed out and an unknown session: the sign-in answer, the same bytes for both, on every route.
  for (const [path, method, title, body] of [["/profile/documents", "GET", "", ""], ["/profile/documents/personal-photo/upload", "POST", "Personal photo", "Sign in to upload your document."],
    ["/profile/documents/personal-photo/view", "POST", "", "Sign in to manage your documents."], ["/profile/documents/personal-photo/remove", "GET", "", "Sign in to manage your documents."]] as const) {
    const options = { method, ...(path.endsWith("/upload") ? { multipart: file(validPng, "image/png") } : method === "POST" ? { form: {} } : {}) };
    const out = await call(null, path, options);
    assert.equal(out.status, 401, `signed out ${path}`);
    if (path === "/profile/documents") assert.ok(text(out).includes('<p role="status">Sign in to view your documents</p><a class="p-button p-primary" href="/login/universe?return_to='), "the page asks to sign in");
    else refusal(out, 401, title, body, `signed out ${path}`);
    const unknown = await call("unknown", path, { method, ...(path.endsWith("/upload") ? { multipart: file(validPng, "image/png") } : method === "POST" ? { form: {} } : {}) });
    assert.deepEqual([unknown.status, text(unknown)], [401, text(out)], `an unknown session gets the same answer for ${path}`);
  }

  // Someone else: Omar sees none of Sara's documents, and Sara's signed link serves Noor and Omar nothing.
  slots(await call("omar", "/profile/documents"), {}, "Omar's page while Sara has a photo");
  refusedLink(await call("noor", saraLink), "Sara's link used by Noor");
  refusedLink(await call("omar", saraLink), "Sara's link used by Omar");
  refusedLink(await call(null, saraLink), "Sara's link signed out");
  const forged = saraLink.replace(/\.([A-Za-z0-9_-])/, (_, c: string) => `.${c === "A" ? "B" : "A"}`);
  refusedLink(await call("sara", forged), "a link with a changed signature");

  // Another site: an upload, a view and a removal from another Origin, with no Origin, or marked cross-site.
  for (const [origin, site] of [["https://elsewhere.test.invalid", "same-origin"], [null, "same-origin"], [ORIGIN, "cross-site"]] as const) {
    refusal(await upload(call, "sara", "resume", validPdf(), "application/pdf", undefined, { origin, site }), 403, "CV", "This upload must come from My documents.", `upload from ${origin} (${site})`);
    refusal(await call("sara", "/profile/documents/personal-photo/view", { method: "POST", form: {}, origin, site }), 403, "", "This action must come from My documents.", `view from ${origin} (${site})`);
    refusal(await call("sara", "/profile/documents/personal-photo/remove", { method: "POST", form: { stamp: "x", submission: submission() }, origin, site }), 403, "", "This action must come from My documents.", `remove from ${origin} (${site})`);
  }

  // A wrong file: a format the slot does not take, a file whose bytes are not its declared format, a bad submission key,
  // a file over the limit, and no file at all.
  refusal(await upload(call, "sara", "resume", validPng, "image/png"), 400, "CV", "Choose a valid file in an accepted format.", "a PNG as a CV");
  refusal(await upload(call, "sara", "civil-id-back", validJpeg, "image/png"), 400, "Civil ID back", "Choose a valid file in an accepted format.", "JPEG bytes declared as PNG");
  refusal(await upload(call, "sara", "civil-id-back", validPng, "image/png", "not-a-key"), 400, "Civil ID back", "Choose a valid file in an accepted format.", "a bad submission key");
  refusal(await upload(call, "sara", "civil-id-back", Buffer.concat([validPng, Buffer.alloc(10 * 1024 * 1024)]), "image/png"), 400, "Civil ID back", "Choose a valid file in an accepted format.", "a file just over 10 MiB");
  const huge = await upload(call, "sara", "civil-id-back", Buffer.alloc(10 * 1024 * 1024 + 70 * 1024, 1), "image/png");
  refusal(huge, 413, "Civil ID back", "The file is too large. The maximum size is 10 MiB.", "a body over the limit");
  assert.equal(huge.headers.get("connection"), "close", "an oversized upload closes the connection");
  const boundary = `----c04${randomUUID().replaceAll("-", "")}`;
  const empty = await call("sara", "/profile/documents/civil-id-back/upload", { method: "POST", raw: Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="submission"\r\n\r\n${submission()}\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename=""\r\nContent-Type: application/octet-stream\r\n\r\n\r\n--${boundary}--\r\n`), contentType: `multipart/form-data; boundary=${boundary}` });
  refusal(empty, 400, "Civil ID back", "Choose a file first.", "no file chosen");

  // A stale or forged stamp, and a removal of something not on file, remove nothing.
  refusal(await call("sara", "/profile/documents/personal-photo/remove", { method: "POST", form: { stamp: "A".repeat(43), submission: submission() } }), 409, "", "This document changed, check it and try again.", "a forged stamp");
  refusal(await call("sara", "/profile/documents/resume/remove"), 409, "", "This document changed, check it and try again.", "removing a CV that is not on file");

  // Other methods and routes: the page is GET and HTML only; uploads and views are POST; an unknown slot does not exist.
  for (const [method, path, accept] of [["POST", "/profile/documents", "text/html"], ["GET", "/profile/documents", "application/json"], ["DELETE", "/profile/documents", "text/html"]] as const) {
    const answer = await call("sara", path, { method, accept, ...(method === "POST" ? { form: {} } : {}) });
    assert.deepEqual([answer.status, answer.headers.get("content-type"), text(answer)], [404, "application/json", '{"error":"not_found"}'], `${method} ${path} as ${accept}`);
  }
  for (const [method, path] of [["GET", "/profile/documents/resume/upload"], ["PUT", "/profile/documents/resume/upload"], ["GET", "/profile/documents/personal-photo/view"],
    ["DELETE", "/profile/documents/personal-photo/remove"], ["POST", "/profile/documents/passport/upload"], ["POST", "/profile/documents/passport/view"]] as const) {
    const answer = await call("sara", path, { method, ...(method === "POST" ? { form: {} } : {}) });
    assert.deepEqual([answer.status, answer.headers.get("cache-control"), answer.bytes.length], [404, "no-store", 0], `${method} ${path}`);
  }

  // None of the refusals above changed the document or retired arrays, or a row of principals, grants, sessions, audits
  // or profiles; Sara's photo is still hers and still served to her. No other storage field or side effect is compared.
  assert.deepEqual(await stored(), before, "the document and retired arrays and the five compared tables are unchanged by the refusals");
  assert.deepEqual(saraBefore, { held: [held("personal-photo", "image/jpeg", validJpeg)], retired: [] });
  served(await call("sara", await view(call, "sara", "personal-photo")), validJpeg, "image/jpeg", "Sara's photo, still");
});
