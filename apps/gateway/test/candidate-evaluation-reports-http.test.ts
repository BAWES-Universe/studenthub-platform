import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { CandidateEvaluationReportsService, EvaluationBankService, type CandidateEvaluationReportsStore, type EvaluationReportRow } from "../../../packages/reports/src/index.js";
import { handleIdCards, type IdCardsHttpService } from "../src/reports/id-cards-http.js";

// A-30 slice 4: operator admins list every evaluation written, filtered, through the real reports handler and service, on an in-memory store.
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
function row(n: number, over: Partial<EvaluationReportRow> = {}): EvaluationReportRow {
  return { id: id(n), personId: "alia", personName: "Alia <A>", department: 1, startDate: "2026-11-01", endDate: "2026-11-30", staffName: "Sara", createdAt: `2026-12-01 10:${String(n % 60).padStart(2, "0")}`, averageRating: "8.5", ...over };
}

async function rig(t: TestContext, rows: EvaluationReportRow[] = [row(2, { personId: "a b", personName: null, department: 3, staffName: null }), row(1)]) {
  let reads = 0;
  const staffOf = (r: EvaluationReportRow) => (r.staffName === "Sara" ? "sara" : null);
  const store: CandidateEvaluationReportsStore = {
    async reports(f, limit, offset) {
      reads++;
      const hits = rows.filter(r => (f.staff === null || staffOf(r) === f.staff) && (f.person === null || r.personId === f.person) && (f.department === null || r.department === f.department));
      return { total: hits.length, rows: hits.slice(offset, offset + limit) };
    },
    async reportChoices() { reads++; return { staff: [{ id: "sara", name: "Sara <S>" }], people: [{ id: "a b", name: null }, { id: "alia", name: "Alia <A>" }] }; },
  };
  const isStaff = async (v: string) => v === "staff" || v === "admin";
  const isAdmin = async (v: string) => v === "admin";
  const reports = new CandidateEvaluationReportsService(store, { isAdmin });
  const bank = new EvaluationBankService({ async questions() { return []; }, async create() { return { id: "x" }; }, async update() { return true; }, async retire() { return true; } }, { isStaff, isAdmin });
  const service = { isStaff, candidateEvaluations: { bank: (v: string) => bank.page(v), mayManage: (v: string) => bank.mayManage(v), reports: (v: string, q: never) => reports.page(v, q) } } as unknown as IdCardsHttpService;
  const server = createServer(async (req, res) => {
    if (!await handleIdCards(req, res, service, "https://studenthub.example", async s => ({ "s-alia": "alia", "s-staff": "staff", "s-admin": "admin" } as Record<string, string>)[s])) { res.writeHead(418); res.end(); }
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>(r => server.close(() => r())));
  const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}/candidate-evaluations`;
  const get = (path: string, session?: string, accept = "application/json", method = "GET") =>
    fetch(`${root}${path}`, { method, headers: { ...(session ? { cookie: `__Host-studenthub_session=${session}` } : {}), accept } });
  return { get, reads: () => reads };
}

test("EVALREPORT_LIST admins see every evaluation, newest first, escaped, with the person and writer, and filters by name", async (t) => {
  const x = await rig(t);
  const res = await x.get("/reports", "s-admin");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const body = await res.json() as { total: number; pageCount: number; rows: { id: string }[]; filter: unknown };
  assert.deepEqual([body.total, body.pageCount, body.rows.map(r => r.id), body.filter], [2, 1, [id(2), id(1)], { staff: null, person: null, department: null, page: 1 }], "EVALREPORT_LIST json");
  const html = await (await x.get("/reports", "s-admin", "text/html")).text();
  assert.match(html, /<h1>Candidate evaluations written<\/h1>/);
  assert.match(html, /<p>2 evaluations\.<\/p>/, "EVALREPORT_LIST count");
  assert.match(html, new RegExp(`<a href="/candidate-evaluations/evaluations/${id(1)}">Sales Associate</a></th><td><a href="/candidate-evaluations/people/alia">Alia &lt;A&gt;</a></td><td>2026-11-01 to 2026-11-30</td><td>8.5</td><td>Sara</td>`), "EVALREPORT_LIST row");
  assert.match(html, /<a href="\/candidate-evaluations\/people\/a%20b">Unnamed person<\/a><\/td>.*?<td><small>Unknown<\/small><\/td>/, "EVALREPORT_LIST unnamed and unknown");
  assert.doesNotMatch(html, /<A>|<S>/, "EVALREPORT_LIST escaped");
  assert.match(html, /<select name="staff"><option value="">Any staff member<\/option><option value="sara">Sara &lt;S&gt;<\/option><\/select>/, "EVALREPORT_LIST filters");
  assert.match(html, /<select name="person"><option value="">Anyone<\/option><option value="a b">Unnamed person<\/option><option value="alia">Alia &lt;A&gt;<\/option><\/select>/, "EVALREPORT_LIST filters");
  assert.match(html, /<option value="5">Outdoor Sales Representative<\/option><\/select>/, "EVALREPORT_LIST filters");
  assert.doesNotMatch(html, /<nav/, "EVALREPORT_LIST one page, no pager");
});

test("EVALREPORT_FILTER each filter narrows the list, together they combine, and the chosen ones stay selected", async (t) => {
  const x = await rig(t);
  const ids = async (q: string) => ((await (await x.get(`/reports?${q}`, "s-admin")).json()) as { rows: { id: string }[] }).rows.map(r => r.id);
  assert.deepEqual(await ids("staff=sara"), [id(1)], "EVALREPORT_FILTER staff");
  assert.deepEqual(await ids("person=a+b"), [id(2)], "EVALREPORT_FILTER person");
  assert.deepEqual(await ids("department=3"), [id(2)], "EVALREPORT_FILTER department");
  assert.deepEqual(await ids("staff=sara&department=3"), [], "EVALREPORT_FILTER combined");
  assert.deepEqual(await ids("staff=&person=&department="), [id(2), id(1)], "EVALREPORT_FILTER empty means any");
  const html = await (await x.get("/reports?staff=sara&department=1", "s-admin", "text/html")).text();
  assert.match(html, /<option value="sara" selected>/, "EVALREPORT_FILTER selected");
  assert.match(html, /<option value="1" selected>Sales Associate/, "EVALREPORT_FILTER selected");
  assert.match(html, /<p>1 evaluation\.<\/p>/, "EVALREPORT_FILTER singular");
  assert.match(await (await x.get("/reports?department=4", "s-admin", "text/html")).text(), /<p>No evaluations match\.<\/p>/, "EVALREPORT_FILTER none");
});

test("EVALREPORT_PAGES fifty a page, newest first, with links that keep the filters", async (t) => {
  const x = await rig(t, Array.from({ length: 120 }, (_, i) => row(120 - i)));
  const first = await (await x.get("/reports?department=1", "s-admin")).json() as { rows: { id: string }[]; pageCount: number };
  assert.deepEqual([first.rows.length, first.pageCount, first.rows[0]!.id], [50, 3, id(120)], "EVALREPORT_PAGES first");
  const second = await (await x.get("/reports?department=1&page=2", "s-admin", "text/html")).text();
  assert.match(second, /<nav aria-label="Pages"><p>Page 2 of 3\. <a rel="prev" href="\/candidate-evaluations\/reports\?department=1">Newer<\/a> <a rel="next" href="\/candidate-evaluations\/reports\?department=1&amp;page=3">Older<\/a><\/p><\/nav>/, "EVALREPORT_PAGES links");
  const last = await (await x.get("/reports?department=1&page=3", "s-admin")).json() as { rows: { id: string }[] };
  assert.deepEqual([last.rows.length, last.rows.at(-1)!.id], [20, id(1)], "EVALREPORT_PAGES last");
  assert.match(await (await x.get("/reports?page=9", "s-admin", "text/html")).text(), /<p>No evaluations on this page\.<\/p>/, "EVALREPORT_PAGES past the end");
});

test("EVALREPORT_HIDDEN everyone but operator admins gets the same not found, whatever the method or query, and nothing is read", async (t) => {
  const x = await rig(t);
  for (const [session, method, query] of [[undefined, "GET", ""], ["s-alia", "GET", ""], ["s-staff", "GET", ""], ["s-staff", "POST", ""], ["s-staff", "GET", "?department=9"]] as const) {
    const res = await x.get(`/reports${query}`, session, "application/json", method);
    assert.equal(res.status, 404, `EVALREPORT_HIDDEN ${session ?? "signed out"} ${method}${query}`);
    assert.deepEqual(await res.json(), { status: "not_found" }, `EVALREPORT_HIDDEN ${session ?? "signed out"} ${method}${query}`);
  }
  assert.equal(x.reads(), 0, "EVALREPORT_HIDDEN nothing read");
  const staffBank = await (await x.get("", "s-staff", "text/html")).text();
  assert.doesNotMatch(staffBank, /\/candidate-evaluations\/reports/, "EVALREPORT_HIDDEN no link for staff");
  assert.match(await (await x.get("", "s-admin", "text/html")).text(), /<a href="\/candidate-evaluations\/reports">All evaluations written<\/a>/, "EVALREPORT_HIDDEN link for admins");
});

test("EVALREPORT_REFUSE admins get 400 for a malformed filter or an unknown key, a 405 for other methods, and nothing is read", async (t) => {
  const x = await rig(t);
  const cases: [string, string][] = [["department=6", "invalid_department"], ["page=0", "invalid_page"], ["staff=a%2Fb", "invalid_staff"], ["person=x%0A", "invalid_person"],
    ["sort=name", "form"], ["department=1&department=2", "form"]];
  for (const [query, field] of cases) {
    const res = await x.get(`/reports?${query}`, "s-admin");
    assert.equal(res.status, 400, `EVALREPORT_REFUSE ${query}`);
    assert.deepEqual(await res.json(), { status: "invalid", field }, `EVALREPORT_REFUSE ${query}`);
  }
  const page = await x.get("/reports?department=6", "s-admin", "text/html");
  assert.equal(page.status, 400, "EVALREPORT_REFUSE html");
  assert.match(await page.text(), /<p role="alert">Choose a department from the list\.<\/p>/, "EVALREPORT_REFUSE html");
  const post = await x.get("/reports", "s-admin", "application/json", "POST");
  assert.equal(post.status, 405, "EVALREPORT_REFUSE method");
  assert.equal(post.headers.get("allow"), "GET", "EVALREPORT_REFUSE method");
  assert.equal(x.reads(), 0, "EVALREPORT_REFUSE nothing read");
  assert.equal((await x.get("/reports/x", "s-admin")).status, 418, "EVALREPORT_REFUSE only the exact path");
});
