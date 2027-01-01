import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row O-06, a company's notes (/organization/:orgId/notes and one note).
// It is not release verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// database of its own (helpers/isolated-import-database): created on the DATABASE_URL server, proven new and empty
// before any write, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards even
// if setup or a close fails. Notes are StudentHub's own: who may read and add them is decided only by the real wiring
// (organizationNoteDecision inside PostgresOrganizationNotesStore, after its organization liveness check). A note is
// added through the page's own preview and confirm forms, with the safe-write token the preview issues.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const page = (org: string, rest = "") => `/organization/${org}/notes${rest}`;
// The tables the pages read or write: notes and their write audit, organizations and their deletions, people, grants
// and sessions.
const WATCHED = ["organization_notes", "authorization_mutation_audit", "organizations", "organization_deletions", "principals", "grants", "login_sessions"] as const;
/** Other companies' notes: none may appear on Sultan Co's pages. */
const NEVER = ["Kids corner opening", "Outside Co asked", "Gone Co note"];
const TOKEN_KEYS = ["changeSetDigest", "expectedBeforeDigest", "expiresAt", "issuedAt", "mac", "principalRef", "tokenId"];

type Persona = "staff" | "admin" | "owner" | "recruiter" | "finance" | "ownerX" | "person" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
const notes = {} as Record<"met" | "called" | "task" | "kids" | "outside" | "gone", string>;

