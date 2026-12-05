import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import test from "node:test";
import { handleStaffRequestReviewPages, staffReviewLinks } from "../src/work/staff-request-review-pages.js";
import { renderStaffTime } from "../src/work/staff-time-pages.js";
import { WORK_COPY } from "../src/work/copy.js";
import type { WorkHttpServices } from "../src/work/http.js";

const ADMIN = "a".repeat(43), FINANCE = "f".repeat(43), STAFF = "s".repeat(43), ORIGIN = "https://studenthub.test.invalid";
const LEAVE_ID = "11111111-1111-4111-8111-111111111111", EXPENSE_ID = "22222222-2222-4222-8222-222222222222";
const PEOPLE: Record<string, string> = { [ADMIN]: "admin", [FINANCE]: "finance", [STAFF]: "staff" };

interface World { language?: "en" | "ar"; status?: string; reimbursable?: boolean; refuse?: string; more?: boolean }
function services(calls: unknown[][], world: World = {}): WorkHttpServices {
  const leave = { id: LEAVE_ID, staffId: "staff", kind: "vacation", fromDate: "2026-12-20", toDate: "2026-12-24", note: "Trip <home>", status: world.status ?? "pending" };
  const expense = { id: EXPENSE_ID, staffId: "staff", supplier: "Lulu & Sons", category: "meals", purchaseDate: "2026-12-01", amount: "12.500", currencyCode: "KWD", vat: "0.500",
    reimbursable: world.reimbursable ?? true, description: null, status: world.status ?? "pending", revision: 4, filedBy: "admin",
    decidedBy: world.status && world.status !== "pending" ? "admin" : null, decidedAt: world.status && world.status !== "pending" ? "2026-12-02T09:00:00.000Z" : null,
    closedBy: world.status === "reimbursed" ? "finance" : null, closedAt: world.status === "reimbursed" ? "2026-12-03T09:00:00.000Z" : null };
  const step = (name: string, ok: unknown) => async (...a: unknown[]) => { calls.push([name, ...a]); return world.refuse ? { kind: "refused", code: world.refuse } : ok; };
  return {
    personFor: async (id: string) => PEOPLE[id],
    language: async () => world.language,
    personNames: async (ids: readonly string[]) => new Map(ids.map((i) => [i, i === "staff" ? "Huda <H>" : i === "admin" ? "Admin Amal" : "Fahad Finance"])),
    staffRequests: {
      reviewer: async (actor: string) => ({ admin: actor === "admin", finance: actor === "finance" }),
      leaves: async (...a: unknown[]) => { calls.push(["leaves", ...a]); const o = a[1] as { status?: string };
        return o.status === "maybe" ? { kind: "refused", code: "invalid_input" } : { kind: "leaves", leaves: [leave], next: world.more ? { date: "2026-12-20", id: LEAVE_ID } : null }; },
      expenses: async (...a: unknown[]) => { calls.push(["expenses", ...a]); return { kind: "expenses", expenses: [expense], next: world.more ? { date: "2026-12-01", id: EXPENSE_ID } : null }; },
      expense: async (...a: unknown[]) => { calls.push(["expense", ...a]); return { kind: "expense", expense }; },
      decideLeave: step("decideLeave", { kind: "decided", leave }),
      decideExpense: step("decideExpense", { kind: "decided", expense }),
      cancelApprovedExpense: step("cancelApprovedExpense", { kind: "decided", expense }),
      reimburseExpense: step("reimburseExpense", { kind: "decided", expense }),
    },
  } as unknown as WorkHttpServices;
}

