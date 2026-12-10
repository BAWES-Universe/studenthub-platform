import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore, runMigrations } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { errorPage } from "../../../apps/gateway/src/shell/error-pages.js";

// Synthetic acceptance evidence for release row A-27, the platform integrations register (/platform/integrations and
// /platform/integrations/<id>). It is not release verification: the row stays "built" until the separate release check
// signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions, grants in
// PostgreSQL) runs over a synthetic fixture. An admin at the operator organization reads the register and every entry,
// checked against the committed deploy register (deploy/coolify/integration-register.json); credential names and owner
// cards never reach the page. Everyone else, and every request the page does not serve, gets the gateway's not-found
// answer byte for byte.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `intacc-${randomUUID().slice(0, 8)}`;
const PAGE = "/platform/integrations";
const NOT_FOUND_JSON = '{"ok":false,"error":"not_found"}';
// The page's words, pinned as literal text.
const PLAN = { keep: "Keep", replace: "Replace", drop: "Drop", pending: "Waiting for a decision" } as const;
const CREDENTIALS = { "rotate-revoke": "Rotate or revoke before the move", "operator-check": "An operator checks it", "db-state-unknown": "Kept in the old database, not yet checked", none: "No credential" } as const;
const COUNTS = { keep: 7, replace: 6, drop: 7, pending: 7 } as const;

interface DeployEntry { id: string; name: string; owner: string; owner_cards: string[]; credential_names: string[]; rotation_state: keyof typeof CREDENTIALS; disposition: keyof typeof PLAN; notes: string }
const deploy = (JSON.parse(readFileSync(new globalThis.URL("../../../../deploy/coolify/integration-register.json", import.meta.url), "utf8")) as { integrations: DeployEntry[] }).integrations;

type Persona = "admin" | "staff" | "companyAdmin" | "nobody";
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore;
const who = {} as Record<Persona, string>;
const sessions = {} as Record<Persona | "unknown", string>;
let ownAdmin = false;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: URL });
  if (!(await pool.query("SELECT 1 FROM organizations WHERE id = $1", [ROOT])).rowCount) await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  const company = `${TAG}-company`;
  await authz.upsertOrganization(createOrganization({ id: company, name: `Company ${TAG}`, parentId: ROOT } as never));
  // One root admin per database (one_root_admin_grant): reuse it when another suite made it first, else make one.
  const existing = (await pool.query<{ principal_id: string }>("SELECT principal_id FROM grants WHERE org_id = 'root' AND role = 'admin' AND scope = 'subtree' LIMIT 1")).rows[0]?.principal_id;
  for (const key of ["admin", "staff", "companyAdmin", "nobody"] as const) {
    if (key === "admin" && existing) who.admin = existing;
    else {
      who[key] = `${TAG}-${key}-${randomUUID()}`;
      await authz.registerPrincipal(createPrincipal({ id: who[key], pbuuids: [], email: `${who[key]}@example.invalid` }));
    }
    sessions[key] = token(); await logins.sessions.put({ id: sessions[key], personId: who[key] });
  }
  if (!existing) { await authz.grantMany(who.admin, [{ orgId: ROOT, role: "admin", scope: "subtree" }]); ownAdmin = true; }
  await authz.grantMany(who.staff, [{ orgId: ROOT, role: "staff", scope: "subtree" }]);
  await authz.grantMany(who.companyAdmin, [{ orgId: company, role: "admin", scope: "subtree" }]);
  sessions.unknown = token();
});
after(async () => {
  // The database is left as found: the root admin this suite made, and its staff member, are taken back.
  if (ownAdmin) await authz.revokeMany(who.admin, [{ orgId: ROOT, role: "admin" }] as never);
  if (who.staff) await authz.revokeMany(who.staff, [{ orgId: ROOT, role: "staff" }] as never);
  await logins?.close?.(); await pool?.end();
});

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: URL, OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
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
      ...(hasBody ? { body: "disposition=keep" } : {}) });
    return { status: res.status, headers: res.headers, text: await res.text() };
  };
}
type Call = Awaited<ReturnType<typeof gateway>>;
type Answer = Awaited<ReturnType<Call>>;
const esc = (v: string) => v.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const auditTail = async () => (await pool.query<{ last: string }>("SELECT coalesce(max(id), 0)::text AS last FROM authorization_mutation_audit")).rows[0]!.last;