/** Row count and an order-independent hash of every watched table. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of WATCHED) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
const noteRows = async (org: string) => (await pool.query<{ author: string; body: string; type: string }>(
  "SELECT author_principal_id AS author, body, note_type AS type FROM organization_notes WHERE org_id=$1 ORDER BY id", [org])).rows;

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(BASE_URL, "o06", (drop) => { dropDb = drop; }, "org_notes_acceptance_");
  pool = db.pool;
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM organization_notes) AS n")).rows, [{ g: 0, n: 0 }],
    "the suite's own database starts with no grant and no note");
  // root is StudentHub (the operator). Sultan Co (P) sits under it, with its sub-companies Sultan Kids (C) and Sultan
  // Empty (E, no notes). Outside Co (X) is another company. Gone Co (D) was deleted.
  await pool.query(`INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','Sultan Co','root'),('C','Sultan Kids','P'),
    ('E','Sultan Empty','P'),('X','Outside Co','root'),('D','Gone Co','root')`);
  await pool.query("INSERT INTO organization_deletions(org_id,receipt_ref) VALUES ('D',$1)", ["d".repeat(64)]);
  // Sultan Co's three notes: the oldest first, then two at the same instant (the later id is newer). One note at each
  // other company.
  for (const [key, org, type, body, at] of [
    ["met", "P", "internal_note", "Met the owner at the Avenues branch.", "2026-11-01T08:00:00Z"],
    ["called", "P", "phone_call", "Called about December hiring.\nAsked for <two> cashiers & a lead.", "2026-11-15T09:30:00Z"],
    ["task", "P", "task", "Send the contract renewal.", "2026-11-15T09:30:00Z"],
    ["kids", "C", "meeting", "Kids corner opening in January.", "2026-11-20T10:00:00Z"],
    ["outside", "X", "email", "Outside Co asked for a quote.", "2026-11-20T10:00:00Z"],
    ["gone", "D", "internal_note", "Gone Co note.", "2026-11-20T10:00:00Z"],
  ] as const) {
    notes[key] = String((await pool.query<{ id: string }>("INSERT INTO organization_notes(org_id,author_principal_id,body,receipt_ref,note_type,created_at) VALUES($1,'stf',$2,$3,$4,$5) RETURNING id",
      [org, body, randomBytes(32).toString("hex"), type, at])).rows[0]!.id);
  }
  const people = { staff: "stf", admin: "adm", owner: "own", recruiter: "rec", finance: "fin", ownerX: "ownx", person: "amal" } as const;
  for (const id of Object.values(people)) await pool.query("INSERT INTO principals(id) VALUES($1)", [id]);
  await pool.query(`INSERT INTO grants(principal_id,org_id,role,scope) VALUES ('stf','root','staff','subtree'),('adm','root','admin','subtree'),
    ('own','P','org-owner','subtree'),('rec','P','recruiter','subtree'),('fin','P','finance','subtree'),('ownx','X','org-owner','subtree'),('amal','P','candidate','self')`);
  for (const [persona, id] of Object.entries(people)) { sessions[persona as Persona] = token(); await logins!.sessions.put({ id: sessions[persona as Persona], personId: id }); }
  sessions.unknown = token();
});
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

/** The gateway; without a safe-write key the notes service is not wired at all. */
async function gateway(t: TestContext, signing = true) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`, ...(signing ? { SAFE_WRITE_SIGNING_KEY: randomBytes(32).toString("base64") } : {}),
  };
  const runtime = createRuntimeLoginFromEnv(env)!;
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  t.after(async () => { try { server.closeAllConnections(); server.close(); } finally { await runtime.close(); } });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const call = (persona: Persona | null, path: string, method = "GET", form?: Record<string, string> | string, origin = ORIGIN, type = "application/x-www-form-urlencoded") =>
    fetch(base + path, { method, redirect: "manual",
      headers: { accept: "text/html", ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin, "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site",
        ...(form === undefined ? {} : { "content-type": type }) },
      ...(form === undefined ? {} : { body: typeof form === "string" ? form : new URLSearchParams(form).toString() }) });
  /** A page with the given status, never cached, with no other company's note. */
  const shown = async (persona: Persona | null, path: string, status = 200, form?: Record<string, string> | string, never: readonly string[] = NEVER, origin = ORIGIN) => {
    const res = await call(persona, path, form === undefined ? "GET" : "POST", form, origin);
    assert.equal(res.status, status, `${persona} ${path}: ${res.status}`);
    assert.equal(res.headers.get("cache-control"), "no-store", `${persona} ${path}: never cached`);
    const html = await res.text();
    for (const word of never) assert.equal(html.includes(word), false, `${persona} ${path}: ${word} never shows`);
    return html;
  };
  return { call, shown };
}
const item = (org: string, id: string, type: string, at: string, text: string) => `<li><a href="/organization/${org}/notes/${id}"><strong>${type}</strong></a> <time datetime="${at}">${at}</time><p>${text}</p></li>`;
/** The hidden fields of a preview page's confirm form. */
function hidden(html: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [, name, value] of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g))
    out[name!] = value!.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&amp;", "&");
  return out;
}

test("ORG_NOTES_ACCEPT_NORMAL StudentHub staff read a company's notes newest first, each on its own page, and add a note through preview and confirm, once", async (t) => {
  const { call, shown } = await gateway(t);
  const held = await snapshot();
  // The list: Sultan Co's three notes, newest first (the later id first at the same instant), escaped; no other company's.
  const list = `<ol>${item("P", notes.task, "Task", "2026-11-15T09:30:00.000Z", "Send the contract renewal.")}${item("P", notes.called, "Phone call", "2026-11-15T09:30:00.000Z", "Called about December hiring.\nAsked for &lt;two&gt; cashiers &amp; a lead.")}${item("P", notes.met, "Internal note", "2026-11-01T08:00:00.000Z", "Met the owner at the Avenues branch.")}</ol>`;
  for (const persona of ["staff", "admin"] as const) {
    const html = await shown(persona, page("P"));
    assert.ok(html.includes(`<nav aria-label="Breadcrumb"><a href="/organization/P">Company</a></nav><h1>Notes</h1>${list}<section><h2>Add a note</h2><form method="post" action="/organization/P/notes/preview">`), `${persona}: the three notes, newest first, whole`);
  }
  assert.ok((await shown("staff", page("C"), 200, undefined, NEVER.filter((w) => w !== "Kids corner opening"))).includes(`<ol>${item("C", notes.kids, "Meeting", "2026-11-20T10:00:00.000Z", "Kids corner opening in January.")}</ol>`), "Sultan Kids' note");
  assert.ok((await shown("staff", page("E"))).includes("<h1>Notes</h1><p>No notes yet.</p>"), "an empty company says so");
  // One note on its own page; another company's note, an unknown id and a path that is not an id are not found.
  assert.ok((await shown("staff", page("P", `/${notes.called}`))).includes(`<nav aria-label="Breadcrumb"><a href="/organization/P">Company</a> <a href="/organization/P/notes">Notes</a></nav><h1>Phone call</h1><time datetime="2026-11-15T09:30:00.000Z">2026-11-15T09:30:00.000Z</time><p style="white-space: pre-wrap">Called about December hiring.\nAsked for &lt;two&gt; cashiers &amp; a lead.</p>`), "the phone call's page, whole");
  for (const rest of [`/${notes.kids}`, `/${notes.outside}`, "/999999", "/abc", "/0"]) await shown("staff", page("P", rest), 404);
  const head = await call("staff", page("P"), "HEAD");
  assert.deepEqual([head.status, head.headers.get("cache-control"), await head.text()], [200, "no-store", ""], "HEAD answers without a body");
  assert.deepEqual(await snapshot(), held, "reading the pages left the seven watched tables unchanged");

  // Adding a note: the preview shows it and carries a token; confirming saves it once, as a phone call by staff.
  const preview = await shown("staff", page("P", "/preview"), 200, { field: "note_phone_call", value: "Agreed on two cashiers from January." });
  assert.ok(preview.includes(`<h1>Preview note</h1><dl><div><dt>Type</dt><dd>Phone call</dd></div><div><dt>Note</dt><dd>Agreed on two cashiers from January.</dd></div></dl><form method="post" action="/organization/P/notes/confirm">`), "the preview, whole");
  const form = hidden(preview);
  assert.deepEqual(Object.keys(form).sort(), ["field", "value", ...TOKEN_KEYS.map((k) => `token.${k}`)].sort(), "the confirm form carries the note and its token");
  assert.deepEqual(await snapshot(), held, "a preview left the seven watched tables unchanged");
  const saved = await call("staff", page("P", "/confirm"), "POST", form);
  assert.deepEqual([saved.status, saved.headers.get("location"), saved.headers.get("cache-control")], [303, "/organization/P/notes?saved=note", "no-store"], "saved, back to the notes");
  assert.deepEqual(await noteRows("P"), [
    { author: "stf", body: "Met the owner at the Avenues branch.", type: "internal_note" },
    { author: "stf", body: "Called about December hiring.\nAsked for <two> cashiers & a lead.", type: "phone_call" },
    { author: "stf", body: "Send the contract renewal.", type: "task" },
    { author: "stf", body: "Agreed on two cashiers from January.", type: "phone_call" }], "one new phone call by staff");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM authorization_mutation_audit WHERE operation='organization.note.safe_write'")).rows[0].n, 1, "one audit row for the write");
  const after = await shown("staff", page("P", "?saved=note"));
  const added = String((await pool.query<{ id: string }>("SELECT id FROM organization_notes WHERE org_id='P' AND body=$1", ["Agreed on two cashiers from January."])).rows[0]!.id);
  assert.ok(after.includes(`<h1>Notes</h1><section class="notice" role="status"><strong>Note saved.</strong></section><ol><li><a href="/organization/P/notes/${added}"><strong>Phone call</strong></a> <time`), "the saved notice, the new note first, linked to its page");
  assert.ok(after.includes("<p>Agreed on two cashiers from January.</p></li>"), "the new note");
  // The same token again is refused and the seven watched tables stay unchanged.
  const before = await snapshot();
  assert.ok((await shown("staff", page("P", "/confirm"), 409, form)).includes("This note was already saved or its preview expired."), "a token works once");
  assert.deepEqual(await snapshot(), before, "the replay left the seven watched tables unchanged");
});

test("ORG_NOTES_ACCEPT_DENIED a company's own people, another company, a person, the operator's own page, a deleted company and unknown ones can't read or add notes; signed out, cross-site, malformed and tampered requests are refused and change nothing", async (t) => {
  const { call, shown } = await gateway(t);
  const held = await snapshot();
  const expected = await shown("staff", page("nope"), 404);
  const refusals: Array<[Persona, string]> = [];
  for (const persona of ["owner", "recruiter", "finance", "ownerX", "person"] as const) refusals.push([persona, page("P")], [persona, page("P", `/${notes.met}`)]);
  refusals.push(["staff", page("root")], ["admin", page("root")], ["staff", page("D")], ["staff", page("D", `/${notes.gone}`)], ["staff", page("nope", `/${notes.met}`)],
    ["staff", "/organization/%E0%A4%A/notes"], ["staff", "/organization/a%20b/notes"]);
  for (const [persona, path] of refusals) assert.equal(await shown(persona, path, 404), expected, `${persona} ${path}: the same bytes as a company that does not exist`);
  const note = { field: "note", value: "Should not be saved." };
  for (const persona of ["owner", "recruiter", "ownerX"] as const) assert.equal(await shown(persona, page("P", "/preview"), 404, note), expected, `${persona} can't preview a note`);
  assert.equal(await shown("staff", page("D", "/preview"), 404, note), expected, "no note for a deleted company");
  for (const path of [page("P"), page("P", `/${notes.met}`), page("P", "/preview")]) {
    const signIn = await shown(null, path, 401, path.endsWith("/preview") ? note : undefined);
    assert.equal(await shown("unknown", path, 401, path.endsWith("/preview") ? note : undefined), signIn, `an unknown session ${path}`);
  }
  for (const query of ["?x=1", "?saved=other", "?saved=note&saved=note"]) assert.ok((await shown("staff", page("P", query), 400)).includes("<h1>Invalid note</h1>"), `${query}: not a page`);
  assert.ok((await shown("staff", page("P", `/${notes.met}?x=1`), 400)).includes("<h1>Invalid note</h1>"), "a query string on a note");
  assert.ok((await shown("staff", page("P", "/preview"), 403, note, NEVER, "https://elsewhere.test.invalid")).includes("This note must be added from StudentHub itself."), "a cross-site preview");
  for (const bad of [{ field: "note", value: "  " }, { field: "note_gossip", value: "Unknown type." }, "field=note", "field=note&value=a&extra=1"])
    assert.ok((await shown("staff", page("P", "/preview"), 400, bad)).includes("<h1>Invalid note</h1>"), `${JSON.stringify(bad)}: not a note`);
  const json = await call("staff", page("P", "/preview"), "POST", JSON.stringify(note), ORIGIN, "application/json");
  assert.equal(json.status, 400, "a JSON body on the form"); await json.arrayBuffer();
  // A token for one note can't save another, or a note at another company.
  const form = hidden(await shown("staff", page("P", "/preview"), 200, { field: "note", value: "The previewed text." }));
  assert.ok((await shown("staff", page("P", "/confirm"), 409, { ...form, value: "Different text." })).includes("This note was already saved or its preview expired."), "a changed note");
  assert.ok((await shown("staff", page("C", "/confirm"), 409, form, [])).includes("This note was already saved or its preview expired."), "another company");
  assert.equal(await shown("owner", page("P", "/confirm"), 404, form), expected, "the owner can't use staff's token");
  // The pages' other methods are not theirs and fall through to the gateway's answer for an unknown route.
  for (const method of ["PUT", "DELETE"]) for (const path of [page("P"), page("P", `/${notes.met}`)]) {
    const res = await call("staff", path, method), other = await call("staff", "/not-a-route", method);
    assert.ok(res.status >= 400, `${method} ${path} is refused`);
    assert.deepEqual([res.status, await res.text()], [other.status, await other.text()], `${method} ${path}: the same answer as an unknown route`);
  }
  assert.deepEqual(await snapshot(), held, "no denied call changed the seven watched tables");
});

test("ORG_NOTES_ACCEPT_OFF without a safe-write key the notes pages answer unavailable, even to staff", async (t) => {
  const { shown } = await gateway(t, false);
  for (const path of [page("P"), page("P", `/${notes.met}`)]) {
    const html = await shown("staff", path, 503);
    assert.ok(html.includes("<h1>Notes unavailable</h1>"), `${path}: unavailable`);
    assert.equal(html.includes("Met the owner"), false, `${path}: no note`);
  }
});
