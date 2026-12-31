import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { PostgresLoginStore } from "@studenthub/db/access";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase } from "./helpers/isolated-import-database.js";
import { DESK_URL, LINEAR_ID, SUCCESSOR_DESK_URL } from "./helpers/legacy-decision-operators.js";

// The legacy access decision authorize page (migration 0416) through the real gateway and login runtime, over a database
// of its own. The operator admin (root's one admin, with an OIDC-verified address) gets a token only with a session from
// a fresh sign-in (auth_time within five minutes); a staff member who may open the access pages gets none; the sign-in
// link asks the issuer for max_age; and the page never lets the member decision's recorder sign it off.

const origin = "https://access.test.invalid";
const page = "/admin/access/legacy/authorize";

test("LEGACY_ACCESS_AUTHORIZE one-time decision tokens only after a fresh sign-in, only for an operator member on root, a sign-off only by the operator admin and never of their own D1", async (t) => {
  const close: (() => Promise<unknown>)[] = [];
  t.after(async () => {
    const errors: unknown[] = [];
    for (const step of close.reverse()) { try { await step(); } catch (error) { errors.push(error); } }
    if (errors.length) throw errors[0];
  });
  const db = await isolatedImportDatabase(process.env.DATABASE_URL, "authz", (drop) => close.push(drop), "access_authorize_");
  await db.pool.query("INSERT INTO organizations (id,name) VALUES ('root','Operator')");
  await db.pool.query("INSERT INTO principals (id,email) SELECT id,id||'@example.invalid' FROM unnest($1::text[]) id", [["admin", "staff"]]);
  await db.pool.query("INSERT INTO grants (principal_id,org_id,role,scope) VALUES ('admin','root','admin','subtree'),('staff','root','staff','subtree')");
  await db.pool.query(`INSERT INTO principal_email_verifications (principal_id,email,source,verified)
    SELECT id,principal_email_key(email),'oidc',true FROM principals`);
  const { rows: [marker] } = await db.pool.query<{ id: string }>("INSERT INTO legacy_import_target (environment) VALUES ('staging') RETURNING target_id::text AS id");
  const logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  close.push(async () => logins.close());
  const now = Math.floor(Date.now() / 1000);
  const session = async (personId: string, authTime?: number) => {
    const id = randomBytes(32).toString("base64url");
    await logins.sessions.put({ id, personId, ...(authTime !== undefined ? { authTime } : {}) });
    return id;
  };
  const sessions = { plain: await session("admin"), stale: await session("admin", now - 301 - 60), fresh: await session("admin", now - 5), staff: await session("staff", now - 5) };
  assert.equal((await logins.sessions.get(sessions.fresh))?.authTime, now - 5, "the login store keeps a fresh session's auth_time");
  assert.equal((await logins.sessions.get(sessions.plain))?.authTime, undefined, "and none for an ordinary one");
  const taken = await session("admin", now - 7);
  assert.equal((await logins.sessions.take!(taken))?.authTime, now - 7, "taking a session returns its auth_time too");
  const runtime = createRuntimeLoginFromEnv({
    DATABASE_URL: db.own(db.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: origin + "/login/callback", OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks", LOGIN_ALLOWED_RETURN_URLS: origin + "/profile",
    SAFE_WRITE_SIGNING_KEY: randomBytes(32).toString("base64"),
  })!;
  close.push(() => runtime.close());
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  close.push(async () => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const call = async (who: keyof typeof sessions | null, path: string, body?: Record<string, string>, expected = 200, from = origin) => {
    const result = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
      redirect: "manual", method: body ? "POST" : "GET", body: body ? new URLSearchParams(body) : undefined,
      headers: { accept: "text/html", origin: from, "sec-fetch-site": from === origin ? "same-origin" : "cross-site",
        ...(who ? { cookie: `__Host-studenthub_session=${sessions[who]}` } : {}) },
    });
    const html = await result.text();
    assert.equal(result.status, expected, `${who} ${path} ${body?.decision ?? ""}`);
    return { html, location: result.headers.get("location"), cache: result.headers.get("cache-control") };
  };
  const issued = async () => (await db.pool.query("SELECT principal_id, decision, value, extract(epoch FROM auth_time)::int AS at, target_id::text AS target, used_at FROM legacy_access_decision_authorizations ORDER BY issued_at")).rows;
  const d1 = { decision: "D1", value: "recruiter/self", deskUrl: DESK_URL, linearId: LINEAR_ID };

  // Not fresh: the page asks for a new sign-in, whose link asks the issuer for max_age; a post issues nothing.
  for (const who of ["plain", "stale"] as const) {
    const { html } = await call(who, page);
    assert.match(html, /a sign-in from the last five minutes/);
    assert.ok(html.includes(`/login/universe?return_to=${encodeURIComponent(origin + page)}&amp;fresh=1`), `${who}: the sign-in again link`);
    await call(who, page, d1, 403);
  }
  assert.deepEqual(await issued(), [], "no token without a fresh sign-in");
  const login = await call(null, `/login/universe?return_to=${encodeURIComponent(origin + page)}&fresh=1`, undefined, 302);
  assert.equal(new URL(login.location!).searchParams.get("max_age"), "300", "the sign-in asks the issuer for max_age");
  assert.equal(new URL((await call(null, `/login/universe?return_to=${encodeURIComponent(origin + "/profile")}`, undefined, 302)).location!).searchParams.has("max_age"), false, "an ordinary sign-in does not");
  await call(null, `/login/universe?return_to=${encodeURIComponent(origin + "/profile")}&fresh=1`, undefined, 400);
  await call(null, `/login/universe?return_to=${encodeURIComponent(origin + page)}`, undefined, 400);
  await call(null, `/login/universe?return_to=${encodeURIComponent(origin + page)}&fresh=2`, undefined, 400);

  // Fresh: the forms, then one token per decision, bound to this sign-in's principal and auth_time and to the target.
  const form = await call("fresh", page);
  assert.match(form.html, /No decision is recorded yet/);
  assert.equal(form.cache, "no-store");
  await call("fresh", page, d1, 403, "https://elsewhere.test.invalid");
  await call("fresh", page, { ...d1, principalId: "staff" }, 400);
  await call("fresh", page, { ...d1, value: "offer" }, 400);
  await call("fresh", page, { ...d1, deskUrl: "https://github.com/BAWES-Universe/studenthub-platform/pull/392#issuecomment-1" }, 400);
  assert.deepEqual(await issued(), [], "no refused post issued a token");
  const ok = await call("fresh", page, d1);
  assert.equal(ok.cache, "no-store", "the token page is never cached");
  const token = /M4_ACCESS_AUTHORIZATION=([A-Za-z0-9_-]{43})/.exec(ok.html)?.[1];
  assert.ok(token, "the token is shown once, with the settings to run");
  assert.deepEqual(await issued(), [{ principal_id: "admin", decision: "D1", value: "recruiter/self", at: now - 5, target: marker!.id, used_at: null }]);
  assert.equal((await db.pool.query("SELECT count(*)::int AS n FROM legacy_access_decision_authorizations WHERE token_hash=$1",
    [createHash("sha256").update(token).digest("hex")])).rows[0]!.n, 1, "only the token's hash is stored");
  assert.equal(JSON.stringify((await db.pool.query("SELECT * FROM legacy_access_decision_authorizations")).rows).includes(token), false);

  // Operator staff (a staff grant at subtree scope on root, 0420) may propose D1 and D2, never sign off.
  const staffPage = (await call("staff", page)).html;
  assert.ok(staffPage.includes(`action="${page}"`), "operator staff is offered the D1 and D2 forms");
  assert.ok(!staffPage.includes("Authorize sign-off"), "and no sign-off");
  const staffD1 = await call("staff", page, d1);
  assert.ok(staffD1.html.includes("M4_OPERATOR_ORG_ID=root\n"), "operator staff's authorization is bound to root");
  assert.equal((await issued()).filter((r) => r.principal_id === "staff").length, 1, "a D1 token for operator staff");
  await call("staff", "/admin/access/legacy");
  const record = (decision: string, principal: string) => db.pool.query(`INSERT INTO legacy_access_decisions (decision,value,desk_url,linear_id,recorded_by,authorization_id)
    SELECT decision,value,desk_url,linear_id,principal_id,id FROM legacy_access_decision_authorizations WHERE decision=$1 AND principal_id=$2`, [decision, principal]);

  // Once the admin's member decision is recorded (from that token, through the insert trigger), no sign-off until a claim policy is.
  await record("D1", "admin");
  assert.match((await call("fresh", page)).html, /Record how imported access is claimed \(D2\) before the sign-off/);
  assert.ok(!(await call("fresh", page)).html.includes("Authorize sign-off"), "no sign-off form without a claim policy");

  // The successor desk (issue #1293, 0418): the page issues a token bound to that link and names it in the settings.
  const d2 = { decision: "D2", value: "offer", deskUrl: SUCCESSOR_DESK_URL, linearId: LINEAR_ID };
  const next = await call("fresh", page, d2);
  assert.ok(next.html.includes(`M4_ACCESS_DESK_URL=${SUCCESSOR_DESK_URL}`), "the settings carry the #1293 link");
  assert.ok(next.html.includes("M4_OPERATOR_ORG_ID=root\n"), "and the operator organization the authorization is bound to");
  assert.deepEqual((await db.pool.query("SELECT desk_url FROM legacy_access_decision_authorizations WHERE decision='D2'")).rows, [{ desk_url: SUCCESSOR_DESK_URL }]);
  assert.match((await call("fresh", page, { ...d2, deskUrl: "https://github.com/BAWES-Universe/studenthub-platform/issues/1294#issuecomment-1" }, 400)).html,
    /a comment on desk issue #1293/, "any other issue is refused, and the page names the desk");
  assert.equal((await issued()).length, 3);
  await record("D2", "admin");

  // The sign-off names the D1 and the D2; its recorder cannot sign their own D1, and operator staff cannot sign at all.
  // The D1's recorder is shown why, with no sign-off form; a hand-made D3 POST is still refused below.
  const signoffPage = (await call("fresh", page)).html;
  assert.match(signoffPage, /You recorded this access level decision, so another operator must sign it off/);
  assert.ok(!signoffPage.includes("Authorize sign-off") && !signoffPage.includes('name="memberRevision"'), "no sign-off form for the D1's recorder");
  const { rows: [revs] } = await db.pool.query<{ d1: string; d2: string }>(
    "SELECT (SELECT max(revision)::text FROM legacy_access_decisions WHERE decision='D1') AS d1, (SELECT max(revision)::text FROM legacy_access_decisions WHERE decision='D2') AS d2");
  const signoff = { decision: "D3", value: "recruiter/self", memberRevision: revs!.d1, claimRevision: revs!.d2 };
  assert.match((await call("fresh", page, { ...signoff, deskUrl: DESK_URL, linearId: LINEAR_ID }, 409)).html, /another operator must sign it off/);
  const staffSignoff = (await call("staff", page)).html;
  assert.match(staffSignoff, /Only an operator administrator can sign off the access level/);
  assert.ok(!staffSignoff.includes("Authorize sign-off"), "no sign-off form for operator staff");
  assert.match((await call("staff", page, { ...signoff, deskUrl: DESK_URL, linearId: LINEAR_ID }, 403)).html, /Only an operator administrator can sign off/);
  assert.equal((await issued()).filter((r) => r.decision === "D3").length, 0, "no sign-off token for the recorder or for operator staff");
});
