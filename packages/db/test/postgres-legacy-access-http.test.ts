import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { PostgresLoginStore } from "@studenthub/db/access";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { fields } from "../../../apps/gateway/test/legacy-access-http.js";
import { postgresTarget } from "../../../tools/legacy-import/src/m4-cli.js";
import { planM4, runM4, type M4Sources } from "../../../tools/legacy-import/src/m4-run.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";
import { authorizeDecision, decisionOperators, DESK_URL, LINEAR_ID } from "./helpers/legacy-decision-operators.js";

const origin = "https://access.test.invalid";
const own = "/profile/access";
const queue = "/admin/access/legacy";
const actors = ["member", "manager", "admin"] as const;
type Actor = typeof actors[number];

// A synthetic M-4 write through the real writer. The CLI's checks on its input and
// output are covered separately in postgres-import-m4-access-offers.test.ts.
async function seed(db: IsolatedImportDatabase, digest: Buffer) {
  await db.pool.query("INSERT INTO organizations (id,name) VALUES ('root','Operator')");
  await db.pool.query("INSERT INTO principals (id,email) SELECT id,id||'@example.invalid' FROM unnest($1::text[]) id", [actors]);
  await db.pool.query("INSERT INTO grants (principal_id,org_id,role,scope) VALUES ('admin','root','admin','subtree')");
  await db.pool.query(`INSERT INTO principal_email_verifications (principal_id,email,source,verified)
    SELECT id,principal_email_key(email),'oidc',true FROM principals`);
  const sources: M4Sources = {
    country: [], currency: [], bank: [], tag: [], brand: [], mall: [], university: [], area: [], contact_email: [], contact_phone: [], candidate: [],
    company: [{ company_id: 71, parent_company_id: null, deleted: 0, company_name: "Example Company" }],
    contact: [{ contact_uuid: "member", contact_name: "Member", contact_email: "member@example.invalid", contact_email_verification: 1, deleted: 0 }],
    company_contact: [{ company_contact_uuid: "link-member", contact_uuid: "member", company_id: 71, allow_access: 1, created_at: null, updated_at: null }],
    store: [{ store_id: 81, company_id: 71, store_name: "Example Store", store_manager_uuid: null, deleted: 0,
      brand_uuid: null, mall_uuid: null, store_created_at: null, store_updated_at: null, store_location: null }],
    store_manager: [{ store_manager_uuid: "old-manager", store_id: 81, company_id: 71, email: "manager@example.invalid",
      email_verification: 0, name: "Manager", updated_at: null }],
  };
  const target = postgresTarget(db.own(db.url), "a".repeat(64), "root", { digest, civilId: randomBytes(32) });
  try {
    assert.ok(await target.claimWriter());
    // Decisions come from one-time authorizations (0416), by two operator admins of their own organization.
    await db.pool.query("INSERT INTO organizations (id,name) VALUES ('ops','Decision operators')");
    if (!(await db.pool.query("SELECT 1 FROM legacy_import_target")).rowCount) await db.pool.query("INSERT INTO legacy_import_target (environment) VALUES ('staging')");
    const recorders = await decisionOperators(db.pool, "ops");
    for (const [decision, value] of [["D1", "recruiter/self"], ["D2", "offer"], ["D3", "recruiter/self"]] as const) {
      const token = await authorizeDecision(db.pool, recorders[decision === "D3" ? 1 : 0], "ops", decision, value);
      assert.equal((await target.recordDecision(token, { decision, value, deskUrl: DESK_URL, linearId: LINEAR_ID }, "ops")).kind, "recorded", decision);
    }
    const invocation = randomUUID(), now = "2026-12-22T06:00:00.000Z";
    await target.recordWrite(invocation, "started");
    const report = await runM4(sources, { writers: target.writers(), invocation, policy: await target.accessPolicy() },
      now, planM4(sources, now.slice(0, 10), digest));
    assert.equal(report.ok, true);
    assert.deepEqual(report.staleAccess, []);
    await target.recordWrite(invocation, "ok");
    // As `m4 write` does once its ok receipt is published (0417).
    await target.activateAccess(invocation);
  } finally { await target.close(); }
}