/** Nothing the deploy register keeps back (credential names, owner cards) is on a page or in its JSON. */
function keepsBack(answer: Answer, label: string) {
  for (const entry of deploy) {
    for (const name of entry.credential_names) assert.ok(!answer.text.includes(name), `${label} does not show the credential name ${name}`);
    for (const card of [entry.owner, ...entry.owner_cards]) assert.ok(!new RegExp(`\\b${card}\\b`).test(answer.text), `${label} does not show the owner card ${card}`);
  }
  assert.doesNotMatch(answer.text, /credential_names|owner_cards|<form|<input|method="post"/i, `${label} has no way to change anything`);
}
function isOk(answer: Answer, type: "html" | "json", label: string) {
  assert.equal(answer.status, 200, label);
  assert.equal(answer.headers.get("content-type"), type === "html" ? "text/html; charset=utf-8" : "application/json", label);
  assert.equal(answer.headers.get("cache-control"), "no-store", label);
  assert.equal(answer.headers.get("vary"), "Accept", label);
}
/** The gateway's unknown-path answer, byte for byte. */
function isNotFound(answer: Answer, accept: string, label: string) {
  assert.equal(answer.status, 404, label);
  assert.equal(answer.text, accept === "text/html" ? errorPage("not-found").html : NOT_FOUND_JSON, label);
}

