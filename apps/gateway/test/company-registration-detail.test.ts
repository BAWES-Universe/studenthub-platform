import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createGatewayServer } from "../src/index.js";
import type { CompanyRegistrationPorts } from "../src/access/company-registration.js";
import type { CompanyRegistration } from "../../../packages/access/src/index.js";

const ORIGIN = "https://studenthub.example.invalid";
const STAFF = "s".repeat(43), DENIED = "d".repeat(43), UNKNOWN = "x".repeat(43);
const cookie = (value: string) => ({ cookie: `__Host-studenthub_session=${value}` });
const ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";
const row = (overrides: Partial<CompanyRegistration> = {}): CompanyRegistration => ({
  id: ID, companyName: "Acme <script>", contactName: "Sara & Sons", contactPosition: "HR <lead>",
  phoneNumber: "+965 <2222>", companyEmail: "hr&ops@example.test", requestingFor: "Retail > weekends",
  submitter: { principalId: "person-1", displayName: "Dana <Person>", email: "dana&co@example.test" },
  status: "pending", submittedAt: "2026-11-17T10:00:00.000Z", reviewedAt: null, reviewReason: null, orgId: null,
  ...overrides,
});

function world(options: { rows?: CompanyRegistration[]; throws?: boolean } = {}) {
  const calls = { queue: 0, mine: 0, submit: 0, review: 0, grants: 0 };
  const rows = options.rows ?? [row()];
  const ports: CompanyRegistrationPorts = {
    sessions: { get: async (id) => id === STAFF ? { id, personId: "staff-1" } : id === DENIED ? { id, personId: "denied-1" } : undefined },
    reads: { callerGrants: async (id) => { calls.grants++; return id === "staff-1" ? [{ orgId: "root", role: "staff", scope: "subtree" }] : []; } },
    registrations: {
      async queue() { calls.queue++; if (options.throws) throw new Error("secret stack"); return { pending: rows.filter((x) => x.status === "pending"), decided: rows.filter((x) => x.status !== "pending") }; },
      async mine() { calls.mine++; return []; },
      async submit() { calls.submit++; return { kind: "refused", reason: "unknown_person" }; },
    },
    service: { async review() { calls.review++; return { kind: "refused", reason: "unknown_registration" }; } },
    operatorOrgIds: ["root"],
  };
  return { ports, calls };
}

async function serve(t: TestContext, ports: CompanyRegistrationPorts | undefined) {
  const server = createGatewayServer(undefined, undefined, undefined, { registrations: ports, web: { origin: ORIGIN } } as never);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
  return (path: string, init: RequestInit = {}) => fetch(base + path, { redirect: "manual", ...init, headers: { accept: "text/html", ...init.headers } });
}

test("REGDET_SHOW a reviewer sees the escaped pending and decided registration details", async (t) => {
  const decided = row({ status: "rejected", reviewedAt: "2026-11-18T12:00:00.000Z", reviewReason: "Reason <private>" });
  const w = world({ rows: [decided] });
  const http = await serve(t, w.ports);
  const response = await http(`/admin/access/registrations/${ID}?ignored=yes`, { headers: cookie(STAFF) });
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.ok(html.includes("<h1>Acme &lt;script&gt;"), "REGDET_SHOW escapes the company heading");
  for (const value of ["Not approved", "Dana &lt;Person&gt;", "dana&amp;co@example.test", "Sara &amp; Sons", "HR &lt;lead&gt;", "+965 &lt;2222&gt;", "hr&amp;ops@example.test", "Retail &gt; weekends", "2026-11-17", "2026-11-18", "Reason &lt;private&gt;"]) assert.ok(html.includes(value), `shows ${value}`);
  assert.ok(html.includes('href="/admin/access/registrations"'));
  assert.match(html, /class="workspace"/);
  assert.doesNotMatch(html, /Acme <script>|Dana <Person>|Reason <private>/);
  assert.equal(w.calls.queue, 1);
});

