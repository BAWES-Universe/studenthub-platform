import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import type { AccessPorts } from "../src/access/admin-access.js";
import { emptyReads, fields, id, serveAccess, sessions, version } from "./legacy-access-http.js";

const own = "/profile/access";
const accept = `${own}/accept`, decline = `${own}/decline`;
const reads: AccessPorts["reads"] = {
  ...emptyReads,
  async ownGrants() { return [{ role: "finance", scope: "self", orgName: "Existing", orgId: "existing" }]; },
};
const offer = { id, version, orgName: "Craft <Company>", storeName: "New & Old", role: "store-manager", scope: "self" };

test("LEGACY_OFFERS the current session alone sees and responds, including from a staff session", async (t) => {
  const responses: unknown[][] = [];
  const request = await serveAccess(t, { access: { sessions, reads, offers: {
    async list(caller) { return caller === "person" ? [offer] : []; },
    async respond(...args) {
      responses.push(args);
      if (args[0] !== "person" || args[1] !== id) return "notFound";
      return args[2] === "decline" ? "declined" : responses.length === 1 ? "accepted" : "alreadyAccepted";
    },
  } } });
  const res = await request(own);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-security-policy")!, /default-src 'none'.*form-action 'self'/);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const html = await res.text();
  assert.match(html, /New &amp; Old · Craft &lt;Company&gt;/);
  assert.match(html, /candidates at this store only/);
  assert.match(html, /approve or reject hours/);
  assert.match(html, /civil ID images before placement/);
  assert.match(html, /action="\/profile\/access\/accept"/);
  assert.match(html, /formaction="\/profile\/access\/decline"/);
  assert.doesNotMatch(html, /<Company>|staffReason|evidence|\/admin\/access/);
  const form = fields(html);
  assert.deepEqual(form, { id, version });
  assert.equal(responses.length, 0);
  assert.match(await (await request(accept, "p", form)).text(), /You accepted/);
  assert.match(await (await request(accept, "p", form)).text(), /already accepted/);
  assert.match(await (await request(decline, "p", form)).text(), /You declined/);
  assert.match(await (await request(own + "?target=person", "s")).text(), /no offers/);
  assert.equal((await request(decline, "s", { ...form, target: "person" })).status, 400);
  const staff = await request(accept, "s", form);
  assert.equal(staff.status, 404);
  const text = await staff.text();
  assert.doesNotMatch(text, /Craft|New &amp; Old/);
  assert.equal(await (await request(accept, "p", { ...form, id: id.replace("1", "0") })).text(), text);
  assert.deepEqual(responses, [
    ["person", id, "accept", version], ["person", id, "accept", version], ["person", id, "decline", version],
    ["staff", id, "accept", version], ["person", id.replace("1", "0"), "accept", version],
  ]);
});

test("LEGACY_OFFER_FORM requires an exact same-origin POST and a session", async (t) => {
  let calls = 0;
  const request = await serveAccess(t, { access: { sessions, reads, offers: {
    async list() { return []; }, async respond() { calls++; return "accepted"; },
  } } });
  const form = { id, version };
  for (const path of [accept, decline]) {
    assert.equal((await request(path)).status, 404);
    assert.equal((await request(path, "x", form)).status, 404);
    assert.equal((await request(path + "?target=person", "p", form)).status, 404);
    assert.equal((await request(path, "p", form, { origin: "https://other.invalid" })).status, 403);
    assert.equal((await request(path, "p", form, { "sec-fetch-site": "cross-site" })).status, 403);
    assert.equal((await request(path, "p", form, { "content-type": "text/plain" })).status, 400);
    const invalid: (string | Record<string, string>)[] = [{ id }, { ...form, targetPrincipalId: "another" }, { id: "x", version }, { id, version: "no" },
      `id=${id}&version=${version}&id=${id}`, `id=${id}&version=${version}&__proto__=x`, `id=${id}&version=${"a".repeat(8200)}`];
    for (const bad of invalid) {
      assert.equal((await request(path, "p", bad)).status, 400);
    }
  }
  assert.equal(calls, 0);
});

test("LEGACY_OFFER_DISABLED missing or unavailable digest never looks like an empty list", async (t) => {
  const off = await serveAccess(t, { access: { sessions, reads } });
  assert.doesNotMatch(await (await off(own)).text(), /Access offers|no offers|\/profile\/access\/accept/);
  assert.equal((await off(accept, "p", { id, version })).status, 503);
  for (const throws of [false, true]) {
    const request = await serveAccess(t, { access: { sessions, reads, offers: {
      async list() { if (throws) throw Error("secret"); return null; },
      async respond() { if (throws) throw Error("secret"); return "unavailable"; },
    } } });
    const page = await (await request(own)).text();
    assert.match(page, /Existing/);
    assert.match(page, /can’t check for new company access/);
    assert.doesNotMatch(page, /Access offers|no offers|secret/);
    const response = await request(accept, "p", { id, version });
    assert.equal(response.status, 503);
    assert.doesNotMatch(await response.text(), /secret/);
  }
});

test("LEGACY_OFFER_STATUS all inaccessible records give the same answer and global holds give no details", async (t) => {
  let outcome = "notFound";
  const request = await serveAccess(t, { access: { sessions, reads, offers: {
    async list() { return [{ ...offer, storeName: null, role: "org-owner", scope: "subtree" }]; },
    async respond() { return outcome; },
  } } });
  assert.match(await (await request(own)).text(), /this company and its sub-companies/);
  for (const [reason, status] of [["notFound", 404], ["access.importNotAccepted", 409], ["access.notSignedOff", 409], ["unavailable", 503]] as const) {
    outcome = reason;
    for (const path of [accept, decline]) {
      const response = await request(path, "p", { id, version });
      assert.equal(response.status, status);
      assert.doesNotMatch(await response.text(), /Craft|New &amp; Old|example\.invalid|notFound|SignedOff|importNotAccepted/);
    }
  }
});

test("LEGACY_CLAIM_BOUNDARY no HTTP claimant or offer-store dependency can load the staff review store", async () => {
  // Use the deployment parser, including re-exports, dynamic imports and workspace subpaths.
  // @ts-expect-error JavaScript helper exercised at runtime.
  const { runtimeClosure } = await import("../../../../deploy/coolify/stage-workspaces.mjs") as {
    runtimeClosure(root: string, entries: string[]): { code: string[] };
  };
  const { code } = runtimeClosure(resolve("."), [
    "dist/apps/gateway/src/routes/access.js", "packages/db/dist/access/legacy-access-offers.js",
  ]);
  assert.ok(code.includes("dist/apps/gateway/src/access/admin-access.js"));
  assert.deepEqual(code.filter((path) => /legacy-access-(review|queue)\.js$/.test(path)), []);
});
