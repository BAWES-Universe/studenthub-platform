import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { CampaignsService, type CampaignsStore, type CampaignRecord } from "../../../packages/reports/src/index.js";
import type { CampaignLink } from "../../../packages/reports/src/index.js";
import { handleCampaignClick } from "../src/reports/campaigns-http.js";
import { handleIdCards, type IdCardsHttpService } from "../src/reports/id-cards-http.js";

// A tiny in-memory store so the whole route, service and store line up as production wires them.
function memory() {
  const rows = new Map<string, CampaignRecord>();
  let n = 0;
  const key = (r: Pick<CampaignRecord, "utmSource" | "utmMedium" | "utmCampaign" | "utmContent" | "utmTerm">) => JSON.stringify([r.utmSource, r.utmMedium, r.utmCampaign, r.utmContent, r.utmTerm]);
  const live = () => [...rows.values()].filter(r => !r.retired);
  const store: CampaignsStore = {
    async click() { return false; },
    async list() { return [...rows.values()].sort((a, b) => Number(a.retired) - Number(b.retired)); },
    async create(v) {
      if (live().some(r => key(r) === key(v))) return { refused: "duplicate" };
      const id = `c${++n}`; rows.set(id, { id, ...v, retired: false, clicks: { recent: 0, total: 0 } }); return { id };
    },
    async update(id, v) {
      const r = rows.get(id); if (!r) return { refused: "unknown" }; if (r.retired) return { refused: "retired" };
      if (live().some(o => o.id !== id && key(o) === key(v))) return { refused: "duplicate" };
      rows.set(id, { ...r, ...v }); return true;
    },
    async retire(id) { const r = rows.get(id); if (!r) return { refused: "unknown" }; if (r.retired) return { refused: "retired" }; rows.set(id, { ...r, retired: true }); return true; },
  };
  return { store, rows };
}