test("INTEGRATIONS_ACCEPT_NORMAL an operator admin reads the register and every entry exactly as committed, with no credentials and nothing to change", async (t) => {
  const call = await gateway(t);
  const audits = await auditTail();
  assert.equal(deploy.length, 27);

  // The register page: the counts, the waiting warning, and one row and one link per entry, in the committed order.
  const page = await call("admin", PAGE);
  isOk(page, "html", "the register page");
  assert.ok(page.text.includes("<h1>Integrations</h1>"));
  for (const [key, n] of Object.entries(COUNTS)) assert.ok(page.text.includes(`<div><dt>${PLAN[key as keyof typeof PLAN]}</dt><dd>${n}</dd></div>`), `${key} count ${n}`);
  assert.ok(page.text.includes(`<p class="status-warn" role="status">${COUNTS.pending} integrations are waiting for a decision. Until it is made, the integration is not connected and its old service is not retired.</p>`));
  const rows = [...page.text.matchAll(/<tr><th scope="row">([^<]*)<\/th><td>(.*?)<\/td><td>([^<]*)<\/td><td>([^<]*)<\/td><\/tr>/g)].map(m => [m[1], m[2], m[3], m[4]]);
  assert.deepEqual(rows, deploy.map(e => [esc(e.name), e.disposition === "pending" ? `<strong>${PLAN.pending}</strong>` : PLAN[e.disposition], CREDENTIALS[e.rotation_state], esc(e.notes)]));
  assert.deepEqual([...page.text.matchAll(/<a class="text-link" href="\/platform\/integrations\/([^"]+)">View ([^<]*)<\/a>/g)].map(m => [m[1], m[2]]), deploy.map(e => [e.id, esc(e.name)]));
  assert.ok(page.text.includes('<a class="text-link" href="/platform/operations">Operations</a>'));
  keepsBack(page, "the register page");

  // The JSON: exactly the register's shown fields, in order.
  const json = await call("admin", PAGE, { accept: "application/json" });
  isOk(json, "json", "the register JSON");
  assert.deepEqual(JSON.parse(json.text), { status: "ok", counts: COUNTS,
    integrations: deploy.map(e => ({ id: e.id, name: e.name, rotationState: e.rotation_state, disposition: e.disposition, notes: e.notes })) });
  keepsBack(json, "the register JSON");

  // Every entry's own page and JSON.
  for (const e of deploy) {
    const detail = await call("admin", `${PAGE}/${e.id}`);
    isOk(detail, "html", e.id);
    assert.ok(detail.text.includes(`<h1>${esc(e.name)}</h1>`), `${e.id} heading`);
    assert.ok(detail.text.includes(`<div><dt>Plan</dt><dd>${PLAN[e.disposition]}</dd></div>`), `${e.id} plan`);
    assert.ok(detail.text.includes(`<div><dt>Credential state</dt><dd>${CREDENTIALS[e.rotation_state]}</dd></div>`), `${e.id} credentials`);
    assert.ok(detail.text.includes(`<div><dt>Notes</dt><dd>${esc(e.notes)}</dd></div>`), `${e.id} notes`);
    assert.equal(detail.text.includes("This integration is waiting for a decision and is not connected until the decision is made."), e.disposition === "pending", `${e.id} warns only when waiting`);
    assert.ok(detail.text.includes(`<a class="text-link" href="${PAGE}">Back to integrations</a>`));
    keepsBack(detail, e.id);
    const detailJson = await call("admin", `${PAGE}/${e.id}`, { accept: "application/json" });
    isOk(detailJson, "json", `${e.id} JSON`);
    assert.deepEqual(JSON.parse(detailJson.text), { status: "ok", integration: { id: e.id, name: e.name, rotationState: e.rotation_state, disposition: e.disposition, notes: e.notes } });
  }

  // HEAD answers like GET, with no body, for the page, an entry and their JSON.
  for (const [path, accept] of [[PAGE, "text/html"], [`${PAGE}/INT-03`, "text/html"], [PAGE, "application/json"], [`${PAGE}/INT-03`, "application/json"]] as const) {
    const head = await call("admin", path, { method: "HEAD", accept });
    isOk(head, accept === "text/html" ? "html" : "json", `HEAD ${path} ${accept}`);
    assert.equal(head.text, "");
  }
  assert.equal(await auditTail(), audits, "reading the register stores nothing");
});

test("INTEGRATIONS_ACCEPT_DENIED anyone but an operator admin, any change and any other path get the not-found answer, and an admin whose grant is taken back loses the page at once", async (t) => {
  const call = await gateway(t);
  const audits = await auditTail();

  // Staff at the operator, an admin of another organization, a person with no grant, an unknown session and a
  // signed-out visitor all get the not-found answer, as a page and as JSON, for the register and an entry.
  for (const persona of ["staff", "companyAdmin", "nobody", "unknown", null] as const) for (const path of [PAGE, `${PAGE}/INT-01`]) {
    for (const accept of ["text/html", "application/json"]) isNotFound(await call(persona, path, { accept }), accept, `${path} ${accept} as ${persona ?? "signed out"}`);
    assert.equal((await call(persona, path, { method: "HEAD" })).status, 404, `HEAD ${path} as ${persona ?? "signed out"}`);
  }

  // Even the admin cannot change anything: other methods are the not-found answer. The per-person write brake (429 past
  // 120 writes in ten minutes) is its own journey; the root admin may be shared by many runs, so its write count is
  // reset first and the answer below is the page's own.
  await pool.query("DELETE FROM person_request_counts WHERE principal_id = $1 AND kind = 'write'", [who.admin]);
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) for (const path of [PAGE, `${PAGE}/INT-01`]) {
    for (const accept of ["text/html", "application/json"]) isNotFound(await call("admin", path, { method, accept }), accept, `${method} ${path} ${accept}`);
  }

  // Paths the page does not serve: an id that is not registered, ids of the wrong shape, a deeper path, a query on an
  // entry, an empty id and an id that does not decode.
  for (const path of [`${PAGE}/INT-99`, `${PAGE}/int-01`, `${PAGE}/INT-1`, `${PAGE}/INT-01/history`, `${PAGE}/INT-01?raw=1`, `${PAGE}/`, `${PAGE}/%E0%A4%A`, `${PAGE}x`]) {
    for (const accept of ["text/html", "application/json"]) isNotFound(await call("admin", path, { accept }), accept, `${path} ${accept}`);
  }
  // The admin's own session still reads the page, so the refusals above were the path's, not the session's.
  isOk(await call("admin", PAGE), "html", "the admin afterwards");
  assert.equal(await auditTail(), audits, "no refusal stores anything");

  // The admin reads the page until the root admin grant is taken back, loses it on the very next request, and has it
  // again once the grant is restored (restored whatever happens, since the grant may belong to another suite).
  isOk(await call("admin", PAGE), "html", "the admin before revocation");
  await authz.revokeMany(who.admin, [{ orgId: ROOT, role: "admin" }] as never);
  try {
    for (const path of [PAGE, `${PAGE}/INT-01`]) for (const accept of ["text/html", "application/json"]) isNotFound(await call("admin", path, { accept }), accept, `${path} ${accept} after revocation`);
  } finally { await authz.grantMany(who.admin, [{ orgId: ROOT, role: "admin", scope: "subtree" }]); }
  isOk(await call("admin", PAGE), "html", "the admin once the grant is restored");
});
