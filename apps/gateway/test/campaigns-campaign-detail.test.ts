import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import type { CampaignRecord, CampaignsPage } from "../../../packages/reports/src/campaigns.js";
import { handleIdCards, type IdCardsHttpService } from "../src/reports/id-cards-http.js";

const campaign: CampaignRecord = {
  id: "chosen-id", utmSource: "source<&", utmMedium: "medium\"", utmCampaign: "launch <now>",
  utmContent: null, utmTerm: "term'", investment: "12.500&", retired: true, clicks: { recent: 7, total: 19 },
};
const page: CampaignsPage = { day: "2026-12-03", clickDays: 30, campaigns: [campaign], missing: [] };

interface RigOptions { page?: CampaignsPage | null; configured?: boolean; staff?: (viewer: string) => Promise<boolean>; throws?: boolean }
async function rig(t: TestContext, options: RigOptions = {}) {
  let pageCalls = 0;
  let writeCalls = 0;
  const campaignsPage = async () => { pageCalls++; if (options.throws) throw new Error("private stack detail"); return options.page === undefined ? page : options.page ?? undefined; };
  const isStaff = options.staff ?? (async (viewer: string) => viewer === "staff");
  const campaigns = { campaignsPage, campaignCreate: async () => { writeCalls++; return { id: "unused" }; }, campaignUpdate: async () => { writeCalls++; return true; }, campaignRetire: async () => { writeCalls++; return true; } };
  const service = options.configured === false ? undefined : { isStaff, campaigns } as unknown as IdCardsHttpService;
  const server = createServer((req, res) => {
    void handleIdCards(req, res, service, "https://studenthub.example", async session => ({ good: "staff", ordinary: "person" } as Record<string, string>)[session])
      .then(handled => { if (!handled) { res.writeHead(418); res.end("passthrough"); } })
      .catch(() => { if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" }); res.end("Unavailable"); });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = (path: string, init: RequestInit = {}) => fetch(root + path, { ...init, headers: { cookie: "__Host-studenthub_session=good", accept: "application/json", ...(init.headers as Record<string, string> | undefined) } });
  return { request, calls: () => pageCalls, writes: () => writeCalls };
}

test("CAMPAIGNDET_SHOW detail renders the escaped campaign and the exact JSON representation", async t => {
  const x = await rig(t);
  const response = await x.request("/communications/campaigns/chosen-id", { headers: { accept: "text/html" } });
  assert.equal(response.status, 200, "CAMPAIGNDET_SHOW HTML succeeds");
  assert.equal(response.headers.get("cache-control"), "no-store");
  const html = await response.text();
  assert.match(html, /<h1>launch &lt;now&gt;<\/h1>/, "CAMPAIGNDET_SHOW heading is escaped");
  for (const value of ["source&lt;&amp;", "medium&quot;", "launch &lt;now&gt;", "term&#39;", "12.500&amp;"]) assert.ok(html.includes(value), `escaped value ${value}`);
  assert.match(html, /<dt>Content<\/dt><dd><small>—<\/small><\/dd>/);
  assert.match(html, /Clicks \(30 days\)<\/dt><dd>7/); assert.match(html, /Clicks \(all time\)<\/dt><dd>19/);
  assert.match(html, />Retired</); assert.match(html, /href="\/communications\/campaigns">Back to campaigns/);
  const jsonResponse = await x.request("/communications/campaigns/chosen-id");
  assert.equal(jsonResponse.headers.get("content-type"), "application/json");
  assert.deepEqual(await jsonResponse.json(), { status: "ok", day: page.day, clickDays: page.clickDays, campaign }, "CAMPAIGNDET_SHOW JSON has only the accepted keys");
  assert.equal(x.calls(), 2);
  assert.equal(x.writes(), 0);
});

test("CAMPAIGNDET_READONLY detail has no controls and permits only GET after authorization", async t => {
  const x = await rig(t);
  const html = await (await x.request("/communications/campaigns/chosen-id", { headers: { accept: "text/html" } })).text();
  assert.doesNotMatch(html, /<form|<input|<button|<details|Edit|Create/, "CAMPAIGNDET_READONLY no edit form renders");
  for (const method of ["POST", "PUT", "DELETE"]) {
    const response = await x.request("/communications/campaigns/chosen-id", { method });
    assert.deepEqual([response.status, response.headers.get("allow")], [405, "GET"]);
  }
  const denied = await x.request("/communications/campaigns/chosen-id", { method: "POST", headers: { cookie: "__Host-studenthub_session=ordinary", accept: "application/json" } });
  assert.equal(denied.status, 404);
  assert.equal(x.writes(), 0, "CAMPAIGNDET_READONLY invokes no mutation service");
});

test("CAMPAIGNDET_INHERITS selects one campaign from one page read and rejects invalid requests before reading", async t => {
  const second = { ...campaign, id: "second", utmCampaign: "second campaign" };
  const x = await rig(t, { page: { ...page, campaigns: [campaign, second] } });
  const selected = await (await x.request("/communications/campaigns/second")).json() as { campaign: CampaignRecord };
  assert.equal(selected.campaign.id, "second", "CAMPAIGNDET_INHERITS asked id is selected");
  assert.equal(x.calls(), 1, "CAMPAIGNDET_INHERITS exactly one page read");
  const baselineHtml = await x.request("/communications/campaigns/missing", { headers: { accept: "text/html" } });
  const baselineHtmlBody = await baselineHtml.text();
  const baselineJson = await x.request("/communications/campaigns/missing"); const baselineJsonBody = await baselineJson.text();
  const before = x.calls();
  for (const path of ["/communications/campaigns/%ZZ", "/communications/campaigns/bad%2Fid", "/communications/campaigns/ok?query=1"]) {
    const html = await x.request(path, { headers: { accept: "text/html" } });
    assert.deepEqual([html.status, await html.text()], [baselineHtml.status, baselineHtmlBody]);
    const json = await x.request(path); assert.deepEqual([json.status, await json.text()], [baselineJson.status, baselineJsonBody]);
  }
  assert.equal(x.calls(), before, "CAMPAIGNDET_INHERITS malformed ids and queries do not read");
  const absent = await rig(t, { page: null });
  for (const accept of ["text/html", "application/json"]) assert.equal((await absent.request("/communications/campaigns/unknown", { headers: { accept } })).status, 404);
});

test("CAMPAIGNDET_DENY every unavailable or unauthorized caller gets not found without a page read", async t => {
  const scenarios: Array<[string, RigOptions, string | undefined]> = [
    ["no session", {}, undefined], ["unknown cookie", {}, "unknown"], ["not staff", {}, "ordinary"],
    ["staff check throws", { staff: async () => { throw new Error("no"); } }, "good"], ["service missing", { configured: false }, "good"],
  ];
  for (const [name, options, session] of scenarios) {
    const x = await rig(t, options);
    const responses: Array<[string, number]> = [];
    for (const accept of ["text/html", "application/json"]) {
      const headers: Record<string, string> = { accept, cookie: session ? `__Host-studenthub_session=${session}` : "" };
      const response = await x.request("/communications/campaigns/chosen-id", { headers });
      responses.push([accept, response.status]);
    }
    assert.equal(x.calls(), 0, "CAMPAIGNDET_DENY campaignsPage is not called");
    for (const [accept, status] of responses) assert.equal(status, 404, `${name} ${accept}`);
  }
});

test("CAMPAIGNDET_PASSTHROUGH list links to details and deeper paths remain unclaimed", async t => {
  // Use a live campaign here: retired rows intentionally have no retire control.
  const x = await rig(t, { page: { ...page, campaigns: [{ ...campaign, retired: false }] } });
  const html = await (await x.request("/communications/campaigns", { headers: { accept: "text/html" } })).text();
  assert.match(html, /href="\/communications\/campaigns\/chosen-id">View<\/a>/, "CAMPAIGNDET_PASSTHROUGH list has detail link");
  assert.match(html, /name="action" value="create"/); assert.match(html, /name="action" value="retire"/);
  for (const method of ["GET", "POST"]) {
    const response = await x.request("/communications/campaigns/chosen-id/x", { method });
    assert.deepEqual([response.status, await response.text()], [418, "passthrough"], `CAMPAIGNDET_PASSTHROUGH ${method} deeper path is unclaimed`);
  }
});

test("CAMPAIGNDET_UNAVAILABLE detail fails exactly like the list when campaignsPage throws", async t => {
  const x = await rig(t, { throws: true });
  for (const accept of ["text/html", "application/json"]) {
    const detail = await x.request("/communications/campaigns/chosen-id", { headers: { accept } });
    const list = await x.request("/communications/campaigns", { headers: { accept } });
    assert.deepEqual([detail.status, await detail.text()], [list.status, await list.text()]);
  }
});
