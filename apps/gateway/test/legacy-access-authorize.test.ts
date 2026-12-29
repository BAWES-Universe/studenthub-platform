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

function ports(grants: { orgId: string; role: string; scope: string }[]) {
  const issued: { operatorOrgId: string }[] = [];
  const access = {
    operatorOrgIds: ["root", "ops"],
    sessions: { async get() { return { id: "s", personId: "caller", authTime: now - 5 }; } },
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
});