type Opt = { method?: string; body?: string; origin?: string; site?: string; as?: string | null; service?: WorkHttpServices | undefined; world?: World };
async function request(path: string, o: Opt = {}, calls: unknown[][] = []) {
  const req = Readable.from(o.body !== undefined ? [o.body] : []) as Readable & { method?: string; url?: string; headers: Record<string, string> };
  req.method = o.method ?? "GET"; req.url = path;
  req.headers = { ...(o.as === null ? {} : { cookie: `__Host-studenthub_session=${o.as ?? ADMIN}` }),
    ...(o.body !== undefined ? { "content-type": "application/x-www-form-urlencoded", "content-length": String(Buffer.byteLength(o.body)) } : {}),
    ...(o.origin ? { origin: o.origin } : {}), ...(o.site ? { "sec-fetch-site": o.site } : {}) };
  const res = new EventEmitter() as EventEmitter & { statusCode: number; headersSent: boolean; headers: Record<string, string>; chunks: string[]; writeHead(s: number, h: Record<string, string>): void; end(v?: unknown): void; destroy(): void };
  res.statusCode = 0; res.headers = {}; res.chunks = []; res.headersSent = false;
  res.writeHead = (s, h) => { res.statusCode = s; res.headers = h; res.headersSent = true; };
  res.end = (v) => { if (v !== undefined) res.chunks.push(String(v)); };
  res.destroy = () => {};
  const svc = Object.hasOwn(o, "service") ? o.service : services(calls, o.world);
  const handled = await handleStaffRequestReviewPages(req as never, res as never, svc, ORIGIN);
  return { handled, status: res.statusCode, headers: res.headers, html: res.chunks.join("") };
}
const post = (path: string, body: string, extra: Opt = {}, calls: unknown[][] = []) => request(path, { method: "POST", origin: ORIGIN, body, ...extra }, calls);

test("STAFF_REQUEST_REVIEW only their own paths; signed out, switched off; reviewers only", async () => {
  for (const p of ["/work/staff-leavex", `/work/staff-leave/${LEAVE_ID}`, `/work/staff-leave/${LEAVE_ID}/withdraw`, `/work/staff-expenses/${EXPENSE_ID}/edit`, "/me/work/leave"]) {
    assert.equal((await request(p)).handled, false, p);
  }
  assert.equal((await request("/work/staff-leave", { as: null })).status, 401);
  assert.equal((await request("/work/staff-expenses", { service: undefined })).status, 503);
  // A staff member's own requests are on /me/work: nothing here is read for them.
  const calls: unknown[][] = [];
  assert.equal((await request("/work/staff-leave", { as: STAFF }, calls)).status, 403);
  assert.equal((await request("/work/staff-expenses", { as: STAFF }, calls)).status, 403);
  assert.equal((await request(`/work/staff-expenses/${EXPENSE_ID}`, { as: STAFF }, calls)).status, 403);
  assert.equal((await post(`/work/staff-expenses/${EXPENSE_ID}/reimburse`, "revision=4", { as: STAFF }, calls)).status, 403);
  // Finance reviews expenses, not leave.
  assert.equal((await request("/work/staff-leave", { as: FINANCE }, calls)).status, 403);
  assert.equal((await post(`/work/staff-leave/${LEAVE_ID}/approve`, "", { as: FINANCE }, calls)).status, 403);
  assert.deepEqual(calls, []);
  assert.equal((await request("/work/staff-expenses", { as: FINANCE })).status, 200);
  assert.equal((await request(`/work/staff-leave/${LEAVE_ID}/approve`)).status, 405);
  assert.equal((await post("/work/staff-expenses", "")).status, 405);
  assert.equal((await request("/work/staff-leave?after=nope")).status, 400);
  assert.equal((await request("/work/staff-leave?status=maybe")).status, 400);
});