test("REGDET_READONLY detail is read-only while POST remains the review operation", async (t) => {
  const w = world();
  const http = await serve(t, w.ports);
  const html = await (await http(`/admin/access/registrations/${ID}`, { headers: cookie(STAFF) })).text();
  assert.ok((html.match(/<form/g) ?? []).length === 1 && !/Approve|Reject|name="reason"/.test(html), "REGDET_READONLY has no review controls");
  const body = new URLSearchParams({ registrationId: ID, action: "approve", reason: "Checked details" });
  await http(`/admin/access/registrations/${ID}`, { method: "POST", headers: { ...cookie(STAFF), origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, body });
  assert.equal(w.calls.review, 1, "REGDET_READONLY POST still calls review");
  assert.equal((await http(`/admin/access/registrations/${ID}`, { method: "HEAD", headers: cookie(STAFF) })).status, 404);
});

test("REGDET_INHERITS selects the requested registration from one queue read and refuses absent or malformed ids", async (t) => {
  const wanted = row({ id: OTHER_ID, companyName: "Wanted" });
  const w = world({ rows: [row({ companyName: "First pending" }), wanted] });
  const http = await serve(t, w.ports);
  const html = await (await http(`/admin/access/registrations/${OTHER_ID}`, { headers: cookie(STAFF) })).text();
  assert.match(html, /Wanted/, "REGDET_INHERITS selects the requested id");
  assert.doesNotMatch(html, /First pending/);
  assert.deepEqual(w.calls, { queue: 1, mine: 0, submit: 0, review: 0, grants: 1 });
  const absent = await http("/admin/access/registrations/33333333-3333-4333-8333-333333333333", { headers: cookie(STAFF) });
  assert.equal(absent.status, 404);
  assert.match(await absent.text(), /This registration no longer exists/);
  const before = w.calls.queue;
  assert.equal((await http("/admin/access/registrations/not-a-uuid", { headers: cookie(STAFF) })).status, 404);
  assert.equal((await http(`/admin/access/registrations/${ID}/x`, { headers: cookie(STAFF) })).status, 404);
  assert.equal(w.calls.queue, before, "malformed and deeper paths do not read the queue");
});

test("REGDET_DENY detail inherits the queue's concealed authorization", async (t) => {
  const w = world();
  const http = await serve(t, w.ports);
  const baseline = await (await http("/admin/access/registrations", { headers: cookie(DENIED) })).text();
  for (const headers of [{}, cookie(UNKNOWN), cookie(DENIED)]) {
    const response = await http(`/admin/access/registrations/${ID}`, { headers });
    assert.equal(response.status, 404);
    assert.equal(await response.text(), baseline, "REGDET_DENY matches the unknown-path page of the queue");
  }
  assert.equal(w.calls.queue, 0, "REGDET_DENY never reads the queue");
});

test("REGDET_UNAVAILABLE a failed queue read is a concealed 503", async (t) => {
  const w = world({ throws: true });
  const http = await serve(t, w.ports);
  const response = await http(`/admin/access/registrations/${ID}`, { headers: cookie(STAFF) });
  assert.equal(response.status, 503, "REGDET_UNAVAILABLE answers 503");
  const html = await response.text();
  assert.match(html, /Company sign-ups are unavailable right now/);
  assert.doesNotMatch(html, /secret stack|Acme/);
  assert.equal(w.calls.queue, 1);
});

test("REGDET_PASSTHROUGH missing registration ports and existing paths retain their routing", async (t) => {
  const absent = await serve(t, undefined);
  assert.equal((await absent(`/admin/access/registrations/${ID}`, { headers: cookie(STAFF) })).status, 404);
  const w = world();
  const http = await serve(t, w.ports);
  assert.equal((await http("/admin/access/registrations?done=approved", { headers: cookie(STAFF) })).status, 200);
  assert.equal((await http("/admin/access/registrations?done=rejected", { headers: cookie(STAFF) })).status, 200);
  assert.equal((await http("/companies/register")).status, 200);
});
