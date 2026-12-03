import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { RECRUITER_ACTIVITY_COLUMNS, type RecruiterActivityPage, type RecruiterActivityRange } from "../../../packages/reports/src/recruiter-activity.js";
import { handleIdCards, type IdCardsHttpService } from "../src/reports/id-cards-http.js";

const counts = { placements: 1, requests: 2, suggestions: 3, notes: 4, invitations: 5, invitationsAccepted: 6, invitationsDeclined: 7 };
const member = { principalId: "staff:@-1", name: "Sara <Ops> & 'Hiring'", ...counts };
const page = (range: RecruiterActivityRange): RecruiterActivityPage => {
  const today = "2026-11-20", to = range.to ?? today, from = range.from ?? to;
  return { from, to, today, staff: [member, { principalId: "other", name: "Other person", ...counts }], totals: Object.fromEntries(RECRUITER_ACTIVITY_COLUMNS.map(c => [c.key, counts[c.key] * 2])) as typeof counts };
};

async function rig(t: TestContext, options: { staff?: boolean; throwsStaff?: boolean; configured?: boolean; throwsRead?: boolean; undefinedRead?: boolean } = {}) {
  const calls: { viewer: string; range: RecruiterActivityRange }[] = [];
  const isStaff = async (viewer: string) => { if (options.throwsStaff) throw new Error("private authority"); return options.staff ?? viewer !== "ordinary"; };
  const recruiters = async (viewer: string, range: RecruiterActivityRange) => {
    calls.push({ viewer, range });
    if (options.throwsRead) throw new Error("private recruiter failure");
    if (options.undefinedRead) return undefined;
    if (range.from === "bad") return { refused: "from" as const };
    return page(range);
  };
  const statistics = options.configured === false ? { page: async () => undefined } : { page: async () => undefined, recruiters };
  const service = { isStaff, statistics } as unknown as IdCardsHttpService;
  const server = createServer(async (req, res) => {
    try {
      if (!await handleIdCards(req, res, service, "https://studenthub.example", async session => ({ good: "viewer", ordinary: "ordinary" } as Record<string, string>)[session])) { res.writeHead(418); res.end(); }
    } catch { res.writeHead(503, { "content-type": "application/json" }); res.end(JSON.stringify({ status: "unavailable" })); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, session = "good", accept = "application/json", method = "GET") => fetch(base + path, { method, headers: { ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}), accept } });
  return { call, calls };
}

