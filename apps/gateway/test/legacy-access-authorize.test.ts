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
  const none = ports([{ orgId: "acme", role: "admin", scope: "subtree" }, { orgId: "root", role: "staff", scope: "self" }]);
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
  // Operator staff at subtree scope is an operator member (0420): bound to that organization, the D1 and D2 forms only.
  const staff = ports([{ orgId: "acme", role: "admin", scope: "subtree" }, { orgId: "ops", role: "staff", scope: "subtree" }]);
  const staffPost = await handleLegacyAuthorize(post(form), staff.access, staff.decisions, origin, "caller", () => now);
  assert.equal(staffPost?.status, 200);
  assert.deepEqual(staff.issued, [{ operatorOrgId: "ops" }], "operator staff's request is bound to its operator organization");
  assert.ok(staffPost!.body.includes("M4_OPERATOR_ORG_ID=ops\n"));
  // An admin grant wins over a staff grant when the caller holds both.
  const both = ports([{ orgId: "ops", role: "staff", scope: "subtree" }, { orgId: "root", role: "admin", scope: "self" }]);
  await handleLegacyAuthorize(post(form), both.access, both.decisions, origin, "caller", () => now);
  assert.deepEqual(both.issued, [{ operatorOrgId: "root" }], "the admin's organization is preferred");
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

test("LEGACY_AUTHORIZE_SIGNOFF_ADMIN only an operator admin is offered the sign-off form, and only once a claim policy is recorded", async () => {
  const get = Object.assign(Readable.from([]), { url: AUTHORIZE_PATH, method: "GET", headers: { cookie: "__Host-studenthub_session=s" } }) as unknown as IncomingMessage;
  const recorded = (decisions: string[]) => async () => decisions.map((decision, i) => ({ decision: decision as "D1" | "D2" | "D3", revision: String(i + 1),
    value: decision === "D1" ? "recruiter/self" : "offer", recordedBy: "someone", recordedAt: "2026-12-30 08:00" }));
  const page = async (grants: { orgId: string; role: string; scope: string }[], decisions: string[]) => {
    const p = ports(grants);
    // A page that throws fails here as an assertion, never as a crash.
    return (await handleLegacyAuthorize(get, p.access, { ...p.decisions, current: recorded(decisions) }, origin, "caller", () => now)
      .catch((error: Error) => ({ status: 500, body: `thrown: ${error.message}` })))!;
  };
  const admin = [{ orgId: "root", role: "admin", scope: "self" }], staff = [{ orgId: "root", role: "staff", scope: "subtree" }];
  const signed = await page(admin, ["D1", "D2"]);
  assert.ok(signed.body.includes("Authorize sign-off"), "the admin is offered the sign-off");
  assert.ok(signed.body.includes('name="claimRevision" value="2"'), "naming the claim policy's revision");
  const forStaff = await page(staff, ["D1", "D2"]);
  assert.ok(!forStaff.body.includes("Authorize sign-off") && !forStaff.body.includes('name="claimRevision"'), "operator staff is not offered the sign-off");
  assert.match(forStaff.body, /Only an operator administrator can sign off the access level/);
  assert.ok(forStaff.body.includes(`action="${AUTHORIZE_PATH}"`), "but is offered the D1 and D2 forms");
  const noClaim = await page(admin, ["D1"]);
  assert.ok(!noClaim.body.includes("Authorize sign-off"), "no sign-off before a claim policy");
  assert.match(noClaim.body, /Record how imported access is claimed \(D2\) before the sign-off/);
});

test("LEGACY_AUTHORIZE_SIGNOFF_RECORDER the recorder of the displayed D1 is shown why, not offered its sign-off", async () => {
  const get = Object.assign(Readable.from([]), { url: AUTHORIZE_PATH, method: "GET", headers: { cookie: "__Host-studenthub_session=s" } }) as unknown as IncomingMessage;
  const page = async (d1Recorder: string) => {
    const p = ports([{ orgId: "root", role: "admin", scope: "self" }]);
    const current = async () => [
      { decision: "D1" as const, revision: "1", value: "recruiter/self", recordedBy: d1Recorder, recordedAt: "2026-12-30 08:00" },
      { decision: "D2" as const, revision: "2", value: "offer", recordedBy: "caller", recordedAt: "2026-12-30 08:05" }];
    return (await handleLegacyAuthorize(get, p.access, { ...p.decisions, current }, origin, "caller", () => now)
      .catch((error: Error) => ({ status: 500, body: `thrown: ${error.message}` })))!;
  };
  const own = await page("caller");
  assert.equal(own.status, 200);
  assert.ok(!own.body.includes("Authorize sign-off") && !own.body.includes('name="memberRevision"'), "the D1 recorder is not offered its sign-off");
  assert.match(own.body, /You recorded this access level decision, so another operator must sign it off/);
  assert.ok(own.body.includes(`action="${AUTHORIZE_PATH}"`), "the D1 and D2 forms are still offered");
  const other = await page("someone");
  assert.ok(other.body.includes("Authorize sign-off") && other.body.includes('name="memberRevision" value="1"'), "another admin is offered it");
  assert.ok(!other.body.includes("You recorded this access level decision"), "with no recorder notice");
});
