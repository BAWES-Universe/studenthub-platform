import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createGatewayServer } from "../src/index.js";
import type { CompanyContactsPorts } from "../src/access/company-contacts.js";
import { createCompanyContactsService, type CompanyContact, type CompanyContactsStore } from "../../../packages/access/src/index.js";

const ORIGIN = "https://studenthub.example.invalid";
const ID = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const cookies: Record<string, string> = { owner: "o".repeat(43), reader: "r".repeat(43), denied: "d".repeat(43) };

function fixture() {
  const calls = { context: 0, contacts: 0, create: 0, update: 0, remove: 0 };
  const contact: CompanyContact = { id: ID, name: "Nadia <Lead>", roleTitle: "Finance & Ops", phones: [{ value: "+96555551234", label: "Work <desk>" }], emails: [{ value: "n&x@example.test", label: "Main & direct" }], updatedAt: "2026-01-01T00:00:00Z" };
  const store: CompanyContactsStore = {
    async context(callerId, orgId) { calls.context++; return { callerGrants: callerId === "denied" ? [] : [{ principalId: callerId, orgId, role: callerId === "owner" ? "org-owner" : "recruiter", scope: "self" }], organization: orgId === "acme" ? { orgId, name: "Acme", ancestors: [] } : null }; },
    async contacts() { calls.contacts++; return [contact]; },
    async create() { calls.create++; return { kind: "created", id: OTHER }; },
    async update() { calls.update++; return { kind: "updated" }; },
    async remove() { calls.remove++; return { kind: "removed" }; },
  };
  const ports: CompanyContactsPorts = { sessions: { get: async (cookie: string) => { const personId = Object.entries(cookies).find(([, value]) => value === cookie)?.[0]; return personId ? { id: cookie, personId } : undefined; } } as CompanyContactsPorts["sessions"], contacts: createCompanyContactsService({ store }) };
  return { ports, calls, contact };
}

async function serve(t: TestContext, ports: CompanyContactsPorts) {
  const server = createGatewayServer(undefined, undefined, undefined, { contacts: ports, web: { origin: ORIGIN } } as never);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const request = (path: string, who?: keyof typeof cookies, method = "GET") => fetch(`http://127.0.0.1:${address.port}${path}`, { method, redirect: "manual", headers: { accept: "text/html", ...(who ? { cookie: `__Host-studenthub_session=${cookies[who]}` } : {}), ...(method === "POST" ? { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" } : {}) }, ...(method === "POST" ? { body: "name=Changed" } : {}) });
  return request;
}

async function same(actual: Response, expected: Response, message: string) { assert.equal(actual.status, expected.status, `${message} status`); assert.equal(await actual.text(), await expected.text(), `${message} body`); }

test("CONTACTDET_SHOW a reader and writer see the escaped contact and all labelled channels", async (t) => {
  const { ports } = fixture(); const request = await serve(t, ports);
  for (const who of ["owner", "reader"] as const) {
    const response = await request(`/workspace/companies/acme/contacts/${ID}`, who); assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /<h1>Nadia &lt;Lead&gt;/, "CONTACTDET_SHOW the escaped contact name is the heading");
    for (const text of ["Finance &amp; Ops", "+96555551234", "Work &lt;desk&gt;", "n&amp;x@example.test", "Main &amp; direct"]) assert.match(html, new RegExp(text.replace(/[+]/g, "\\+")));
    assert.match(html, /href="\/workspace\/companies\/acme\/contacts">Back to the contacts/);
  }
});

test("CONTACTDET_READONLY the detail has no controls while edit and writes retain their methods", async (t) => {
  const { ports, calls } = fixture(); const request = await serve(t, ports);
  const html = await (await request(`/workspace/companies/acme/contacts/${ID}`, "owner")).text();
  assert.doesNotMatch(html, /<form|\/edit|Remove|Add a contact/, "CONTACTDET_READONLY detail offers no form, edit link, remove, or add control");
  assert.match(await (await request(`/workspace/companies/acme/contacts/${ID}/edit`, "owner")).text(), /<form/);
  assert.equal((await request(`/workspace/companies/acme/contacts/${ID}`, "owner", "POST")).status, 303); assert.equal(calls.update, 1);
  assert.equal((await request(`/workspace/companies/acme/contacts/${ID}/remove`, "owner", "POST")).status, 303); assert.equal(calls.remove, 1);
});

test("CONTACTDET_INHERITS selects only from one view and gives indistinguishable absence responses", async (t) => {
  const { ports, calls } = fixture(); const request = await serve(t, ports);
  const found = await request(`/workspace/companies/acme/contacts/${ID}`, "reader"); assert.equal(found.status, 200);
  assert.deepEqual(calls, { context: 1, contacts: 1, create: 0, update: 0, remove: 0 }, "CONTACTDET_INHERITS detail uses one view and no mutation methods");
  const missing = await request(`/workspace/companies/acme/contacts/${OTHER}`, "reader"); const missingBody = await missing.text();
  assert.equal(missing.status, 404, "CONTACTDET_INHERITS unknown contact is 404"); assert.match(missingBody, /This contact was removed or doesn’t exist\./);
  const removed = await request(`/workspace/companies/acme/contacts/${OTHER}`, "owner"); assert.equal(await removed.text(), missingBody, "CONTACTDET_INHERITS unknown and removed contacts have byte-identical pages");
  await same(await request(`/workspace/companies/acme/contacts/${ID}`, "denied"), await request("/unknown", "denied"), "CONTACTDET_INHERITS null view falls through");
  await same(await request(`/workspace/companies/unknown/contacts/${ID}`, "owner"), await request("/unknown", "owner"), "CONTACTDET_INHERITS unknown company falls through");
});

test("CONTACTDET_DENY and CONTACTDET_PASSTHROUGH preserve sessions, methods, list, edit and deeper paths", async (t) => {
  const { ports } = fixture(); const request = await serve(t, ports);
  await same(await request(`/workspace/companies/acme/contacts/${ID}`), await request("/unknown"), "CONTACTDET_DENY no session falls through");
  await same(await request(`/workspace/companies/acme/contacts/${ID}`, "owner", "HEAD"), await request("/unknown", "owner", "HEAD"), "CONTACTDET_DENY HEAD falls through");
  assert.equal((await request("/workspace/companies/acme/contacts", "reader")).status, 200);
  assert.equal((await request(`/workspace/companies/acme/contacts/${ID}/edit`, "owner")).status, 200);
  await same(await request(`/workspace/companies/acme/contacts/${ID}/x`, "owner"), await request("/unknown", "owner"), "CONTACTDET_PASSTHROUGH deeper path falls through");
});

test("CONTACTDET_UNAVAILABLE detail and list share view failure handling", async (t) => {
  const { ports } = fixture(); const unavailable = { ...ports, contacts: { ...ports.contacts, view: async () => { throw new Error("private stack marker"); } } };
  const request = await serve(t, unavailable); const detail = await request(`/workspace/companies/acme/contacts/${ID}`, "owner"); const list = await request("/workspace/companies/acme/contacts", "owner");
  assert.equal(detail.status, list.status); assert.equal(await detail.text(), await list.text());
});