test("RECRUITERDET_SHOW one escaped member is rendered in HTML and returned unchanged in JSON", async t => {
  const x = await rig(t), path = "/workspace/statistics/recruiters/staff%3A%40-1?from=2026-11-01&to=2026-11-20";
  const response = await x.call(path, "good", "text/html"), html = await response.text();
  assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(html, /<h1>Sara &lt;Ops&gt; &amp; &#39;Hiring&#39;<\/h1>/, "RECRUITERDET_SHOW member heading is escaped");
  assert.match(html, /2026-11-01 to 2026-11-20 \(Kuwait days\)/);
  let position = -1;
  for (const [index, column] of RECRUITER_ACTIVITY_COLUMNS.entries()) { const next = html.indexOf(`<dt>${column.label}</dt><dd>${index + 1}</dd>`); assert.ok(next > position, column.label); position = next; }
  assert.match(html, /<form method="get" action="\/workspace\/statistics\/recruiters\/staff%3A%40-1">/);
  assert.match(html, /href="\/workspace\/statistics\/recruiters\?from=2026-11-01&amp;to=2026-11-20"/);
  assert.doesNotMatch(html, /Other person|All staff|<button(?! type="submit">Show)/, "RECRUITERDET_SHOW no other member or totals render");
  const jsonResponse = await x.call(path), body = await jsonResponse.json();
  assert.equal(jsonResponse.headers.get("content-type"), "application/json");
  assert.deepEqual(body, { status: "ok", from: "2026-11-01", to: "2026-11-20", today: "2026-11-20", member }, "RECRUITERDET_SHOW JSON has only the member and range");
});

test("RECRUITERDET_READONLY detail is GET-only after the same authorization", async t => {
  const x = await rig(t), path = "/workspace/statistics/recruiters/staff%3A%40-1";
  for (const method of ["POST", "PUT", "DELETE"]) { const response = await x.call(path, "good", "application/json", method); assert.deepEqual([response.status, response.headers.get("allow")], [405, "GET"]); }
  const denied = await rig(t, { staff: false });
  for (const method of ["GET", "POST"]) assert.deepEqual([method, (await denied.call(path, "good", "application/json", method)).status], [method, 404]);
  assert.equal(denied.calls.length, 0, "RECRUITERDET_READONLY denied methods never read");
});

test("RECRUITERDET_INHERITS selects only the asked row from one recruiters read with the unchanged range", async t => {
  const x = await rig(t), base = "/workspace/statistics/recruiters/staff%3A%40-1";
  for (const [query, expected] of [["", ["2026-11-20", "2026-11-20"]], ["?from=2026-11-01", ["2026-11-01", "2026-11-20"]], ["?to=2026-11-10", ["2026-11-10", "2026-11-10"]], ["?from=2026-11-01&to=2026-11-10", ["2026-11-01", "2026-11-10"]]] as const) {
    const body = await (await x.call(base + query)).json() as { from: string; to: string };
    assert.deepEqual([body.from, body.to], expected, "RECRUITERDET_INHERITS query range reaches recruiters unchanged");
  }
  assert.deepEqual(x.calls.map(c => c.range), [{ from: null, to: null }, { from: "2026-11-01", to: null }, { from: null, to: "2026-11-10" }, { from: "2026-11-01", to: "2026-11-10" }], "RECRUITERDET_INHERITS query range reaches recruiters unchanged");
  for (const suffix of ["missing", "", "%ZZ", "bad%20id", `${"a".repeat(257)}`]) assert.equal((await x.call(`/workspace/statistics/recruiters/${suffix}`)).status, 404, `RECRUITERDET_INHERITS ${suffix === "missing" ? "missing member is not found" : "malformed member is not found"}`);
  assert.equal(x.calls.length, 5, "RECRUITERDET_INHERITS malformed ids do not read and a missing row reads once");
  for (const query of ["?from=1&from=2", "?extra=1"]) for (const accept of ["application/json", "text/html"]) assert.equal((await x.call(base + query, "good", accept)).status, 400);
  for (const accept of ["application/json", "text/html"]) assert.equal((await x.call(base + "?from=bad", "good", accept)).status, 400);
  const unavailable = await rig(t, { undefinedRead: true });
  for (const accept of ["application/json", "text/html"]) assert.equal((await unavailable.call(base, "good", accept)).status, 404);
});

test("RECRUITERDET_DENY every unavailable or unauthorized configuration is identical not found before reading", async t => {
  const path = "/workspace/statistics/recruiters/staff%3A%40-1";
  for (const options of [{ staff: false }, { throwsStaff: true }, { configured: false }]) {
    const x = await rig(t, options);
    for (const accept of ["application/json", "text/html"]) { const response = await x.call(path, "good", accept); assert.equal(response.status, 404, "RECRUITERDET_DENY nonstaff detail is not found"); }
    assert.equal(x.calls.length, 0, "RECRUITERDET_DENY recruiters is not called");
  }
  const x = await rig(t);
  for (const session of ["", "bogus", "ordinary"]) for (const accept of ["application/json", "text/html"]) assert.equal((await x.call(path, session, accept)).status, 404);
  assert.equal(x.calls.length, 0, "RECRUITERDET_DENY unauthorized callers never read");
});

test("RECRUITERDET_PASSTHROUGH list rows link to encoded details and unrelated paths retain ownership", async t => {
  const x = await rig(t);
  const html = await (await x.call("/workspace/statistics/recruiters?from=2026-11-01&to=2026-11-20", "good", "text/html")).text();
  assert.match(html, /<th scope="row">Sara &lt;Ops&gt; &amp; &#39;Hiring&#39;<\/th><td>1<\/td>.*<a href="\/workspace\/statistics\/recruiters\/staff%3A%40-1\?from=2026-11-01&amp;to=2026-11-20">View Sara &lt;Ops&gt; &amp; &#39;Hiring&#39; activity<\/a>/s, "RECRUITERDET_PASSTHROUGH list has the encoded detail link");
  for (const path of ["/workspace/statistics/recruiters/staff%3A%40-1/x", "/not-a-report"]) assert.equal((await x.call(path)).status, 418, path);
  assert.equal((await x.call("/workspace/statistics/recruiters")).status, 200);
});

test("RECRUITERDET_UNAVAILABLE detail preserves the list's throwing-read behavior without disclosure", async t => {
  const x = await rig(t, { throwsRead: true });
  for (const path of ["/workspace/statistics/recruiters", "/workspace/statistics/recruiters/staff%3A%40-1"]) {
    const response = await x.call(path), body = await response.text();
    assert.equal(response.status, 503); assert.doesNotMatch(body, /private recruiter failure|Other person|Sara/);
  }
});
