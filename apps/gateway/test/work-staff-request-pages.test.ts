import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import test from "node:test";
import { handleStaffRequestPages, staffRequestLinks } from "../src/work/staff-request-pages.js";
import { renderMine } from "../src/work/staff-time-pages.js";
import { WORK_COPY } from "../src/work/copy.js";
import type { WorkHttpServices } from "../src/work/http.js";

const SESSION = "t".repeat(43), ORIGIN = "https://studenthub.test.invalid";
const LEAVE_ID = "11111111-1111-4111-8111-111111111111", EXPENSE_ID = "22222222-2222-4222-8222-222222222222", OTHERS = "33333333-3333-4333-8333-333333333333";

interface World { language?: "en" | "ar"; forbidden?: boolean; refuse?: string; status?: string; more?: boolean; current?: Record<string, unknown> }
function services(calls: unknown[][], world: World = {}): WorkHttpServices {
  const refused = (code = "forbidden") => ({ kind: "refused", code });
  const leave = { id: LEAVE_ID, staffId: "actor", kind: "sick", fromDate: "2026-12-06", toDate: "2026-12-07", note: "Flu <fever>", status: world.status ?? "pending" };
  const expense = (over: Record<string, unknown> = {}) => ({ id: EXPENSE_ID, staffId: "actor", supplier: "Taxi & Co", category: "travel", purchaseDate: "2026-12-01", amount: "12.500", currencyCode: "KWD",
    vat: null, reimbursable: true, description: "Airport", status: world.status ?? "pending", revision: 3, ...world.current, ...over });
  const answer = (ok: unknown) => async (...a: unknown[]) => { calls.push(a); return world.forbidden ? refused() : world.refuse ? refused(world.refuse) : ok; };
  return {
    personFor: async (id: string) => id === SESSION ? "actor" : undefined,
    language: async () => world.language,
    staffRequests: {
      leaves: async (...a: unknown[]) => { calls.push(["leaves", ...a]); return world.forbidden ? refused() : { kind: "leaves", leaves: [leave], next: world.more ? { date: "2026-12-06", id: LEAVE_ID } : null }; },
      expenses: async (...a: unknown[]) => { calls.push(["expenses", ...a]); return world.forbidden ? refused() : { kind: "expenses", expenses: [expense()], next: world.more ? { date: "2026-12-01", id: EXPENSE_ID } : null }; },
      expense: async (...a: unknown[]) => { calls.push(["expense", ...a]); return world.forbidden ? refused() : a[1] === OTHERS ? { kind: "expense", expense: expense({ id: OTHERS, staffId: "other" }) } : { kind: "expense", expense: expense() }; },
      fileLeave: async (...a: unknown[]) => answer({ kind: "filed", leave })("fileLeave", ...a),
      withdrawLeave: async (...a: unknown[]) => answer({ kind: "decided", leave })("withdrawLeave", ...a),
      fileExpense: async (...a: unknown[]) => answer({ kind: "filed", expense: expense() })("fileExpense", ...a),
      editExpense: async (...a: unknown[]) => answer({ kind: "edited", expense: expense() })("editExpense", ...a),
      withdrawExpense: async (...a: unknown[]) => answer({ kind: "decided", expense: expense() })("withdrawExpense", ...a),
    },
  } as unknown as WorkHttpServices;
}

type Opt = { acceptLanguage?: string; method?: string; body?: string; origin?: string; site?: string; cookie?: string | null; service?: WorkHttpServices | undefined; world?: World };
async function request(path: string, o: Opt = {}, calls: unknown[][] = []) {
  const req = Readable.from(o.body !== undefined ? [o.body] : []) as Readable & { method?: string; url?: string; headers: Record<string, string> };
  req.method = o.method ?? "GET"; req.url = path;
  req.headers = { ...(o.cookie === null ? {} : { cookie: `__Host-studenthub_session=${o.cookie ?? SESSION}` }),
    ...(o.body !== undefined ? { "content-type": "application/x-www-form-urlencoded", "content-length": String(Buffer.byteLength(o.body)) } : {}),
    ...(o.origin ? { origin: o.origin } : {}), ...(o.site ? { "sec-fetch-site": o.site } : {}), ...(o.acceptLanguage ? { "accept-language": o.acceptLanguage } : {}) };
  const res = new EventEmitter() as EventEmitter & { statusCode: number; headersSent: boolean; headers: Record<string, string>; chunks: string[]; writeHead(s: number, h: Record<string, string>): void; end(v?: unknown): void; destroy(): void };
  res.statusCode = 0; res.headers = {}; res.chunks = []; res.headersSent = false;
  res.writeHead = (s, h) => { res.statusCode = s; res.headers = h; res.headersSent = true; };
  res.end = (v) => { if (v !== undefined) res.chunks.push(String(v)); };
  res.destroy = () => {};
  const svc = Object.hasOwn(o, "service") ? o.service : services(calls, o.world);
  const handled = await handleStaffRequestPages(req as never, res as never, svc, ORIGIN);
  return { handled, status: res.statusCode, headers: res.headers, html: res.chunks.join("") };
}
const post = (path: string, body: string, extra: Opt = {}, calls: unknown[][] = []) => request(path, { method: "POST", origin: ORIGIN, body, ...extra }, calls);

