import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { createSyntheticLoginRig } from "@studenthub/login-contract";
import { createGatewayServer, createLoginApplication } from "../src/index.js";
import type { BrowserLoginApplication } from "../src/web-ui.js";
import { handleIdCards, type IdCardsHttpService } from "../src/reports/id-cards-http.js";
import type { CertificateEntry } from "../../../packages/reports/src/certificates.js";

const A = "11111111-1111-4111-8111-111111111111", B = "22222222-2222-4222-8222-222222222222";
const row: CertificateEntry = { assignmentId: A, company: "Sultan <Center> & Co", store: "Avenues 'West'", startDate: "2026-03-01", endDate: null, until: "2026-11-20", ongoing: true };

async function rig(t: TestContext, options: { staff?: (id: string) => Promise<boolean>; list?: () => Promise<{ name: string | null; rows: readonly CertificateEntry[] } | undefined>; configured?: boolean } = {}) {
  const calls = { staff: [] as string[], list: [] as string[], pdf: [] as string[] };
  const isStaff = options.staff ?? (async id => id === "staff");
  const certificates = options.configured === false ? undefined : { own: async () => ({ name: null, rows: [] }), pdf: async (_v: string, id: string) => { calls.pdf.push(id); return undefined; },
    staffList: async (viewer: string, person: string) => { calls.list.push(`${viewer}:${person}`); return options.list ? options.list() : { name: "Alia <Badr>", rows: [row] }; } };
  const service = { async isStaff(id: string) { calls.staff.push(id); return isStaff(id); }, certificates } as unknown as IdCardsHttpService;
  const server = createServer(async (req, res) => { if (!await handleIdCards(req, res, service, undefined, async s => ({ good: "staff", holder: "alia" } as Record<string, string>)[s])) { res.writeHead(418); res.end("fallthrough"); } });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r)); t.after(() => new Promise<void>(r => server.close(() => r())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, session = "good", accept = "application/json", method = "GET") => fetch(base + path, { method, headers: { accept, ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}) } });
  return { call, calls };
}