async function rig(t: TestContext) {
  const { store, rows } = memory();
  // Seed one campaign with clicks so the list shows real figures.
  rows.set("seed", { id: "seed", utmSource: "newsletter", utmMedium: "email", utmCampaign: "launch", utmContent: null, utmTerm: "kuwait", investment: "12.500", retired: false, clicks: { recent: 2, total: 9 } });
  const isStaff = async (id: string) => id === "staff";
  const campaigns = new CampaignsService(store, { isStaff }, () => new Date("2026-11-23T09:00:00Z"));
  const service = { isStaff, campaigns: { campaignsPage: (v: string) => campaigns.page(v), campaignCreate: (v: string, i: never) => campaigns.create(v, i),
    campaignUpdate: (v: string, id: string, i: never) => campaigns.update(v, id, i), campaignRetire: (v: string, id: string) => campaigns.retire(v, id) } } as unknown as IdCardsHttpService;
  const server = createServer(async (req, res) => {
    if (!await handleIdCards(req, res, service, "https://studenthub.example", async s => ({ "s-alia": "alia", "s-staff": "staff" } as Record<string, string>)[s])) { res.writeHead(418); res.end(); }
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>(r => server.close(() => r())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/communications/campaigns`;
  const get = (session?: string, accept = "application/json") => fetch(base, { headers: { ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}), accept } });
  const post = (session: string | undefined, body: string, headers: Record<string, string> = {}) => fetch(base, { method: "POST", redirect: "manual", body,
    headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://studenthub.example", ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}), ...headers } });
  const call = (session: string | undefined, method: string) => fetch(base, { method, headers: { ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}),
    accept: "application/json", "content-type": "application/x-www-form-urlencoded", origin: "https://studenthub.example" } });
  return { get, post, call, rows };
}

test("CAMPAIGNS_HTTP staff see the campaigns, their clicks, the not-available figures and the new-campaign form", async (t) => {
  const x = await rig(t);
  const body = await (await x.get("s-staff")).json() as { day: string; clickDays: number; campaigns: CampaignRecord[]; missing: { label: string }[] };
  assert.equal(body.day, "2026-11-23");
  assert.deepEqual(body.campaigns.find(c => c.id === "seed")!.clicks, { recent: 2, total: 9 });
  assert.deepEqual(body.missing.map(m => m.label), ["Signups", "Revenue"]);
  const html = await (await x.get("s-staff", "text/html")).text();
  assert.match(html, /<h1>Marketing campaigns<\/h1>/);
  assert.match(html, /Recent clicks are the last 30 days/);
  assert.match(html, /Signups: Not available <small>\(waits on attribution at signup/);
  assert.match(html, /<td>newsletter<\/td>/);
  assert.match(html, /<input type="hidden" name="action" value="create">/);
});

test("CAMPAIGNS_HTTP everyone who is not staff gets the same not found for every method, and the path is this route's", async (t) => {
  const x = await rig(t);
  for (const session of [undefined, "s-alia"]) for (const method of ["GET", "POST", "DELETE"]) {
    const r = await x.call(session, method);
    assert.equal(r.status, 404, `${method} ${session}`);
  }
});

test("CAMPAIGNS_HTTP staff create a campaign, same origin only, and a duplicate is refused", async (t) => {
  const x = await rig(t);
  const created = await x.post("s-staff", "action=create&utmSource=google&utmMedium=cpc&utmCampaign=spring", { accept: "application/json" });
  assert.equal(created.status, 201);
  assert.equal((await created.json() as { status: string }).status, "ok");
  assert.ok([...x.rows.values()].some(r => r.utmCampaign === "spring"));
  // Same values again: duplicate, reported as a 400 with the field, and nothing new stored.
  const before = x.rows.size;
  const dup = await x.post("s-staff", "action=create&utmSource=google&utmMedium=cpc&utmCampaign=spring", { accept: "application/json" });
  assert.equal(dup.status, 400); assert.deepEqual(await dup.json(), { status: "invalid", field: "duplicate" });
  assert.equal(x.rows.size, before);
  // Cross origin is refused before anything is read.
  assert.equal((await x.post("s-staff", "action=create&utmSource=x&utmMedium=y&utmCampaign=z", { origin: "https://evil.example" })).status, 403);
  // An HTML create redirects back to the page.
  const html = await x.post("s-staff", "action=create&utmSource=twitter&utmMedium=social&utmCampaign=xmas", { accept: "text/html" });
  assert.deepEqual([html.status, html.headers.get("location")], [303, "/communications/campaigns"]);
});

test("CAMPAIGNS_HTTP a refused create re-renders the page with the reason for HTML; a bad form or action is a 400", async (t) => {
  const x = await rig(t);
  const refused = await x.post("s-staff", "action=create&utmSource=&utmMedium=email&utmCampaign=c", { accept: "text/html" });
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /role="alert">The source is required/);
  assert.equal((await x.post("s-staff", "action=create&utmSource=s&utmMedium=m&utmCampaign=c&bogus=1")).status, 400, "an unknown field");
  assert.equal((await x.post("s-staff", "action=delete&id=seed")).status, 400, "an unknown action");
  assert.equal((await x.post("s-staff", "action=create&utmSource=s&utmSource=t&utmMedium=m&utmCampaign=c")).status, 400, "a repeated field");
});

test("CAMPAIGNS_HTTP staff update and retire a campaign; unknown and retired are refused", async (t) => {
  const x = await rig(t);
  const ok = await x.post("s-staff", "action=update&id=seed&utmSource=newsletter&utmMedium=email&utmCampaign=relaunch&investment=5.000", { accept: "application/json" });
  assert.equal(ok.status, 200);
  assert.equal(x.rows.get("seed")!.utmCampaign, "relaunch");
  assert.equal(x.rows.get("seed")!.investment, "5.000");
  assert.deepEqual(await (await x.post("s-staff", "action=update&id=ghost&utmSource=s&utmMedium=m&utmCampaign=c", { accept: "application/json" })).json(), { status: "invalid", field: "unknown" });
  const retired = await x.post("s-staff", "action=retire&id=seed", { accept: "application/json" });
  assert.equal(retired.status, 200); assert.equal(x.rows.get("seed")!.retired, true);
  assert.deepEqual(await (await x.post("s-staff", "action=retire&id=seed", { accept: "application/json" })).json(), { status: "invalid", field: "retired" });
});

test("CAMPAIGNS_HTTP a full multilingual form of 100-character fields round-trips", async (t) => {
  const x = await rig(t);
  // 3-byte characters percent-encode to 9 bytes each, so five full fields pass 4,096 bytes.
  const cjk = (c: string) => c.repeat(100), ar = "ح".repeat(100);
  const fields = { utmSource: cjk("広"), utmMedium: cjk("告"), utmCampaign: ar, utmContent: cjk("内"), utmTerm: cjk("語") };
  const body = new URLSearchParams({ action: "create", ...fields, investment: "123456789.999" }).toString();
  assert.ok(Buffer.byteLength(body) > 4096, `the form is ${Buffer.byteLength(body)} bytes`);
  const created = await x.post("s-staff", body, { accept: "application/json" });
  assert.equal(created.status, 201);
  const row = [...x.rows.values()].find(r => r.utmCampaign === ar)!;
  assert.deepEqual({ utmSource: row.utmSource, utmMedium: row.utmMedium, utmCampaign: row.utmCampaign, utmContent: row.utmContent, utmTerm: row.utmTerm, investment: row.investment }, { ...fields, investment: "123456789.999" });
});

test("REPORTS_CAMPAIGNS a page opened from a campaign link counts once and goes to the same address without the tags", async (t) => {
  const seen: CampaignLink[] = []; let broken = false;
  const service = { async campaignClick(link: CampaignLink) { if (broken) throw Error("database down"); seen.push(link); return true; } };
  const server = createServer(async (req, res) => { if (!await handleCampaignClick(req, res, service)) { res.writeHead(418); res.end(); } });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const open = async (path: string, init: RequestInit = {}) => {
    const res = await fetch(base + path, { redirect: "manual", ...init, headers: { accept: "text/html", ...(init.headers as Record<string, string>) } });
    return { status: res.status, to: res.headers.get("location"), cache: res.headers.get("cache-control") };
  };
  const on = (to: string) => ({ status: 302, to, cache: "no-store" });
  assert.deepEqual(await open("/?utm_id=utm_legacy-1"), on("/"));
  assert.deepEqual(await open("/login/universe?returnTo=%2Fwork&utm_id=a&utm_source=x"), on("/login/universe?returnTo=%2Fwork"));
  assert.deepEqual(await open("/jobs?utm_source=insta&utm_medium=story&utm_campaign=ramadan"), on("/jobs"));
  assert.deepEqual(seen.splice(0), [{ id: "utm_legacy-1" }, { id: "a" },
    { values: { utmSource: "insta", utmMedium: "story", utmCampaign: "ramadan", utmContent: null, utmTerm: null } }]);
  // Tags that name no campaign, and a browser loading ahead of a visit, still get the page but count nothing.
  assert.deepEqual(await open("/?utm_source=insta"), on("/"));
  assert.deepEqual(await open(`/?utm_id=${"x".repeat(101)}`), on("/"));
  assert.deepEqual(await open("/?utm_id=a", { headers: { "sec-purpose": "prefetch;prerender" } }), on("/"));
  assert.deepEqual(seen, []);
  // Not a page view, or not tagged: left to the other routes. An address that would leave this site is never redirected to.
  for (const [path, init] of [["/", {}], ["/?note=utm_id", {}], ["/?utm_id=a", { method: "POST" }], ["/?utm_id=a", { headers: { accept: "application/json" } }]] as [string, RequestInit][]) {
    assert.equal((await open(path, init)).status, 418, `${path} ${init.method ?? "GET"} is left to the other routes`);
  }
  assert.deepEqual(seen, [], "and counts nothing");
  for (const path of ["//elsewhere.example/?utm_id=a", "/%5C/../\\elsewhere.example?utm_id=a"]) {
    const got = await open(path);
    assert.ok(got.status === 418 || (got.status === 302 && /^\/(?![/\\])/.test(got.to ?? "")), `${path}: ${JSON.stringify(got)}`);
  }
  broken = true;
  assert.deepEqual(await open("/work?utm_id=a"), on("/work"), "a failed count never costs the visitor the page");
});

test("REPORTS_CAMPAIGNS a slow count never holds up the visitor: one try, the page at the deadline, nothing left behind", { timeout: 10_000 }, async (t) => {
  const tries: CampaignLink[] = []; let settle!: { resolve(v: boolean): void; reject(e: Error): void };
  let started: () => void = () => undefined;
  const service = { campaignClick(link: CampaignLink) {
    tries.push(link);
    return new Promise<boolean>((resolve, reject) => { settle = { resolve, reject }; started(); });
  } };
  // Resolves when the next count starts.
  const nextCall = () => new Promise<void>(r => { started = r; });
  const unhandled: unknown[] = []; const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  const server = createServer(async (req, res) => { if (!await handleCampaignClick(req, res, service, 100)) { res.writeHead(418); res.end(); } });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>(r => { process.off("unhandledRejection", onUnhandled); server.closeAllConnections(); server.close(() => r()); }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const timers = () => process.getActiveResourcesInfo().filter(k => k === "Timeout").length;
  const visit = async (path: string) => {
    const started = Date.now();
    const res = await fetch(base + path, { redirect: "manual", headers: { accept: "text/html" }, signal: AbortSignal.timeout(3_000) });
    return { status: res.status, to: res.headers.get("location"), took: Date.now() - started };
  };
  const quiet = timers();
  let call = nextCall();
  // The count never answers: the visitor still gets the page at the deadline, and the count was tried once.
  const slow = await visit("/jobs?utm_id=a");
  assert.deepEqual([slow.status, slow.to, tries.length], [302, "/jobs", 1]);
  assert.ok(slow.took >= 90 && slow.took < 1_000, `sent at the deadline (${slow.took} ms)`);
  assert.equal(timers(), quiet, "the deadline timer is cleared");
  // The late outcome, even a failure, is ignored: no retry, no second count, no unhandled rejection.
  settle.reject(Error("database down"));
  await new Promise(r => setTimeout(r, 50));
  assert.deepEqual([tries.length, unhandled], [1, []]);
  // A count that answers quickly sends the page at once.
  await call;
  call = nextCall();
  const fast = visit("/work?utm_id=b");
  await call; // the second count has started, so `settle` is its deferred
  settle.resolve(true);
  const got = await fast;
  assert.deepEqual([got.status, got.to, tries.length], [302, "/work", 2]);
  assert.ok(got.took < 90, `sent when the count answered (${got.took} ms)`);
  assert.equal(timers(), quiet, "and its timer is cleared too");
  // A count that throws before it starts costs nothing either.
  const broken = { campaignClick(): Promise<boolean> { throw Error("no pool"); } };
  const res = await new Promise<number>(resolve => {
    const s2 = createServer(async (req, res2) => { await handleCampaignClick(req, res2, broken, 100); });
    s2.listen(0, "127.0.0.1", async () => {
      const r = await fetch(`http://127.0.0.1:${(s2.address() as AddressInfo).port}/?utm_id=c`, { redirect: "manual", headers: { accept: "text/html" }, signal: AbortSignal.timeout(3_000) }).catch(() => undefined);
      s2.closeAllConnections(); s2.close(); resolve(r?.status ?? 0);
    });
  });
  assert.equal(res, 302);
  assert.deepEqual(unhandled, []);
});