test("STAFF_REQUEST_PAGES only their own paths; signed out, switched off and not staff", async () => {
  for (const p of ["/me/work", "/me/work/leavex", "/me/work/leave/" + LEAVE_ID, "/me/work/leave/x/withdraw", "/me/work/expenses/" + EXPENSE_ID + "/approve", "/work/leave"]) {
    assert.equal((await request(p)).handled, false, p);
  }
  assert.equal((await request("/me/work/leave", { cookie: null })).status, 401);
  assert.equal((await request("/me/work/expenses", { service: undefined })).status, 503);
  assert.equal((await request("/me/work/leave", { world: { forbidden: true } })).status, 403);
  assert.equal((await request("/me/work/expenses", { world: { forbidden: true } })).status, 403);
  assert.equal((await request(`/me/work/expenses/${EXPENSE_ID}`, { world: { forbidden: true } })).status, 403);
  assert.equal((await request(`/me/work/leave/${LEAVE_ID}/withdraw`)).status, 405);
  assert.equal((await request("/me/work/leave", { method: "PUT", origin: ORIGIN, body: "" })).status, 405);
  assert.equal((await request("/me/work/leave?after=nope")).status, 400);
});

test("STAFF_REQUEST_PAGES lists only the person's own leave and expenses, and pages on", async () => {
  const calls: unknown[][] = [];
  const leave = await request("/me/work/leave", { world: { more: true } }, calls);
  assert.equal(leave.status, 200);
  assert.match(leave.html, /Sick leave[\s\S]*Sunday, 6 December 2026 to Monday, 7 December 2026[\s\S]*Flu &lt;fever&gt;[\s\S]*Waiting for a decision/);
  assert.match(leave.html, new RegExp(`action="/me/work/leave/${LEAVE_ID}/withdraw"`));
  assert.match(leave.html, new RegExp(`href="/me/work/leave\\?after=2026-12-06~${LEAVE_ID}"`));
  const after = await request(`/me/work/leave?after=2026-12-06~${LEAVE_ID}`, {}, calls);
  assert.equal(after.status, 200);
  const expenses = await request("/me/work/expenses", {}, calls);
  assert.match(expenses.html, new RegExp(`<a href="/me/work/expenses/${EXPENSE_ID}">Taxi &amp; Co</a>[\\s\\S]*Travel[\\s\\S]*KWD 12.500`));
  assert.deepEqual(calls.filter((c) => c[0] === "leaves" || c[0] === "expenses"), [
    ["leaves", "actor", { mine: true, after: null }],
    ["leaves", "actor", { mine: true, after: { date: "2026-12-06", id: LEAVE_ID } }],
    ["expenses", "actor", { mine: true, after: null }],
  ]);
  const decided = await request("/me/work/leave", { world: { status: "approved" } });
  assert.doesNotMatch(decided.html, /withdraw"/);
  assert.match(decided.html, /Approved/);
  const arabic = await request("/me/work/expenses", { world: { language: "ar" } });
  assert.match(arabic.html, /lang="ar"[\s\S]*مصروفاتي[\s\S]*12.500 KWD/);
});

test("STAFF_REQUEST_PAGES asks for leave and withdraws it, with a same-origin form only", async () => {
  const calls: unknown[][] = [];
  const asked = await post("/me/work/leave", "kind=sick&fromDate=2026-12-06&toDate=2026-12-07&note=", {}, calls);
  assert.deepEqual([asked.status, asked.headers.location], [303, "/me/work/leave?done=leave"]);
  const withdrawn = await post(`/me/work/leave/${LEAVE_ID}/withdraw`, "", {}, calls);
  assert.deepEqual([withdrawn.status, withdrawn.headers.location], [303, "/me/work/leave?done=withdrawn"]);
  assert.deepEqual(calls.filter((c) => c[0] === "fileLeave" || c[0] === "withdrawLeave"), [
    ["fileLeave", "actor", { kind: "sick", fromDate: "2026-12-06", toDate: "2026-12-07", note: null }],
    ["withdrawLeave", "actor", LEAVE_ID],
  ]);
  assert.match((await request("/me/work/leave?done=withdrawn")).html, /Your leave request was withdrawn\./);
  for (const key of ["constructor", "toString", "__proto__"]) assert.equal((await request(`/me/work/leave?done=${key}`)).status, 200, key);
  const crossOrigin: unknown[][] = [];
  assert.equal((await post("/me/work/leave", "kind=sick", { origin: "https://evil.test.invalid" }, crossOrigin)).status, 403);
  assert.equal((await post(`/me/work/leave/${LEAVE_ID}/withdraw`, "", { site: "cross-site" }, crossOrigin)).status, 403);
  assert.deepEqual(crossOrigin, []);
  assert.equal((await post("/me/work/leave", "kind=sick&staffId=other")).status, 400);
  const bad = await post("/me/work/leave", "kind=sick&fromDate=2026-12-07&toDate=2026-12-06&note=x", { world: { refuse: "invalid_input" } });
  assert.equal(bad.status, 400);
  assert.match(bad.html, /Check the form[\s\S]*value="2026-12-07"/);
  const late = await post(`/me/work/leave/${LEAVE_ID}/withdraw`, "", { world: { refuse: "not_pending" } });
  assert.equal(late.status, 409);
  assert.match(late.html, /already been decided/);
  assert.equal((await post("/me/work/leave", "kind=sick", { world: { forbidden: true } })).status, 403);
});

test("STAFF_REQUEST_PAGES claims, edits and cancels an expense at the revision the person saw", async () => {
  const calls: unknown[][] = [];
  const claimed = await post("/me/work/expenses", "supplier=Taxi&category=travel&purchaseDate=2026-12-01&amount=12.500&currencyCode=KWD&vat=&reimbursable=yes&description=", {}, calls);
  assert.deepEqual([claimed.status, claimed.headers.location], [303, "/me/work/expenses?done=expense"]);
  const opened = await request(`/me/work/expenses/${EXPENSE_ID}`, {}, calls);
  assert.equal(opened.status, 200);
  assert.match(opened.html, /name="revision" value="3"[\s\S]*name="supplier" value="Taxi &amp; Co"[\s\S]*name="reimbursable" value="yes" checked/);
  assert.match(opened.html, new RegExp(`action="/me/work/expenses/${EXPENSE_ID}/withdraw" class="p-card"><input type="hidden" name="revision" value="3">`));
  const edited = await post(`/me/work/expenses/${EXPENSE_ID}`, "revision=3&supplier=Cab&category=meals&purchaseDate=2026-12-02&amount=9&currencyCode=USD&vat=1&description=Lunch", {}, calls);
  assert.deepEqual([edited.status, edited.headers.location], [303, `/me/work/expenses/${EXPENSE_ID}?done=saved`]);
  const cancelled = await post(`/me/work/expenses/${EXPENSE_ID}/withdraw`, "revision=3", {}, calls);
  assert.deepEqual([cancelled.status, cancelled.headers.location], [303, `/me/work/expenses/${EXPENSE_ID}?done=cancelled`]);
  assert.deepEqual(calls.filter((c) => typeof c[0] === "string" && /Expense$/.test(c[0])), [
    ["fileExpense", "actor", { supplier: "Taxi", category: "travel", purchaseDate: "2026-12-01", amount: "12.500", currencyCode: "KWD", vat: null, reimbursable: true, description: null }],
    ["editExpense", "actor", EXPENSE_ID, 3, { supplier: "Cab", category: "meals", purchaseDate: "2026-12-02", amount: "9", currencyCode: "USD", vat: "1", reimbursable: false, description: "Lunch" }],
    ["withdrawExpense", "actor", EXPENSE_ID, 3],
  ]);
  // A revision that isn't a plain count reaches the service as nothing, which it refuses.
  const odd: unknown[][] = [];
  await post(`/me/work/expenses/${EXPENSE_ID}/withdraw`, "revision=0", {}, odd);
  await post(`/me/work/expenses/${EXPENSE_ID}/withdraw`, "revision=3.0", {}, odd);
  assert.deepEqual(odd.map((c) => c[3]), [undefined, undefined]);
  // Someone changed the amount and description while the form was open: nothing typed is lost or reapplied.
  const typed = "revision=3&supplier=Typed&category=meals&purchaseDate=2026-12-02&amount=9.250&currencyCode=KWD&description=My+lunch";
  const stale = await post(`/me/work/expenses/${EXPENSE_ID}`, typed, { world: { refuse: "stale", current: { revision: 4, amount: "15.000", description: "Airport and back" } } });
  assert.equal(stale.status, 409);
  assert.match(stale.html, /changed since you opened it[\s\S]*KWD 15.000[\s\S]*Airport and back[\s\S]*Your changes, not saved[\s\S]*Typed[\s\S]*Meals[\s\S]*9.250[\s\S]*My lunch/);
  // The form is the expense as it is now, at its current revision: saving the typed changes again takes a fresh save.
  assert.match(stale.html, /name="revision" value="4">[\s\S]*name="supplier" value="Taxi &amp; Co"[\s\S]*name="amount" inputmode="decimal" value="15.000"/);
  assert.doesNotMatch(stale.html, /value="Typed"|value="9.250"|name="revision" value="3"/);
  // Approved while the form was open: the changes stay visible, and nothing offers to save them.
  const decided = await post(`/me/work/expenses/${EXPENSE_ID}`, typed, { world: { refuse: "not_pending", status: "approved", current: { revision: 3 } } });
  assert.equal(decided.status, 409);
  assert.match(decided.html, /already been decided[\s\S]*Approved[\s\S]*Your changes, not saved[\s\S]*9.250[\s\S]*Only an expense waiting for a decision/);
  assert.doesNotMatch(decided.html, /name="revision"|method="post"/);
  // Invalid and decided meanwhile (the content check comes first): the typed values still stay in view, with no save.
  const both = await post(`/me/work/expenses/${EXPENSE_ID}`, typed.replace("amount=9.250", "amount=-1"), { world: { refuse: "invalid_input", status: "approved" } });
  assert.equal(both.status, 400);
  assert.match(both.html, /Approved[\s\S]*Your changes, not saved[\s\S]*Typed[\s\S]*-1[\s\S]*My lunch[\s\S]*Only an expense waiting for a decision/);
  assert.doesNotMatch(both.html, /name="revision"|method="post"/);
  const invalid = await post(`/me/work/expenses/${EXPENSE_ID}`, "revision=3&supplier=Typed&category=meals&purchaseDate=2026-12-02&amount=-1&currencyCode=KWD", { world: { refuse: "invalid_input", current: { revision: 5 } } });
  assert.equal(invalid.status, 400);
  // An invalid edit refills the form at the revision that was sent, not the latest one.
  assert.match(invalid.html, /name="revision" value="3">[\s\S]*name="supplier" value="Typed"/);
  assert.doesNotMatch(invalid.html, /Your changes, not saved/);
  assert.equal((await post("/me/work/expenses", "supplier=x&revision=3")).status, 400);
  // Someone else's claim is never edited from My expenses, even by an admin the service would allow.
  const theirs: unknown[][] = [];
  assert.equal((await post(`/me/work/expenses/${OTHERS}`, "revision=3&supplier=Cab&category=meals&purchaseDate=2026-12-02&amount=9&currencyCode=KWD", {}, theirs)).status, 404);
  assert.deepEqual(theirs.filter((c) => c[0] === "editExpense"), []);
  // The longest description in any script fits the form limit.
  const cjk = await post("/me/work/expenses", `supplier=Taxi&category=travel&purchaseDate=2026-12-01&amount=1&currencyCode=KWD&reimbursable=yes&description=${encodeURIComponent("界".repeat(4000))}`);
  assert.equal(cjk.status, 303);
  assert.equal((await post(`/me/work/expenses/${EXPENSE_ID}`, "revision=3", { origin: "https://evil.test.invalid" })).status, 403);
});

test("STAFF_REQUEST_PAGES opens only the person's own expense, and a decided one can't be changed", async () => {
  const others = await request(`/me/work/expenses/${OTHERS}`);
  assert.equal(others.status, 404);
  assert.doesNotMatch(others.html, /Taxi/);
  const approved = await request(`/me/work/expenses/${EXPENSE_ID}`, { world: { status: "approved" } });
  assert.equal(approved.status, 200);
  assert.match(approved.html, /Approved[\s\S]*Only an expense waiting for a decision can be changed or cancelled\./);
  assert.doesNotMatch(approved.html, /name="revision"/);
});

test("STAFF_REQUEST_PAGES /me/work links here only when switched on", async () => {
  const today = { kind: "today", workDate: "2026-12-04", sessions: [] };
  const base = { staffTime: { today: async () => today, days: async () => ({ kind: "days", days: [], next: null }) } };
  const on = await renderMine({ ...base, staffRequests: {} } as unknown as WorkHttpServices, "actor", null, WORK_COPY.en);
  const off = await renderMine(base as unknown as WorkHttpServices, "actor", null, WORK_COPY.en);
  assert.ok(on?.includes(staffRequestLinks(WORK_COPY.en)));
  assert.ok(off !== undefined && !off.includes("/me/work/leave"));
});
