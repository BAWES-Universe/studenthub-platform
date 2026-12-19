import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { errorPage } from "../../../apps/gateway/src/shell/error-pages.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row A-29, the platform events page (/platform/events) over the dormant
// analytics bus (packages/comms/src/event-bus.ts). It is not release verification, and it proves dormant behaviour
// only: both analytics services are off until the owner's decision D-OP1, the consent rule and the field rules are the
// proposal for D5, and nothing is sent.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions, grants in
// PostgreSQL) runs over a synthetic fixture in a database of its own. An operator admin reads the page and previews
// every legacy event name: each preview carries the event name, a fixed time and a made-up id, and neither service is
// handed it. Nothing is written anywhere. Everyone else, any other method and any other query get the gateway's
// not-found answer byte for byte. Each test stands alone.

const BASE_URL = process.env.DATABASE_URL ?? "";
let URL = "";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `evacc-${randomUUID().slice(0, 8)}`;
const PAGE = "/platform/events";
const NOT_FOUND_JSON = '{"ok":false,"error":"not_found"}';
// The page's facts, pinned as literal values rather than read from the module under test.
const SINKS = [["segment", "Segment", "INT-18"], ["mixpanel", "Mixpanel", "INT-17"]] as const;
const FIELDS = ["event", "occurredAt", "subjectId"];
const SAMPLE = { occurredAt: "2026-01-01T00:00:00.000Z", subjectId: "example-subject-id" };
const EVENTS = [
  "Bank Transaction from Xero", "Campaign Created", "Candidate Application Received", "Candidate Invitation Accepted",
  "Candidate Invitation Rejected", "Candidate Invited", "Candidate Profile Completed", "Candidate Profile Created",
  "Candidate Profile Updated", "Candidate Transfer Paid", "Company Profile Created", "Company Profile Updated",
  "Company Registration Request Created", "Expense Added", "Fulltimer Created", "Fulltimer Updated", "Payable Candidates",
  "Recruitment Report", "Request Activity Added", "Request Created", "Request Updated", "Request added",
  "Request marked as delivered", "Request updated", "Staff Created v2", "Staff Updated v2", "Story Created", "Story Updated",
  "Suggestion Created", "Suggestion Updated", "Ticket Added", "Ticket Resolved", "Ticket Started",
  "Transfer Created", "Transfer Locked", "Transfer Marked As Payment Received", "Transfer Updated",
];
// What legacy sent to analytics that must never appear: these field names are listed as refused, never as carried.
const REFUSED = ["name", "email", "age", "gender", "university", "country", "description", "ticketDescription", "text", "message", "chat"];
const OFF = "Not sent: this service is off";