test("STAFF_REQUEST_REVIEW an admin lists everyone's leave by status and staff, and decides a pending request", async () => {
  const calls: unknown[][] = [];
  const list = await request("/work/staff-leave?status=pending&staff=staff", { world: { more: true } }, calls);
  assert.equal(list.status, 200);
  assert.match(list.html, /Huda &lt;H&gt;[\s\S]*Vacation[\s\S]*Trip &lt;home&gt;[\s\S]*Waiting for a decision/);
  assert.match(list.html, new RegExp(`action="/work/staff-leave/${LEAVE_ID}/approve"[\\s\\S]*action="/work/staff-leave/${LEAVE_ID}/decline"`));
  assert.match(list.html, new RegExp(`href="/work/staff-leave\\?status=pending&amp;staff=staff&amp;after=2026-12-20%7E${LEAVE_ID}"`));
  assert.deepEqual(calls[0], ["leaves", "admin", { status: "pending", staffId: "staff", after: null }]);
  const approved = await post(`/work/staff-leave/${LEAVE_ID}/approve`, "", {}, calls);
  assert.deepEqual([approved.status, approved.headers.location], [303, "/work/staff-leave?done=approved"]);
  const declined = await post(`/work/staff-leave/${LEAVE_ID}/decline`, "", {}, calls);
  assert.deepEqual([declined.status, declined.headers.location], [303, "/work/staff-leave?done=declined"]);
  assert.deepEqual(calls.filter((c) => c[0] === "decideLeave"), [["decideLeave", "admin", LEAVE_ID, "approved"], ["decideLeave", "admin", LEAVE_ID, "declined"]]);
  const decided = await request("/work/staff-leave", { world: { status: "approved" } });
  assert.doesNotMatch(decided.html, /\/approve"/);
  const late = await post(`/work/staff-leave/${LEAVE_ID}/approve`, "", { world: { refuse: "not_pending" } });
  assert.equal(late.status, 409);
  assert.match(late.html, /already been decided/);
  const cross: unknown[][] = [];
  assert.equal((await post(`/work/staff-leave/${LEAVE_ID}/approve`, "", { origin: "https://evil.test.invalid" }, cross)).status, 403);
  assert.equal((await post(`/work/staff-leave/${LEAVE_ID}/approve`, "", { site: "cross-site" }, cross)).status, 403);
  assert.deepEqual(cross.filter((c) => c[0] === "decideLeave"), []);
  assert.equal((await post(`/work/staff-leave/${LEAVE_ID}/approve`, "decision=withdrawn")).status, 400);
  assert.match((await request("/work/staff-leave", { world: { language: "ar" } })).html, /lang="ar"[\s\S]*إجازات الموظفين/);
});

test("STAFF_REQUEST_REVIEW shows only the steps the reader can take on the claim as read", async () => {
  const pending = await request(`/work/staff-expenses/${EXPENSE_ID}`);
  assert.match(pending.html, /Huda &lt;H&gt;[\s\S]*Filed by<\/dt><dd>Admin Amal/);
  assert.match(pending.html, new RegExp(`action="/work/staff-expenses/${EXPENSE_ID}/approve"><input type="hidden" name="revision" value="4">`));
  assert.match(pending.html, /\/decline"/);
  assert.doesNotMatch(pending.html, /\/reimburse"|\/cancel"/);
  // Finance can't decide a pending claim, so sees no steps.
  const financePending = await request(`/work/staff-expenses/${EXPENSE_ID}`, { as: FINANCE });
  assert.doesNotMatch(financePending.html, /method="post"/);
  assert.match(financePending.html, /nothing more to do/);
  const approved = await request(`/work/staff-expenses/${EXPENSE_ID}`, { world: { status: "approved" } });
  assert.match(approved.html, /Decided<\/dt><dd>Admin Amal, Wednesday, 2 December 2026/);
  assert.match(approved.html, /\/reimburse"[\s\S]*\/cancel"/);
  assert.doesNotMatch(approved.html, /\/approve"|\/decline"/);
  const financeApproved = await request(`/work/staff-expenses/${EXPENSE_ID}`, { as: FINANCE, world: { status: "approved" } });
  assert.match(financeApproved.html, /\/reimburse"/);
  assert.doesNotMatch(financeApproved.html, /\/cancel"/);
  const notOwed = await request(`/work/staff-expenses/${EXPENSE_ID}`, { world: { status: "approved", reimbursable: false } });
  assert.doesNotMatch(notOwed.html, /\/reimburse"/);
  assert.match(notOwed.html, /\/cancel"/);
  const reimbursed = await request(`/work/staff-expenses/${EXPENSE_ID}`, { world: { status: "reimbursed" } });
  assert.match(reimbursed.html, /Closed<\/dt><dd>Fahad Finance, Thursday, 3 December 2026/);
  assert.doesNotMatch(reimbursed.html, /method="post"/);
});

test("STAFF_REQUEST_REVIEW each expense step names its state and the revision read", async () => {
  const calls: unknown[][] = [];
  const list = await request("/work/staff-expenses?status=approved", { as: FINANCE }, calls);
  assert.match(list.html, new RegExp(`Huda &lt;H&gt;[\\s\\S]*<a href="/work/staff-expenses/${EXPENSE_ID}">Lulu &amp; Sons</a>[\\s\\S]*KWD 12.500`));
  assert.deepEqual(calls[0], ["expenses", "finance", { status: "approved", after: null }]);
  for (const [stepName, done] of [["approve", "approved"], ["decline", "declined"], ["cancel", "cancelled"], ["reimburse", "reimbursed"]] as const) {
    const r = await post(`/work/staff-expenses/${EXPENSE_ID}/${stepName}`, "revision=4", {}, calls);
    assert.deepEqual([r.status, r.headers.location], [303, `/work/staff-expenses/${EXPENSE_ID}?done=${done}`], stepName);
  }
  assert.deepEqual(calls.filter((c) => c[0] !== "expenses"), [
    ["decideExpense", "admin", EXPENSE_ID, 4, "approved"],
    ["decideExpense", "admin", EXPENSE_ID, 4, "cancelled"],
    ["cancelApprovedExpense", "admin", EXPENSE_ID, 4],
    ["reimburseExpense", "admin", EXPENSE_ID, 4],
  ]);
  const odd: unknown[][] = [];
  await post(`/work/staff-expenses/${EXPENSE_ID}/approve`, "revision=04", {}, odd);
  await post(`/work/staff-expenses/${EXPENSE_ID}/approve`, "", {}, odd);
  assert.deepEqual(odd.filter((c) => c[0] === "decideExpense").map((c) => c[3]), [undefined, undefined]);
  const stale = await post(`/work/staff-expenses/${EXPENSE_ID}/approve`, "revision=3", { world: { refuse: "stale" } });
  assert.equal(stale.status, 409);
  assert.match(stale.html, /changed since you opened it[\s\S]*name="revision" value="4"/);
  assert.equal((await post(`/work/staff-expenses/${EXPENSE_ID}/approve`, "revision=4&status=approved")).status, 400);
  assert.equal((await post(`/work/staff-expenses/${EXPENSE_ID}/reimburse`, "revision=4", { as: FINANCE, origin: "https://evil.test.invalid" })).status, 403);
  assert.match((await request(`/work/staff-expenses/${EXPENSE_ID}?done=reimbursed`)).html, /It was marked as paid back\./);
  for (const key of ["constructor", "hasOwnProperty"]) assert.equal((await request(`/work/staff-expenses/${EXPENSE_ID}?done=${key}`)).status, 200, key);
});

test("STAFF_REQUEST_REVIEW the staff time screen links here only when switched on", async () => {
  const staffTime = { days: async () => ({ kind: "days", days: [], next: null }), inactive: async () => ({ kind: "inactive", workDate: "2026-12-04", staffIds: [] }) };
  const now = new Date("2026-12-04T09:00:00Z");
  const on = await renderStaffTime({ staffTime, staffRequests: {} } as unknown as WorkHttpServices, "admin", new URLSearchParams(), now, WORK_COPY.en);
  const off = await renderStaffTime({ staffTime } as unknown as WorkHttpServices, "admin", new URLSearchParams(), now, WORK_COPY.en);
  assert.ok(on.html.includes(staffReviewLinks(WORK_COPY.en)));
  assert.ok(!off.html.includes("/work/staff-leave"));
});
