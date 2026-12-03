import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createGatewayServer } from "../src/index.js";
import type { CompanyRegistrationPorts } from "../src/access/company-registration.js";
import type { CompanyRegistration } from "../../../packages/access/src/index.js";

const ORIGIN = "https://studenthub.example.invalid";
const STAFF = "s".repeat(43), OUTSIDER = "o".repeat(43), UNKNOWN = "x".repeat(43);
const ID1 = "10000000-0000-4000-8000-000000000001";
const ID2 = "20000000-0000-4000-8000-000000000002";
const cookie = (value: string) => ({ cookie: `__Host-studenthub_session=${value}` });

const pending: CompanyRegistration = {
  id: ID1, companyName: "First <Company>", contactName: "Contact & One", contactPosition: "Lead <HR>",
  phoneNumber: "+965 1111 <222>", companyEmail: "first&mail@example.test", requestingFor: "People <now>",
  submitter: { principalId: "sender-1", displayName: "Sender <One>", email: "sender&one@example.test" },
  status: "pending", submittedAt: "2026-11-01T10:00:00.000Z", reviewedAt: null, reviewReason: null, orgId: null,
};
const decided: CompanyRegistration = {
  ...pending, id: ID2, companyName: "Decided & Company", contactName: "Second contact", contactPosition: "",
  requestingFor: "", submitter: { principalId: "sender-2", displayName: null, email: null }, status: "rejected",
  submittedAt: "2026-10-02T10:00:00.000Z", reviewedAt: "2026-10-03T11:00:00.000Z", reviewReason: "Reason <private>",
};

function setup(options: { queue?: () => Promise<{ pending: readonly CompanyRegistration[]; decided: readonly CompanyRegistration[] }>; includePorts?: boolean } = {}) {
  const calls = { queue: 0, mine: 0, submit: 0, review: 0, grants: 0 };
  const queue = options.queue ?? (async () => ({ pending: [pending], decided: [decided] }));
  const ports: CompanyRegistrationPorts = {
    sessions: { get: async (id) => id === STAFF ? { id, personId: "staff" } : id === OUTSIDER ? { id, personId: "outsider" } : undefined },
    reads: { callerGrants: async (id) => { calls.grants++; return id === "staff" ? [{ orgId: "root", role: "staff", scope: "subtree" }] : []; } },
    registrations: {
      queue: async () => { calls.queue++; return queue(); },
      mine: async () => { calls.mine++; return []; },
      submit: async () => { calls.submit++; return { kind: "submitted", id: ID1 }; },
    },
    service: { review: async () => { calls.review++; return { kind: "rejected" }; } }, operatorOrgIds: ["root"],
  };
  return { calls, ports: options.includePorts === false ? undefined : ports };
}

async function serve(t: TestContext, ports: CompanyRegistrationPorts | undefined) {
  const server = createGatewayServer(undefined, undefined, undefined, ports ? { registrations: ports, web: { origin: ORIGIN } } as never : undefined);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
  return (path: string, init: RequestInit = {}) => fetch(base + path, { redirect: "manual", ...init, headers: { accept: "text/html", ...init.headers } });
}

test("REGDET_SHOW a reviewer sees the escaped registration and decided fields", async (t) => {
  const w = setup(), http = await serve(t, w.ports);
  const response = await http(`${ID2 ? "/admin/access/registrations/" + ID2 : ""}?ignored=yes`, { headers: cookie(STAFF) });
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /<h1>Decided &amp; Company<span/, "REGDET_SHOW company heading is escaped");
  for (const value of ["Not approved", "Unknown", "no email address", "Second contact", "+965 1111 &lt;222&gt;", "first&amp;mail@example.test", "2026-10-02", "2026-10-03", "Reason &lt;private&gt;"])
    assert.ok(html.includes(value), `REGDET_SHOW includes ${value}`);
  assert.match(html, /href="\/admin\/access\/registrations"/, "REGDET_SHOW links back to the queue");
  assert.match(html, /class="workspace"/, "REGDET_SHOW uses the staff layout");
  assert.doesNotMatch(html, /<form[^>]+admin\/access\/registrations\//, "REGDET_SHOW has no review form");
  const pendingHtml = await (await http(`/admin/access/registrations/${ID1}`, { headers: cookie(STAFF) })).text();
  for (const value of ["First &lt;Company&gt;", "Waiting for review", "Sender &lt;One&gt;", "sender&amp;one@example.test", "Contact &amp; One", "Lead &lt;HR&gt;", "People &lt;now&gt;", "2026-11-01"])
    assert.ok(pendingHtml.includes(value), `REGDET_SHOW pending detail includes ${value}`);
  assert.equal(w.calls.queue, 2, "REGDET_SHOW each detail request reads queue once");
});