test("LEGACY_ACCESS_HTTP an explicit claim and signed staff assignment from the rendered forms", async (t) => {
  const close: (() => Promise<unknown>)[] = [];
  t.after(async () => {
    const errors: unknown[] = [];
    for (const step of close.reverse()) { try { await step(); } catch (error) { errors.push(error); } }
    if (errors.length) throw errors[0];
  });
  const db = await isolatedImportDatabase(process.env.DATABASE_URL, "legacy", (drop) => close.push(drop), "access_http_");
  const digest = randomBytes(32);
  await seed(db, digest);
  const logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  close.push(async () => logins.close());
  const sessions = new Map<Actor, string>();
  for (const personId of actors) {
    const id = randomBytes(32).toString("base64url");
    await logins.sessions.put({ id, personId });
    sessions.set(personId, id);
  }
  const runtime = createRuntimeLoginFromEnv({
    DATABASE_URL: db.own(db.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: origin + "/login/callback", OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks", LOGIN_ALLOWED_RETURN_URLS: origin + "/profile",
    SAFE_WRITE_SIGNING_KEY: randomBytes(32).toString("base64"), M4_CONTACT_DIGEST_KEY: digest.toString("base64"),
  })!;
  close.push(() => runtime.close());
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  close.push(async () => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const call = async (actor: Actor, path: string, body?: Record<string, string>, expected = 200) => {
    const result = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
      redirect: "manual", method: body ? "POST" : "GET", body: body ? new URLSearchParams(body) : undefined,
      headers: { accept: "text/html", origin, "sec-fetch-site": "same-origin", cookie: `__Host-studenthub_session=${sessions.get(actor)}` },
    });
    const html = await result.text();
    assert.equal(result.status, expected, actor + " " + path);
    return html;
  };
  const events = async () => (await db.pool.query(`SELECT actor_principal_id AS actor,target_principal_id AS person,role,scope
    FROM access_grant_events ORDER BY role`)).rows;
  const html = await call("member", own);
  assert.match(html, /Example Company/);
  assert.doesNotMatch(html, /manager@example[.]invalid|old-manager|link-member|Example Store/);
  assert.doesNotMatch(await call("manager", own), /Example Company|Example Store/);
  await call("member", queue, undefined, 404);
  const accept = own + "/accept", offer = fields(html);
  await call("manager", accept, offer, 404);
  assert.deepEqual(await events(), []);
  assert.deepEqual((await db.pool.query("SELECT principal_id FROM grants WHERE org_id NOT IN ('root','ops')")).rows, []);
  assert.deepEqual((await db.pool.query("SELECT principal_id FROM store_manager_access")).rows, []);
  assert.match(await call("member", accept, offer), /You accepted/);
  assert.match(await call("member", accept, offer), /already accepted/);
  const member = { actor: "member", person: "member", role: "recruiter", scope: "self" };
  const page = await call("admin", queue);
  assert.match(page, /store_manager:old-manager/);
  const id = /href="\/admin\/access\/legacy\/([0-9a-f-]{36})"/.exec(page)?.[1];
  assert.ok(id);
  const detail = queue + "/" + id;
  assert.match(await call("admin", detail + "?q=manager%40example.invalid"), /<option value="manager">/);
  const assignment = { id, action: "assign", target: "manager", reason: "Imported store manager", evidence: "Verified by owner" };
  const token = fields(await call("admin", queue + "/preview", assignment));
  const confirm = queue + "/confirm";
  await call("admin", confirm, { ...token, target: "member" }, 409);
  assert.deepEqual(await events(), [member]);
  await call("admin", confirm, token, 303);
  await call("admin", confirm, token, 409);
  assert.deepEqual(await events(), [member, { actor: "admin", person: "manager", role: "store-manager", scope: "store" }]);
  assert.deepEqual((await db.pool.query("SELECT principal_id, role, scope FROM grants WHERE org_id NOT IN ('root','ops')")).rows,
    [{ principal_id: "member", role: "recruiter", scope: "self" }]);
  assert.deepEqual((await db.pool.query("SELECT principal_id, granted_by FROM store_manager_access WHERE revoked_at IS NULL")).rows,
    [{ principal_id: "manager", granted_by: "admin" }]);
  assert.match(await call("admin", detail), /Verified by owner/);
  assert.doesNotMatch(await call("manager", own), /Verified by owner|old-manager/);
});