type Persona = "admin" | "staff" | "companyAdmin" | "nobody";
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore;
const who = {} as Record<Persona, string>;
const sessions = {} as Record<Persona | "unknown", string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  // A mutation harness names the database before it spawns this run (ACCEPTANCE_RUN_DATABASE), so it can drop it if this run never ends.
  db = await isolatedImportDatabase(BASE_URL, "a29", (drop) => { dropDb = drop; }, "events_acceptance_", process.env.ACCEPTANCE_RUN_DATABASE);
  pool = db.pool;
  URL = db.own(db.url);
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(URL) });
  if (!(await pool.query("SELECT 1 FROM organizations WHERE id = $1", [ROOT])).rowCount) await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  const company = `${TAG}-company`;
  await authz.upsertOrganization(createOrganization({ id: company, name: `Company ${TAG}`, parentId: ROOT } as never));
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM grants WHERE org_id = 'root' AND role = 'admin'")).rows[0].n, 0, "the suite's own database starts with no root admin");
  for (const key of ["admin", "staff", "companyAdmin", "nobody"] as const) {
    who[key] = `${TAG}-${key}-${randomUUID()}`;
    await authz.registerPrincipal(createPrincipal({ id: who[key], pbuuids: [], email: `${who[key]}@example.invalid` }));
    sessions[key] = token(); await logins.sessions.put({ id: sessions[key], personId: who[key] });
  }
  await authz.grantMany(who.admin, [{ orgId: ROOT, role: "admin", scope: "subtree" }]);
  await authz.grantMany(who.staff, [{ orgId: ROOT, role: "staff", scope: "subtree" }]);
  await authz.grantMany(who.companyAdmin, [{ orgId: company, role: "admin", scope: "subtree" }]);
  sessions.unknown = token();
});
after(async () => {
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(URL), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`,
  };
  const runtime = createRuntimeLoginFromEnv(env)!;
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  t.after(async () => { server.closeAllConnections(); server.close(); await runtime.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  return async (persona: Persona | "unknown" | null, path: string, { method = "GET", accept = "text/html" }: { method?: string; accept?: string } = {}) => {
    const hasBody = method !== "GET" && method !== "HEAD";
    const res = await fetch(base + path, { method, redirect: "manual",
      headers: { accept, ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin: ORIGIN, "sec-fetch-site": "same-origin",
        ...(hasBody ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
      ...(hasBody ? { body: "sink=segment&enabled=on" } : {}) });
    return { status: res.status, headers: res.headers, text: await res.text() };
  };
}
type Call = Awaited<ReturnType<typeof gateway>>;
type Answer = Awaited<ReturnType<Call>>;
const esc = (v: string) => v.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const preview = (event: string) => `${PAGE}?preview=${encodeURIComponent(event)}`;

/** Every table's exact rows, as text, so a test can show that reading the page wrote nothing anywhere. */
async function everyRow(): Promise<Record<string, string[]>> {
  const tables = (await pool.query<{ t: string }>("SELECT quote_ident(table_name) AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name")).rows.map(r => r.t);
  const all: Record<string, string[]> = {};
  for (const t of tables) all[t] = (await pool.query<{ r: string }>(`SELECT x::text AS r FROM ${t} x ORDER BY 1`)).rows.map(r => r.r);
  return all;
}
/** The page never offers a way to change anything, and never shows a refused field as one an event carries. */
function changesNothing(answer: Answer, label: string) {
  assert.doesNotMatch(answer.text, /<form|<input|<button|method="post"/i, `${label} has no way to change anything`);
}
function isOk(answer: Answer, type: "html" | "json", label: string) {
  assert.equal(answer.status, 200, label);
  assert.equal(answer.headers.get("content-type"), type === "html" ? "text/html; charset=utf-8" : "application/json", label);
  assert.equal(answer.headers.get("cache-control"), "no-store", label);
  assert.equal(answer.headers.get("vary"), "Accept", label);
}
function isNotFound(answer: Answer, accept: string, label: string) {
  assert.equal(answer.status, 404, label);
  assert.equal(answer.text, accept === "text/html" ? errorPage("not-found").html : NOT_FOUND_JSON, label);
}
const listItems = (html: string, heading: string) => {
  const at = html.indexOf(`<h2>${heading}</h2>`); assert.ok(at >= 0, heading);
  const list = html.slice(html.indexOf("<ul>", at), html.indexOf("</ul>", at));
  return [...list.matchAll(/<li><code>([^<]*)<\/code><\/li>/g)].map(m => m[1]);
};

test("EVENTS_ACCEPT_NORMAL an operator admin reads the bus as it is: both services off, consent required with no records, identifier fields only, every legacy event", async (t) => {
  const call = await gateway(t);
  const rows = await everyRow();

  const page = await call("admin", PAGE);
  isOk(page, "html", "the page");
  assert.ok(page.text.includes("<h1>Events</h1>"));
  assert.ok(page.text.includes('<p class="status-warn" role="status">Analytics is off. No event leaves StudentHub until the owner decides which analytics service, if any, is kept, and how consent works.</p>'), "the page says analytics is off");
  assert.deepEqual([...page.text.matchAll(/<tr><th scope="row">([^<]*)<\/th><td>(.*?)<\/td><td><a class="text-link" href="\/platform\/integrations\/([^"]*)">([^<]*)<\/a><\/td><\/tr>/g)].map(m => [m[1], m[2], m[3], m[4]]),
    SINKS.map(([, name, int]) => [name, "<strong>Off</strong>", int, int]), "both services, off, each linked to its integration");
  assert.ok(page.text.includes("<h2>Consent</h2><p>No event is sent about a person or company without their analytics consent record. StudentHub has no consent records yet, so no event would be sent even with a service on.</p>"));
  assert.deepEqual(listItems(page.text, "What an event may carry"), FIELDS, "exactly the identifier fields");
  const refused = listItems(page.text, "Refused by name");
  for (const field of REFUSED) assert.ok(refused.includes(field), `${field} is listed as refused`);
  for (const field of FIELDS) assert.ok(!refused.includes(field), `${field} is not both carried and refused`);
  assert.deepEqual([...page.text.matchAll(/<li><a class="text-link" href="\/platform\/events\?preview=([^"]*)">([^<]*)<\/a><\/li>/g)].map(m => [decodeURIComponent(m[1]!), m[2]]),
    EVENTS.map(e => [e, esc(e)]), "every legacy event name, each with its preview link, and no webhook test call");
  assert.ok(page.text.includes('<p><a class="text-link" href="/platform/integrations">Integrations</a></p>'));
  changesNothing(page, "the page");

  const json = await call("admin", PAGE, { accept: "application/json" });
  isOk(json, "json", "the JSON");
  const body = JSON.parse(json.text) as Record<string, unknown>;
  assert.deepEqual(body, { status: "ok", sinks: SINKS.map(([id, name, integration]) => ({ id, name, integration, enabled: false })),
    consent: { required: true, records: 0 }, allowedFields: FIELDS, forbiddenFields: body.forbiddenFields, events: EVENTS }, "the JSON: both services off, consent required with no records, the fields and the events");
  for (const field of REFUSED) assert.ok((body.forbiddenFields as string[]).includes(field), `JSON lists ${field} as refused`);

  for (const accept of ["text/html", "application/json"]) {
    const head = await call("admin", PAGE, { method: "HEAD", accept });
    isOk(head, accept === "text/html" ? "html" : "json", `HEAD ${accept}`);
    assert.equal(head.text, "");
  }
  assert.deepEqual(await everyRow(), rows, "reading the page writes nothing anywhere");
});

test("EVENTS_ACCEPT_PREVIEW every legacy event previews as its name, a fixed time and a made-up id, and neither service is handed it", async (t) => {
  const call = await gateway(t);
  const rows = await everyRow();
  for (const event of EVENTS) {
    const json = await call("admin", preview(event), { accept: "application/json" });
    isOk(json, "json", `${event} preview JSON`);
    assert.deepEqual((JSON.parse(json.text) as { preview: unknown }).preview, { event, payload: { event, ...SAMPLE },
      sinks: [{ sink: "segment", outcome: "sink_off" }, { sink: "mixpanel", outcome: "sink_off" }] }, `${event}: identifiers only, both services off`);
    const page = await call("admin", preview(event));
    isOk(page, "html", `${event} preview page`);
    assert.ok(page.text.includes(`<h2 id="preview-title">Preview: ${esc(event)}</h2>`), `${event} preview heading`);
    assert.ok(page.text.includes("<p>A made-up event run through the bus as it is now. Nothing was sent.</p>"));
    const carried = [...page.text.matchAll(/<tr><th scope="row"><code>([^<]*)<\/code><\/th><td><code>([^<]*)<\/code><\/td><\/tr>/g)].map(m => [m[1], m[2]]);
    assert.deepEqual(carried, [["event", esc(event)], ["occurredAt", SAMPLE.occurredAt], ["subjectId", SAMPLE.subjectId]], `${event}: the carried fields`);
    assert.deepEqual([...page.text.matchAll(/<tr><th scope="row">(Segment|Mixpanel)<\/th><td>([^<]*)<\/td><\/tr>/g)].map(m => [m[1], m[2]]), [["Segment", OFF], ["Mixpanel", OFF]], `${event}: each service's result`);
    changesNothing(page, `${event} preview`);
  }
  const head = await call("admin", preview("Ticket Added"), { method: "HEAD", accept: "application/json" });
  isOk(head, "json", "HEAD preview");
  assert.equal(head.text, "");
  assert.deepEqual(await everyRow(), rows, "previews write nothing anywhere");
});