test("REGDET_READONLY a pending detail has no review controls and POST remains the review", async (t) => {
  const w = setup(), http = await serve(t, w.ports);
  const html = await (await http(`/admin/access/registrations/${ID1}`, { headers: cookie(STAFF) })).text();
  assert.doesNotMatch(html, /<form>|Approve|Reject|name="reason"/, "REGDET_READONLY no form or review control is rendered");
  const body = new URLSearchParams({ registrationId: ID1, action: "reject", reason: "A sound reason" });
  const posted = await http(`/admin/access/registrations/${ID1}`, { method: "POST", headers: { ...cookie(STAFF), origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, body });
  assert.equal(posted.status, 303, "REGDET_READONLY POST remains the review");
  assert.equal(w.calls.review, 1, "REGDET_READONLY POST calls review once");
  assert.equal((await http(`/admin/access/registrations/${ID1}`, { method: "HEAD", headers: cookie(STAFF) })).status, 404);
});

test("REGDET_INHERITS selects only the requested queued registration and unknown ids do not write", async (t) => {
  const w = setup(), http = await serve(t, w.ports);
  const html = await (await http(`/admin/access/registrations/${ID2}`, { headers: cookie(STAFF) })).text();
  assert.doesNotMatch(html, /First &lt;Company&gt;/, "REGDET_INHERITS another registration is not rendered");
  assert.match(html, /Decided &amp; Company/, "REGDET_INHERITS requested registration is rendered");
  assert.equal(w.calls.queue, 1, "REGDET_INHERITS queue is called once");
  assert.deepEqual([w.calls.mine, w.calls.submit, w.calls.review], [0, 0, 0], "REGDET_INHERITS no other registration method is called");
  const missing = await http("/admin/access/registrations/30000000-0000-4000-8000-000000000003?x=1", { headers: cookie(STAFF) });
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /This registration no longer exists\./);
  const before = w.calls.queue;
  assert.equal((await http("/admin/access/registrations/not-a-uuid", { headers: cookie(STAFF) })).status, 404);
  assert.equal((await http(`/admin/access/registrations/${ID1}/x`, { headers: cookie(STAFF) })).status, 404);
  assert.equal(w.calls.queue, before, "REGDET_INHERITS malformed and deeper paths do not read queue");
});

test("REGDET_DENY detail authorization is byte-identical to the queue and never reads registrations", async (t) => {
  const w = setup(), http = await serve(t, w.ports);
  for (const headers of [{}, cookie(UNKNOWN), cookie(OUTSIDER)]) {
    const queue = await http("/admin/access/registrations", { headers });
    const detail = await http(`/admin/access/registrations/${ID1}`, { headers });
    assert.equal(detail.status, 404, "REGDET_DENY detail is the unknown-path response");
    assert.equal(await detail.text(), await queue.text(), "REGDET_DENY detail denial matches queue denial byte-for-byte");
  }
  assert.equal(w.calls.queue, 0, "REGDET_DENY queue is never called for denied callers");
});

test("REGDET_UNAVAILABLE a failed detail read gets the queue unavailable page", async (t) => {
  const w = setup({ queue: async () => { throw new Error("secret stack detail"); } }), http = await serve(t, w.ports);
  const response = await http(`/admin/access/registrations/${ID1}`, { headers: cookie(STAFF) });
  assert.equal(response.status, 503, "REGDET_UNAVAILABLE thrown queue is a 503");
  const html = await response.text();
  assert.match(html, /Company sign-ups are unavailable right now/);
  assert.doesNotMatch(html, /secret stack detail|First &lt;Company&gt;/);
  const absent = setup({ includePorts: false }), absentHttp = await serve(t, absent.ports);
  assert.equal((await absentHttp(`/admin/access/registrations/${ID1}`, { headers: cookie(STAFF) })).status, 404);
});

test("REGDET_LINK the queue links each pending and decided row to its detail page and back", async (t) => {
  const odd: CompanyRegistration = { ...decided, id: "not-a-registration-id", companyName: "Odd Company" };
  const w = setup({ queue: async () => ({ pending: [pending], decided: [decided, odd] }) }), http = await serve(t, w.ports);
  const queueHtml = await (await http("/admin/access/registrations", { headers: cookie(STAFF) })).text();
  for (const [id, heading] of [[ID1, "<h1>First &lt;Company&gt;<span"], [ID2, "<h1>Decided &amp; Company<span"]] as const) {
    const href = `/admin/access/registrations/${id}`;
    assert.ok(queueHtml.includes(`<a class="text-link" href="${href}">Details</a>`), "REGDET_LINK each queued row links to its detail page");
    const detail = await http(href, { headers: cookie(STAFF) });
    assert.equal(detail.status, 200, "REGDET_LINK the link opens");
    const detailHtml = await detail.text();
    assert.ok(detailHtml.includes(heading), "REGDET_LINK the link opens that registration");
    assert.match(detailHtml, /<a class="text-link" href="\/admin\/access\/registrations">Back to company sign-ups<\/a>/, "REGDET_LINK the detail page links back");
    const back = await http("/admin/access/registrations", { headers: cookie(STAFF) });
    assert.equal(back.status, 200, "REGDET_LINK the way back opens the queue");
    assert.equal(await back.text(), queueHtml, "REGDET_LINK the way back is the same queue");
  }
  assert.ok(queueHtml.includes("Odd Company"), "REGDET_LINK the odd row is still listed");
  assert.ok(!queueHtml.includes("/admin/access/registrations/not-a-registration-id\">Details"), "REGDET_LINK no link for an id the detail route refuses");
  assert.equal((queueHtml.match(/name="action" value="approve"/g) ?? []).length, 1, "REGDET_LINK approve and reject stay on the queue for the pending row");
});
