import assert from "node:assert/strict";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import test from "node:test";
import { AUTHORIZE_PATH, handleLegacyAuthorize, type LegacyDecisionPorts } from "../src/access/legacy-access-authorize.js";
import type { AccessPorts } from "../src/access/admin-access.js";

// The authorize page binds a request to an operator organization where the caller holds the admin grant, and names
// that same organization in the importer settings (M4_OPERATOR_ORG_ID), so the authorization and the run agree.
const origin = "https://access.test.invalid";
const now = 1_800_000_000;
const post = (body: Record<string, string>): IncomingMessage => {
  const text = new URLSearchParams(body).toString();
  return Object.assign(Readable.from([Buffer.from(text)]), {
    url: AUTHORIZE_PATH, method: "POST",
    headers: { cookie: "__Host-studenthub_session=s", origin, "content-type": "application/x-www-form-urlencoded", "content-length": String(text.length) },
  }) as unknown as IncomingMessage;
};
const form = { decision: "D2", value: "offer", deskUrl: "https://github.com/BAWES-Universe/studenthub-platform/issues/1293#issuecomment-1", linearId: "TEST-1" };

function ports(grants: { orgId: string; role: string; scope: string }[], authTime = now - 5) {
  const issued: { operatorOrgId: string }[] = [];
  const access = {
    operatorOrgIds: ["root", "ops"],
    sessions: { async get() { return { id: "s", personId: "caller", authTime }; } },
    reads: { async callerGrants() { return grants; } },
  } as unknown as AccessPorts;
  const decisions: LegacyDecisionPorts = {
    async current() { return []; },
    async issue(request) { issued.push({ operatorOrgId: request.operatorOrgId }); return { kind: "issued", id: "i", token: "t".repeat(43), targetId: "x" }; },
  };
  return { access, decisions, issued };
}

test("LEGACY_AUTHORIZE_OPERATOR_ORG the request and the importer settings name the operator organization the caller is an admin of", async () => {
  // An admin of the second operator organization only (staff on the first): bound to the second, never to the first listed.
  const second = ports([{ orgId: "root", role: "staff", scope: "subtree" }, { orgId: "ops", role: "admin", scope: "self" }]);
  const page = await handleLegacyAuthorize(post(form), second.access, second.decisions, origin, "caller", () => now);
  assert.equal(page?.status, 200);
  assert.deepEqual(second.issued, [{ operatorOrgId: "ops" }], "the authorization is bound to the organization the caller administers");
  assert.ok(page!.body.includes("M4_OPERATOR_ORG_ID=ops\n"), "and the settings name it for the importer");
  // An admin of a company that is no operator organization: no authorization at all.
  const none = ports([{ orgId: "acme", role: "admin", scope: "subtree" }, { orgId: "root", role: "staff", scope: "subtree" }]);
  const refused = await handleLegacyAuthorize(post(form), none.access, none.decisions, origin, "caller", () => now);
  assert.equal(refused?.status, 403);
  assert.match(refused!.body, /Only an operator administrator/);
  assert.deepEqual(none.issued, [], "nothing is issued");
  // And the page itself: a fresh caller with no operator admin grant gets the refusal, with no Authorize action anywhere.
  const get = Object.assign(Readable.from([]), { url: AUTHORIZE_PATH, method: "GET", headers: { cookie: "__Host-studenthub_session=s" } }) as unknown as IncomingMessage;
  const refusal = await handleLegacyAuthorize(get, none.access, none.decisions, origin, "caller", () => now);
  assert.equal(refusal?.status, 403);
  assert.match(refusal!.body, /Only an operator administrator/);
  assert.ok(!refusal!.body.includes(`action="${AUTHORIZE_PATH}"`), "no form posts to the authorize page");
  assert.ok(!/Authorize( sign-off)?<\/button>|name="decision"|name="deskUrl"/.test(refusal!.body), "and no Authorize button or decision field is offered");
  assert.deepEqual(none.issued, [], "the page issues nothing");
  // The operator admin still gets the forms.
  const ops = await handleLegacyAuthorize(get, second.access, second.decisions, origin, "caller", () => now);
  assert.equal(ops?.status, 200);
  assert.ok(ops!.body.includes(`action="${AUTHORIZE_PATH}"`), "an operator admin is offered the forms");
});

test("LEGACY_AUTHORIZE_SKEW a sign-in stamped ahead of this server's clock shows a short wait and no form, never a request the database refuses", async () => {
  const admin = [{ orgId: "root", role: "admin", scope: "subtree" }];
  const get = Object.assign(Readable.from([]), { url: AUTHORIZE_PATH, method: "GET", headers: { cookie: "__Host-studenthub_session=s" } }) as unknown as IncomingMessage;
  const ahead = ports(admin, now + 30);
  const page = await handleLegacyAuthorize(get, ahead.access, ahead.decisions, origin, "caller", () => now);
  assert.equal(page?.status, 200);
  assert.match(page!.body, /a few seconds ahead of StudentHub's clock\. Wait 30 seconds/);
  assert.ok(!page!.body.includes(`action="${AUTHORIZE_PATH}"`), "no form is offered while the clock catches up");
  assert.ok(!page!.body.includes("Sign in again"), "and the caller is not asked to sign in again");
  const posted = await handleLegacyAuthorize(post(form), ahead.access, ahead.decisions, origin, "caller", () => now);
  assert.equal(posted?.status, 409, "a POST in the skew window waits too");
  assert.deepEqual(ahead.issued, [], "and nothing is issued");
  // Once the clock has caught up, the same sign-in is fresh and the forms show.
  const later = await handleLegacyAuthorize(get, ahead.access, ahead.decisions, origin, "caller", () => now + 30);
  assert.ok(later!.body.includes(`action="${AUTHORIZE_PATH}"`), "the forms show once the clock catches up");
  // More than a minute ahead is not skew: sign in again.
  const far = ports(admin, now + 61);
  const refused = await handleLegacyAuthorize(get, far.access, far.decisions, origin, "caller", () => now);
  assert.ok(refused!.body.includes("Sign in again"), "a sign-in over a minute ahead is not accepted");
});
