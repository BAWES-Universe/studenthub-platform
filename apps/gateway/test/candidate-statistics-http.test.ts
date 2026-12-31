import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { CandidateStatisticsService, type CandidateStatisticsStore } from "../../../packages/reports/src/index.js";
import { handleIdCards, type IdCardsHttpService } from "../src/reports/id-cards-http.js";

async function rig(t: TestContext, withService = true, languageOf?: (person: string) => Promise<"en" | "ar">) {
  const reads: string[] = [];
  const store: CandidateStatisticsStore = {
    async read(person) {
      reads.push(person);
      return person === "alia"
        ? { lines: [{ currency: "KWD", candidateTotal: "12.500", paidOut: true, calculation: null }, { currency: "KWD", candidateTotal: "1.000", paidOut: false, calculation: null }], upcomingInterviews: 1 }
        : { lines: [], upcomingInterviews: 0 };
    },
  };
  const statistics = new CandidateStatisticsService(store, () => new Date("2026-11-27T10:00:00Z"));
  const service = { isStaff: async () => false, ...(withService ? { candidateStatistics: { own: (p: string) => statistics.own(p) } } : {}) } as unknown as IdCardsHttpService;
  const server = createServer(async (req, res) => {
    if (!await handleIdCards(req, res, service, "https://studenthub.example", async s => ({ "s-alia": "alia", "s-new": "new" } as Record<string, string>)[s], languageOf)) { res.writeHead(418); res.end(); }
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>(r => server.close(() => r())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (session?: string, accept = "application/json", method = "GET", path = "/profile/statistics") =>
    fetch(base + path, { method, headers: { ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}), accept } });
  return { call, reads };
}

test("CANDIDATE_STATISTICS_HTTP a person reads only their own figures, as JSON or a page", async (t) => {
  const x = await rig(t);
  const r = await x.call("s-alia");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.deepEqual(await r.json(), { status: "ok", worked: { hours: "0", minutes: 0, seconds: 0 }, money: [{ currency: "KWD", paid: "12.500", bonus: "0.000", earnings: "12.500" }], upcomingInterviews: 1 });
  const other = await x.call("s-alia", "application/json", "GET", "/profile/statistics?person=new");
  assert.equal(other.status, 200);
  assert.deepEqual(x.reads, ["alia", "alia"], "a person parameter is ignored: always the signed-in person");
  const html = await (await x.call("s-alia", "text/html")).text();
  assert.match(html, /<h1>Your statistics<\/h1>/);
  assert.match(html, /<td>KWD<\/td><td>12\.500<\/td><td>0\.000<\/td><td>12\.500<\/td>/);
  assert.match(html, /1 upcoming interview\./);
  assert.match(await (await x.call("s-new", "text/html")).text(), /Nothing has been paid out to you yet/);
});

test("CANDIDATE_STATISTICS_HTTP signed out gets 401, other methods 405, no service 404, other paths fall through", async (t) => {
  const x = await rig(t);
  assert.deepEqual([(await x.call()).status, (await x.call(undefined, "text/html")).status, (await x.call("s-bogus")).status], [401, 401, 401]);
  assert.equal((await x.call("s-alia", "application/json", "POST")).status, 405);
  assert.equal((await x.call("s-alia", "application/json", "GET", "/profile/statistics/extra")).status, 418);
  assert.deepEqual(x.reads, [], "nothing is read for a refused call");
  const none = await rig(t, false);
  assert.equal((await none.call("s-alia")).status, 404);
});

const I = (v: string) => `\u2066${v}\u2069`;
test("COMMS_STATISTICS_ARABIC a person who chose Arabic reads their statistics in Arabic, right to left", async (t) => {
  const asked: string[] = [];
  const x = await rig(t, true, async (p) => { asked.push(p); return "ar"; });
  const html = await (await x.call("s-alia", "text/html")).text();
  assert.match(html, /<html lang="ar" dir="rtl">/);
  assert.match(html, /<title>إحصاءاتك/);
  assert.match(html, /<h1>إحصاءاتك<\/h1>/);
  assert.ok(html.includes(`<p>الساعات: ${I("0")}، الدقائق: ${I("0")}، الثواني: ${I("0")}</p>`), "time worked as label: number, isolated");
  assert.ok(html.includes(`<tr><td>${I("KWD")}</td><td>${I("12.500")}</td><td>${I("0.000")}</td><td>${I("12.500")}</td></tr>`), "amounts isolated");
  assert.ok(html.includes(`المقابلات القادمة: ${I("1")}.`), "upcoming interviews");
  assert.ok(html.includes('<a class="text-link" href="/pay">عرض كل دفعة</a>'));
  assert.doesNotMatch(html.replace(/<head>[\s\S]*<\/head>/, ""), /Your statistics|upcoming interview|Nothing has been paid|Time worked|Earnings is/, "no English copy left in the page body");
  assert.match(await (await x.call("s-new", "text/html")).text(), /لم يُدفع لك أي مبلغ بعد/);
  assert.deepEqual(asked, ["alia", "new"], "the language is read for the signed-in person's page");
});

test("COMMS_STATISTICS_ARABIC English stays for English or a failed read; JSON and refusals never read the language", async (t) => {
  const asked: string[] = [];
  const en = await rig(t, true, async (p) => { asked.push(p); return "en"; });
  assert.match(await (await en.call("s-alia", "text/html")).text(), /<h1>Your statistics<\/h1>/);
  const broken = await rig(t, true, async () => { throw new Error("profile store down"); });
  const fallback = await broken.call("s-alia", "text/html");
  assert.equal(fallback.status, 200);
  assert.match(await fallback.text(), /<h1>Your statistics<\/h1>[\s\S]*1 upcoming interview\./);
  const ar = await rig(t, true, async (p) => { asked.push(`ar:${p}`); return "ar"; });
  assert.equal((await ar.call("s-alia")).headers.get("content-type"), "application/json");
  assert.equal((await ar.call(undefined, "text/html")).status, 401);
  assert.equal((await ar.call("s-alia", "text/html", "POST")).status, 405);
  assert.deepEqual(asked, ["alia"], "JSON, signed-out and refused calls read no language");
});