test("EVENTS_ACCEPT_DENIED anyone but an operator admin, any change, any other query and any unknown event get the not-found answer, and a revoked admin loses the page at once", async (t) => {
  const call = await gateway(t);
  const rows = await everyRow();
  for (const persona of ["staff", "companyAdmin", "nobody", "unknown", null] as const) for (const path of [PAGE, preview("Ticket Added")]) {
    for (const accept of ["text/html", "application/json"]) isNotFound(await call(persona, path, { accept }), accept, `${path} ${accept} as ${persona ?? "signed out"}`);
    assert.equal((await call(persona, path, { method: "HEAD" })).status, 404, `HEAD ${path} as ${persona ?? "signed out"}`);
  }
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) for (const path of [PAGE, preview("Ticket Added")])
    for (const accept of ["text/html", "application/json"]) isNotFound(await call("admin", path, { method, accept }), accept, `${method} ${path} ${accept}`);
  for (const path of [preview("Test event"), preview("ticket added"), preview("Ticket Added "), `${PAGE}?preview=`, `${PAGE}?preview`, `${PAGE}?enable=segment`,
    `${preview("Ticket Added")}&preview=Ticket%20Added`, `${preview("Ticket Added")}&raw=1`, `${PAGE}/`, `${PAGE}/segment`, `${PAGE}x`])
    for (const accept of ["text/html", "application/json"]) isNotFound(await call("admin", path, { accept }), accept, `${path} ${accept}`);
  isOk(await call("admin", PAGE), "html", "the admin afterwards");

  await authz.revokeMany(who.admin, [{ orgId: ROOT, role: "admin" }] as never);
  for (const path of [PAGE, preview("Ticket Added")]) for (const accept of ["text/html", "application/json"]) isNotFound(await call("admin", path, { accept }), accept, `${path} ${accept} after revocation`);
  await authz.grantMany(who.admin, [{ orgId: ROOT, role: "admin", scope: "subtree" }]);
  isOk(await call("admin", PAGE), "html", "the admin once the grant is restored");
  const after = await everyRow();
  // Only the revocation and restoration themselves touched the database (the grant is back, and the audit gained exactly
  // their two rows), plus the gateway's own write-rate counter, which counts every POST, PUT, PATCH and DELETE a signed-in
  // person sends before any page sees it (16 here: four methods, two paths, two answers each).
  for (const table of Object.keys(rows)) if (!["authorization_mutation_audit", "grants", "person_request_counts"].includes(table)) assert.deepEqual(after[table], rows[table], `${table}: no refusal stores anything`);
  // The counter's window may roll over during the test, so its rows are summed: no write was sent before this test.
  assert.deepEqual(rows.person_request_counts, [], "no write was counted before");
  const counted = after.person_request_counts!.map(r => /^\((.*),(\w+),"[^"]*",(\d+)\)$/.exec(r)!).map(m => [m[1], m[2], Number(m[3])] as const);
  assert.deepEqual([[...new Set(counted.map(([p, k]) => `${p} ${k}`))], counted.reduce((n, [, , c]) => n + c, 0)], [[`${who.admin} write`], 16], "the write-rate counter saw the 16 refused changes and nothing else");
  assert.equal(after.authorization_mutation_audit!.length - rows.authorization_mutation_audit!.length, 2, "only the revocation and restoration are audited");
});