test("STAFFCERT_SHOW staff see the selected escaped certificate in HTML and exact JSON", async t => {
  const x = await rig(t); const page = await x.call(`/workspace/certificates/${A}?person=alia%2B1`, "good", "text/html"); const html = await page.text();
  assert.equal(page.status, 200); assert.equal(page.headers.get("cache-control"), "no-store");
  assert.match(html, /Alia &lt;Badr&gt;/); assert.match(html, /Sultan &lt;Center&gt; &amp; Co/, "STAFFCERT_SHOW company is escaped"); assert.match(html, /Avenues &#39;West&#39;/);
  assert.match(html, /1 March 2026/); assert.match(html, /Still working/); assert.doesNotMatch(html, /<form|<input|<button/);
  assert.ok(html.includes(`/workspace/certificates/${A}.pdf`)); assert.ok(html.includes("/workspace/certificates?person=alia%2B1"));
  const json = await x.call(`/workspace/certificates/${A}?person=alia`); assert.match(json.headers.get("content-type") ?? "", /^application\/json/);
  assert.deepEqual(await json.json(), { status: "ok", name: "Alia <Badr>", row }, "STAFFCERT_SHOW JSON has only name and the selected row");
});

test("STAFFCERT_READONLY detail is GET-only after the staff authorization check", async t => {
  const x = await rig(t); const post = await x.call(`/workspace/certificates/${A}?person=alia`, "good", "application/json", "POST");
  assert.equal(post.status, 405); assert.equal(post.headers.get("allow"), "GET"); assert.deepEqual(x.calls.list, []);
  for (const accept of ["application/json", "text/html"]) {
    const denied = await x.call(`/workspace/certificates/${A}?person=alia`, "holder", accept, "POST");
    const unknown = await x.call("/workspace/certificates/not-a-row?person=alia", "holder", accept, "GET");
    assert.equal(denied.status, 404); assert.equal(denied.headers.get("content-type"), unknown.headers.get("content-type")); assert.equal(await denied.text(), await unknown.text());
  }
  assert.deepEqual(x.calls.list, []);
});

test("STAFFCERT_INHERITS selects only from one exact staff list read and rejects invalid requests", async t => {
  const x = await rig(t); const missing = await x.call(`/workspace/certificates/${B}?person=alia`); assert.equal(missing.status, 404, "STAFFCERT_INHERITS another assignment is not selected");
  assert.deepEqual(x.calls.list, ["staff:alia"]);
  for (const accept of ["application/json", "text/html"]) {
    const reference = await x.call(`/workspace/certificates/${B}?person=alia`, "good", accept); const referenceBody = await reference.text();
    for (const suffix of [`bad?person=alia`, `${A}`, `${A}?person=`, `${A}?person=a&person=b`, `${A}?person=a&x=1`]) {
      const rejected = await x.call(`/workspace/certificates/${suffix}`, "good", accept);
      assert.equal(rejected.status, 404, "STAFFCERT_INHERITS malformed ids and queries do not read staffList");
      assert.equal(rejected.headers.get("content-type"), reference.headers.get("content-type")); assert.equal(await rejected.text(), referenceBody);
    }
  }
  assert.deepEqual(x.calls.list, ["staff:alia", "staff:alia", "staff:alia"], "STAFFCERT_INHERITS malformed ids and queries do not read staffList");
  const absent = await rig(t, { list: async () => undefined }); assert.equal((await absent.call(`/workspace/certificates/${A}?person=alia`)).status, 404); assert.deepEqual(absent.calls.list, ["staff:alia"]);
});

test("STAFFCERT_DENY every refused or unconfigured caller is hidden before staffList", async t => {
  const throwing = await rig(t, { staff: async () => { throw Error("secret"); } });
  for (const accept of ["application/json", "text/html"]) for (const session of ["", "holder", "unknown", "good"]) assert.equal((await throwing.call(`/workspace/certificates/${A}?person=alia`, session, accept)).status, 404, "STAFFCERT_DENY refused caller is not served");
  assert.deepEqual(throwing.calls.list, [], "STAFFCERT_DENY refused callers never call staffList");
  const missing = await rig(t, { configured: false }); assert.equal((await missing.call(`/workspace/certificates/${A}?person=alia`)).status, 404); assert.deepEqual(missing.calls.list, []);
});

test("STAFFCERT_PASSTHROUGH staff list links to detail while unrelated and deeper paths retain behavior", async t => {
  const x = await rig(t); const list = await x.call("/workspace/certificates?person=alia%2B1", "good", "text/html"); const html = await list.text();
  assert.ok(html.includes(`/workspace/certificates/${A}.pdf`)); assert.ok(html.includes(`/workspace/certificates/${A}?person=alia%2B1`), "STAFFCERT_PASSTHROUGH staff rows link to detail");
  assert.equal((await x.call(`/workspace/certificates/${A}/x?person=alia`)).status, 418); assert.equal((await x.call("/profile/certificates", "holder")).status, 200);
});

test("STAFFCERT_UNAVAILABLE detail and list share the real gateway error boundary", async t => {
  const loginRig = createSyntheticLoginRig(createLoginApplication); await loginRig.sessions.put({ id: "s".repeat(43), personId: "staff" });
  const certificates = { own: async () => ({ name: null, rows: [] }), pdf: async () => undefined, staffList: async () => { throw Error("private stack"); } };
  const idCards = { isStaff: async () => true, certificates } as unknown as IdCardsHttpService;
  const login = { ...loginRig.app, staffMessages: { idCards }, web: { origin: "https://studenthub.invalid", profiles: { readOwn: async () => ({ kind: "not_found" }) } } } as unknown as BrowserLoginApplication;
  const server = createGatewayServer(undefined, undefined, undefined, login); await new Promise<void>(r => server.listen(0, "127.0.0.1", r)); t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert(address && typeof address !== "string"); const base = `http://127.0.0.1:${address.port}`, cookie = `__Host-studenthub_session=${"s".repeat(43)}`;
  for (const accept of ["application/json", "text/html"]) { const headers = { accept, cookie }; const detail = await fetch(`${base}/workspace/certificates/${A}?person=alia`, { headers }), list = await fetch(`${base}/workspace/certificates?person=alia`, { headers });
    assert.equal(detail.status, 503); assert.equal(detail.status, list.status); assert.equal(detail.headers.get("content-type"), list.headers.get("content-type"));
    const detailBody = await detail.text(), listBody = await list.text(); assert.equal(detailBody, listBody, `STAFFCERT_UNAVAILABLE ${accept} uses the shared error response`);
    assert.doesNotMatch(detailBody, /private stack|\bat\s+\S+|11111111-1111/); if (accept === "application/json") assert.deepEqual(JSON.parse(detailBody), { ok: false, error: "service_unavailable" }); else assert.match(detailBody, /StudentHub isn.t responding right now/);
  }
});
