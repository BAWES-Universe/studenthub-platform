import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createRecruitInterviews, handleRecruitInterviews, type OwnInterviewsArabic, type RecruitInterviewsStore } from "../src/recruit/interviews-http.js";

// A person's own interviews (/recruit/my-interviews and /recruit/interviews/<id>) in Arabic for a person who chose
// Arabic. Staff and company interview pages, JSON and refusals stay as they are and never read the language.
const ORIGIN = "https://studenthub.example.invalid", SESSION = "d".repeat(43);
const INT = "923e4567-e89b-42d3-a456-426614174000", REQUEST = "223e4567-e89b-42d3-a456-426614174000";
const row = { id: INT, org_name: "Co <script>", store_name: "Store <west>", position_title: "Lead <Cook>", scheduled_at: "2026-11-18T07:30:00.000Z", duration_minutes: 45, mode: "in_person" as const, location: "Gate <3>", status: "completed" as const, outcome: "passed" as const };
const F = (v: string) => `\u2068${v}\u2069`, L = (v: string) => `\u2066${v}\u2069`;

function setup(mine: () => Promise<readonly (typeof row)[]> = async () => [row]) {
  const store = {
    mine: async () => mine(),
    forRequest: async (_p: string, id: string) => id === REQUEST ? { request: { id, position_title: "Role", store_name: "Store", org_name: "Co" }, interviews: [], cards: [], canWrite: false, seesInternal: false } : null,
    schedule: async () => ({ kind: "scheduled", interviewId: INT }), cancel: async () => ({ kind: "cancelled" }), evaluate: async () => ({ kind: "evaluated", version: 1 }),
  } as unknown as RecruitInterviewsStore;
  const sessions = { get: async (cookie: string) => cookie === SESSION ? { id: cookie, personId: "person-1" } : undefined };
  return createRecruitInterviews({ sessions, store });
}

async function call(path: string, language: (() => Promise<"en" | "ar">) | undefined, options: { html?: boolean; cookie?: boolean; mine?: () => Promise<readonly (typeof row)[]> } = {}) {
  const req = Readable.from([]) as IncomingMessage;
  req.url = path; req.method = "GET";
  req.headers = { accept: options.html === false ? "application/json" : "text/html", origin: ORIGIN, ...(options.cookie === false ? {} : { cookie: `__Host-studenthub_session=${SESSION}` }) };
  const asked: (string | undefined)[] = [];
  let page: { status: number; title: string; body: string; arabic: boolean } | undefined, payload = "", status = 0;
  const fake = { headersSent: false, writeHead(code: number) { status = code; fake.headersSent = true; return fake; }, end(chunk?: string) { payload = chunk ?? ""; return fake; }, destroy() { return fake; } };
  const arabic: OwnInterviewsArabic | undefined = language ? { languageOf: async (s) => { asked.push(s); return language(); }, write: (s, title, body) => { page = { status: s, title, body, arabic: true }; } } : undefined;
  await handleRecruitInterviews(req, fake as unknown as ServerResponse, setup(options.mine), ORIGIN, (s, title, body) => { page = { status: s, title, body, arabic: false }; }, options.html !== false, arabic);
  return { page, payload, status: page?.status ?? status, asked };
}

test("COMMS_INTERVIEWS_ARABIC the person's own interviews list and detail are Arabic, with isolates", async () => {
  const list = await call("/recruit/my-interviews", async () => "ar");
  assert.deepEqual([list.page?.status, list.page?.title, list.page?.arabic], [200, "المقابلات", true]);
  const body = list.page!.body;
  for (const part of ["<h1>المقابلات</h1>", F("Lead &lt;Cook&gt;"), `${F("Co &lt;script&gt;")} · ${F("Store &lt;west&gt;")}`, '<span class="badge">مكتملة</span>',
    `${L("2026-11-18 10:30")} (بتوقيت الكويت) · المدة بالدقائق: ${L("45")} · حضوريًا · ${F("Gate &lt;3&gt;")}`, "<p>اجتزت المقابلة</p>", `href="/recruit/interviews/${INT}"`]) {
    assert.ok(body.includes(part), `the list shows ${part}`);
  }
  assert.doesNotMatch(body, /Interviews|Kuwait\)|min\b|In person|Completed|Passed|Co <script>/, "no English copy and nothing unescaped");
  assert.deepEqual(list.asked, [SESSION], "the language is read for the signed-in session");
  const detail = await call(`/recruit/interviews/${INT}`, async () => "ar");
  assert.deepEqual([detail.page?.status, detail.page?.title, detail.page?.arabic], [200, "المقابلة", true]);
  assert.ok(detail.page!.body.includes(`<h1>${F("Lead &lt;Cook&gt;")}</h1>`));
  assert.ok(detail.page!.body.includes('<a class="button" href="/recruit/my-interviews">العودة إلى مقابلاتي</a>'));
  const empty = await call("/recruit/my-interviews", async () => "ar", { mine: async () => [] });
  assert.ok(empty.page!.body.includes("<p>ليست لديك مقابلات بعد.</p>"));
  const companyWide = await call("/recruit/my-interviews", async () => "ar", { mine: async () => [{ ...row, store_name: null as unknown as string, location: null as unknown as string, outcome: null as unknown as "passed", status: "scheduled" as unknown as "completed" }] });
  assert.ok(companyWide.page!.body.includes(`${F("Co &lt;script&gt;")} · على مستوى الشركة · <span class="badge">مجدولة</span>`), "a company-wide interview");
  assert.ok(companyWide.page!.body.includes(`المدة بالدقائق: ${L("45")} · حضوريًا</p>`), "no place line part when there is none");
});

test("COMMS_INTERVIEWS_ARABIC English for English, a failed read or no reader; JSON, refusals and staff pages never read the language", async () => {
  const english = await call("/recruit/my-interviews", async () => "en");
  assert.deepEqual([english.page?.title, english.page?.arabic], ["Interviews", false]);
  assert.ok(english.page!.body.includes("2026-11-18 10:30 (Kuwait)"));
  const broken = await call(`/recruit/interviews/${INT}`, async () => { throw new Error("profile store down"); });
  assert.deepEqual([broken.page?.status, broken.page?.title, broken.page?.arabic], [200, "Interview", false]);
  assert.equal((await call("/recruit/my-interviews", undefined)).page?.title, "Interviews");
  for (const [path, options] of [["/recruit/my-interviews", { html: false }], [`/recruit/interviews/${INT}`, { html: false }], ["/recruit/my-interviews", { cookie: false }],
    ["/recruit/interviews/823e4567-e89b-42d3-a456-426614174000", {}], [`/recruit/requests/${REQUEST}/interviews`, {}]] as const) {
    const r = await call(path, async () => "ar", options);
    assert.deepEqual(r.asked, [], `${path} ${JSON.stringify(options)} reads no language`);
    assert.notEqual(r.page?.arabic, true, `${path} is not an Arabic page`);
  }
});
