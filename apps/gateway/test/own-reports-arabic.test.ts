import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { CertificatesService, type CertificateFacts, type CertificatesStore } from "../../../packages/reports/src/index.js";
import { longDateAr } from "../src/reports/certificates-http.js";
import { handleIdCards, type IdCardsHttpService } from "../src/reports/id-cards-http.js";

// The person's own ID card and certificate pages follow their language choice; staff pages and JSON stay as they were.
const OWN = "11111111-1111-4111-8111-111111111111", DONE = "22222222-2222-4222-8222-222222222222";
const ROWS: Record<string, CertificateFacts> = {
  [OWN]: { assignmentId: OWN, personId: "alia", name: "Alia", company: "Sultan <Center>", store: "Avenues", startDate: "2026-03-01", endDate: null },
  [DONE]: { assignmentId: DONE, personId: "alia", name: "Alia", company: "Alshaya", store: "Marina", startDate: "2025-01-10", endDate: "2025-06-30" },
};
const CARD = { name: "Alia", arabicName: "علياء", cardNumber: 123456, employeeId: null, placement: { company: "Alshaya", store: "Marina" }, expiresOn: "2026-01-31", issuedAt: new Date("2025-02-01T00:00:00Z"), valid: false };

async function rig(t: TestContext, languageOf?: (personId: string) => Promise<"en" | "ar">, failing = false) {
  const calls: string[] = [];
  const store: CertificatesStore = {
    async workHistory(personId) { if (failing) throw new Error("store down"); const rows = Object.values(ROWS).filter(r => r.personId === personId).map(({ personId: _p, name: _n, ...r }) => r); return { name: personId, rows }; },
    async assignment(id) { return ROWS[id]; },
  };
  const isStaff = async (id: string) => id === "staff";
  const certificates = new CertificatesService(store, { isStaff }, () => new Date("2026-11-20T06:00:00Z"));
  const service = { isStaff, own: async (p: string) => p === "alia" ? CARD : undefined,
    certificates: { own: (p: string) => certificates.own(p), staffList: (v: string, p: string) => certificates.staffList(v, p), pdf: (v: string, a: string) => certificates.pdf(v, a) } } as unknown as IdCardsHttpService;
  const reader = languageOf ?? (async (personId: string) => { calls.push(personId); return "ar" as const; });
  const server = createServer(async (req, res) => {
    if (!await handleIdCards(req, res, service, "https://studenthub.example", async s => ({ "s-alia": "alia", "s-new": "new", "s-staff": "staff" } as Record<string, string>)[s], reader)) { res.writeHead(418); res.end(); }
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise<void>(r => server.close(() => r())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const html = async (path: string, session = "s-alia") => { const r = await fetch(base + path, { headers: { cookie: `__Host-studenthub_session=${session}`, accept: "text/html" } }); return { status: r.status, body: await r.text() }; };
  const json = async (path: string, session = "s-alia") => { const r = await fetch(base + path, { headers: { cookie: `__Host-studenthub_session=${session}`, accept: "application/json" } }); return { status: r.status, body: await r.json() as Record<string, unknown> }; };
  return { html, json, calls };
}
const LRI = "\u2066", PDI = "\u2069";
const latinLeft = (body: string, allowed: RegExp) => body.replace(/<[^>]*>/g, " ").replace(allowed, "").match(/[A-Za-z]{3,}/g) ?? [];

test("COMMS_OWN_REPORTS_ARABIC Arabic dates use Arabic month names with the day and year isolated", () => {
  assert.equal(longDateAr("2026-03-01"), `${LRI}1${PDI} مارس ${LRI}2026${PDI}`);
  assert.equal(longDateAr("2025-12-31"), `${LRI}31${PDI} ديسمبر ${LRI}2025${PDI}`);
  assert.throws(() => longDateAr("2025-13-01"), RangeError);
});

test("COMMS_OWN_REPORTS_ARABIC the certificate list and a certificate are Arabic, right to left", async (t) => {
  const { html, calls } = await rig(t);
  const list = await html("/profile/certificates");
  assert.equal(list.status, 200);
  assert.match(list.body, /<html lang="ar" dir="rtl">/);
  assert.match(list.body, /<title>شهادات الخبرة · StudentHub<\/title>/);
  assert.match(list.body, /<h1>شهادات الخبرة<\/h1><p>شهادة تقدير عن كل متجر عملت فيه عن طريق StudentHub.<\/p>/);
  assert.match(list.body, /<th>الشركة<\/th><th>المتجر<\/th><th>من<\/th><th>إلى<\/th><th>الشهادة<\/th>/);
  assert.ok(list.body.includes(`<td>Sultan &lt;Center&gt;</td><td>Avenues</td><td>${LRI}1${PDI} مارس ${LRI}2026${PDI}</td><td>لا يزال يعمل</td>`), "the ongoing row");
  assert.ok(list.body.includes(`<td>${LRI}30${PDI} يونيو ${LRI}2025${PDI}</td>`), "the ended row's end date");
  assert.match(list.body, new RegExp(`<a href="/profile/certificates/${OWN}\\.pdf">الشهادة \\(PDF\\)</a> <a href="/profile/certificates/${OWN}">عرض الشهادة</a>`));
  assert.deepEqual(latinLeft(list.body, /\b(?:StudentHub|Sultan|Center|Avenues|Alshaya|Marina|PDF|studenthub|Skip)\b/g), [], "no English is left");
  const one = await html(`/profile/certificates/${DONE}`);
  assert.equal(one.status, 200);
  assert.match(one.body, /<html lang="ar" dir="rtl">/);
  assert.ok(one.body.includes(`<h1>شهادة خبرة</h1><dl><dt>الشركة</dt><dd>Alshaya</dd><dt>المتجر</dt><dd>Marina</dd><dt>من</dt><dd>${LRI}10${PDI} يناير ${LRI}2025${PDI}</dd>`));
  assert.match(one.body, /<a href="\/profile\/certificates">العودة إلى شهادات الخبرة<\/a>/);
  assert.deepEqual(calls, ["alia", "alia"], "the person's own language is read once per page");
});

test("COMMS_OWN_REPORTS_ARABIC an unknown certificate and an unavailable list are refused in Arabic", async (t) => {
  for (const path of ["/profile/certificates/33333333-3333-4333-8333-333333333333", "/profile/certificates/not-an-id"]) {
    const missing = await (await rig(t)).html(path);
    assert.equal(missing.status, 404);
    assert.match(missing.body, /<html lang="ar" dir="rtl">/);
    assert.match(missing.body, /<h1>غير موجودة<\/h1><p>تعذّر العثور على الصفحة.<\/p>/);
  }
  const down = await (await rig(t, undefined, true)).html(`/profile/certificates/${OWN}`);
  assert.equal(down.status, 503);
  assert.match(down.body, /<h1>غير متاحة<\/h1><p>شهادة الخبرة غير متاحة مؤقتًا.<\/p>/);
});

test("COMMS_OWN_REPORTS_ARABIC the ID card page is Arabic, with the dates isolated", async (t) => {
  const { html } = await rig(t);
  const card = await html("/profile/id-card");
  assert.equal(card.status, 200);
  assert.match(card.body, /<html lang="ar" dir="rtl">/);
  assert.match(card.body, /<title>بطاقتك التعريفية · StudentHub<\/title>/);
  assert.ok(card.body.includes(`<p role="alert">انتهت صلاحية هذه البطاقة في ${LRI}2026-01-31${PDI}. اطلب من فريق StudentHub تجديدها.</p>`), "the Arabic expiry");
  assert.ok(card.body.includes(`<dt>الاسم</dt><dd>Alia</dd><dt>الاسم بالعربية</dt><dd>علياء</dd><dt>رقم البطاقة</dt><dd>123456</dd><dt>الشركة</dt><dd>Alshaya</dd><dt>المتجر</dt><dd>Marina</dd><dt>صالحة حتى</dt><dd>${LRI}2026-01-31${PDI}</dd>`), "the Arabic rows");
  assert.match(card.body, /<a class="button" href="\/profile\/id-card.pdf">تنزيل للطباعة \(PDF\)<\/a>/);
  const none = await html("/profile/id-card", "s-new");
  assert.match(none.body, /<h1>بطاقتك التعريفية<\/h1><p>ليست لديك بطاقة تعريفية من StudentHub بعد./);
});

test("COMMS_OWN_REPORTS_ARABIC English stays for English, a failed read, JSON and signed-out visits; staff pages never read it", async (t) => {
  for (const reader of [async () => "en" as const, async () => { throw new Error("profile down"); }]) {
    const { html } = await rig(t, reader);
    for (const [path, heading] of [["/profile/certificates", "Your experience certificates"], ["/profile/id-card", "Your ID card"]] as const) {
      const page = await html(path);
      assert.match(page.body, /<html lang="en">/);
      assert.ok(page.body.includes(`<h1>${heading}</h1>`), heading);
      assert.doesNotMatch(page.body, /dir="rtl"|[\u2066\u2069]/);
    }
  }
  const { html, json, calls } = await rig(t);
  assert.equal((await json("/profile/certificates")).status, 200);
  assert.equal((await json("/profile/id-card")).status, 200);
  assert.deepEqual(calls, [], "JSON reads no language");
  assert.equal((await html("/profile/certificates", "s-nobody")).status, 401);
  assert.equal((await html("/profile/id-card", "s-nobody")).status, 401);
  assert.deepEqual(calls, [], "a signed-out visit reads no language");
  const staff = await html("/workspace/certificates?person=alia", "s-staff");
  assert.equal(staff.status, 200);
  assert.match(staff.body, /<h1>Experience certificates<\/h1>/);
  assert.deepEqual(calls, [], "staff pages read no language");
});
