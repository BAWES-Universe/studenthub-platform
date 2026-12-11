import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { PostgresWorkStaffRequestStore, PostgresWorkStandupStore } from "@studenthub/db/work";
import { StaffRequestService, StandupService } from "../../work/src/index.js";
import { WORK_COPY } from "../../../apps/gateway/src/work/copy.js";
import { teamCopy } from "../../../apps/gateway/src/work/team-copy.js";
import { requestCopy } from "../../../apps/gateway/src/work/staff-request-pages.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row A-14, My work for StudentHub's own staff: the day on /me/work (start, end and
// the stand-up asked while the day is in progress, POST /me/work/{start,end,standup}), leave (/me/work/leave, a request and its
// withdrawal) and expenses (/me/work/expenses, a claim, its page, an edit at its revision, a stale edit and the cancel).
// It is not release verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv with the work lane switched on, cookie sessions in
// login_sessions) runs over a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty before any write, migrated, used by every fixture write, the login store and the gateway, and
// dropped afterwards even if setup or a close fails. The stand-up questions and another staff member's leave and expense
// are made by the work lane's own services; every action under test is the page's own same-origin form post, read back
// from the database, and every refused post is shown to leave the eight watched tables unchanged.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const EN = WORK_COPY.en, T = teamCopy(EN), ST = T.staffTime, SU = T.standup, R = requestCopy(EN);
const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
// The tables a refused post must leave alone: staff days, stand-up questions and answers, leave, expenses, people, grants
// and sessions.
const WATCHED = ["work_staff_sessions", "work_standup_questions", "work_standup_answers", "work_staff_leave", "work_staff_expenses", "principals", "grants", "login_sessions"] as const;
/** Never on anyone's My work pages but Omar's: Omar's leave note and his expense. */
const NEVER = ["omar-note", "Omar Supplies", "omar-desc"];

type Persona = "sara" | "hana" | "adel" | "fay" | "ownerP" | "stfP" | "amal" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, logins: PostgresLoginStore | undefined;
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
const question = {} as Record<"first" | "second", string>;
const omar = {} as Record<"leave" | "expense", string>;
let earlier = "";

/** Row count and an order-independent hash of every watched table. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of WATCHED) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
const kuwaitToday = async () => (await pool.query<{ d: string }>("SELECT (now() AT TIME ZONE 'Asia/Kuwait')::date::text AS d")).rows[0]!.d;
/**
 * The gateway stamps a staff day with its own Kuwait date and reads "today" on its own clock, which a test can't set. The day
 * flow takes seconds, so it starts at least two minutes clear of Kuwait midnight (waiting past it when closer) and checks the
 * date did not move by the end. This avoids midnight; it does not test a day that crosses it.
 */
async function clearOfMidnight(): Promise<string> {
  const { rows: [row] } = await pool.query<{ s: number }>(
    "SELECT extract(epoch FROM date_trunc('day', now() AT TIME ZONE 'Asia/Kuwait') + interval '1 day' - now() AT TIME ZONE 'Asia/Kuwait')::float8 AS s");
  if (row!.s < 120) await sleep(Math.ceil(row!.s + 2) * 1000);
  return kuwaitToday();
}
const saraDays = async () => (await pool.query<{ work_date: string; started_at: Date; ended_at: Date | null; minutes: number | null; source: string }>(
  "SELECT work_date::text AS work_date, started_at, ended_at, minutes, source FROM work_staff_sessions WHERE staff_principal_id = 'sara' AND source = 'timer' ORDER BY started_at, id")).rows;

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail; the helper proves the pool
  // reaches that new, empty database before it migrates, and every connection below uses only its exact URL.
  db = await isolatedImportDatabase(BASE_URL, "a14", (drop) => { dropDb = drop; }, "work_acceptance_");
  pool = db.pool;
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM grants) AS g, (SELECT count(*)::int FROM work_staff_sessions) AS n")).rows,
    [{ g: 0, n: 0 }], "the suite's own database starts with no grant and no staff day");
  const today = await kuwaitToday();
  earlier = new Date(Date.parse(`${today}T00:00:00Z`) - 5 * 86_400_000).toISOString().slice(0, 10);
  // root is StudentHub; Sultan Co (P) is a company.
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','Sultan Co','root')");
  for (const [id, name] of [["sara", "Staff Sara"], ["hana", "Staff Hana"], ["omar", "Staff Omar"], ["adel", "Admin Adel"], ["fay", "Finance Fay"], ["ownerP", "Owner Pari"], ["stfP", "Company Staff Pat"], ["amal", "Amal Q"]] as const) {
    await pool.query("INSERT INTO principals(id,display_name) VALUES($1,$2)", [id, name]);
  }
  // StudentHub's staff (Sara, Hana, Omar), an operator admin, operator finance, Sultan Co's owner and a staff member of Sultan
  // Co only. Amal has no grant.
  await pool.query(`INSERT INTO grants(principal_id,org_id,role,scope) VALUES ('sara','root','staff','subtree'),('hana','root','staff','subtree'),('omar','root','staff','subtree'),
    ('adel','root','admin','subtree'),('fay','root','finance','subtree'),('ownerP','P','org-owner','self'),('stfP','P','staff','subtree')`);
  for (const persona of ["sara", "hana", "adel", "fay", "ownerP", "stfP", "amal"] as const) { sessions[persona] = token(); await logins.sessions.put({ id: sessions[persona], personId: persona }); }
  sessions.unknown = token();
  // Fixture only: a day each that Sara and Omar worked five days ago, as imported from legacy (09:00 to 17:30 and 08:00 to 12:00).
  await pool.query(`INSERT INTO work_staff_sessions(id,staff_principal_id,work_date,started_at,ended_at,source,legacy_ref,legacy_digest) VALUES
    ($1,'sara',$3::date,($3 || 'T09:00:00+03:00')::timestamptz,($3 || 'T17:30:00+03:00')::timestamptz,'import','a14-sara',repeat('a',64)),
    ($2,'omar',$3::date,($3 || 'T08:00:00+03:00')::timestamptz,($3 || 'T12:00:00+03:00')::timestamptz,'import','a14-omar',repeat('b',64))`, [randomUUID(), randomUUID(), earlier]);
  // Through the work lane's own services: the admin's two stand-up questions, and Omar's own leave request and expense.
  const grants = new PostgresAuthzStore(pool), newId = () => randomUUID();
  const standup = new StandupService({ store: new PostgresWorkStandupStore(pool), grants, newId });
  for (const [key, text] of [["first", "What did you finish yesterday?"], ["second", "What's blocking you?"]] as const) {
    const out = await standup.addQuestion("adel", text);
    assert.equal(out.kind, "question", `question ${key}`);
    question[key] = out.kind === "question" ? out.question.id : "";
  }
  const requests = new StaffRequestService({ store: new PostgresWorkStaffRequestStore(pool), grants, newId });
  const leave = await requests.fileLeave("omar", { kind: "sick", fromDate: "2027-02-01", toDate: "2027-02-02", note: "omar-note" });
  assert.equal(leave.kind, "filed", "Omar's leave");
  omar.leave = leave.kind === "filed" ? leave.leave.id : "";
  const expense = await requests.fileExpense("omar", { supplier: "Omar Supplies", category: "travel", purchaseDate: "2026-11-20", amount: "40", currencyCode: "KWD", vat: null, reimbursable: true, description: "omar-desc" });
  assert.equal(expense.kind, "filed", "Omar's expense");
  omar.expense = expense.kind === "filed" ? expense.expense.id : "";
});
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

async function gateway(t: TestContext, enabled = true) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`, SAFE_WRITE_SIGNING_KEY: randomBytes(32).toString("base64"),
    ...(enabled ? { WORK_LANE_ENABLED: "true" } : {}),
  };
  const runtime = createRuntimeLoginFromEnv(env)!;
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  t.after(async () => { try { server.closeAllConnections(); server.close(); } finally { await runtime.close(); } });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const send = async (persona: Persona | null, path: string, form?: Record<string, string>, origin = ORIGIN, method?: string) => {
    const res = await fetch(base + path, { method: method ?? (form ? "POST" : "GET"), redirect: "manual",
      headers: { accept: "text/html", ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin, "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site",
        ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) }, ...(form ? { body: new URLSearchParams(form).toString() } : {}) });
    return { status: res.status, location: res.headers.get("location"), cache: res.headers.get("cache-control"), body: await res.text() };
  };
  /** A page read whole: the status expected, not cached, and nothing of Omar's anywhere in the response. */
  const page = async (persona: Persona | null, path: string, status = 200, form?: Record<string, string>, origin = ORIGIN, method?: string) => {
    const res = await send(persona, path, form, origin, method);
    assert.equal(res.status, status, `${persona} ${method ?? (form ? "POST" : "GET")} ${path}: ${res.status}`);
    assert.equal(res.cache, "no-store", `${path}: not cached`);
    for (const word of NEVER) assert.equal(res.body.includes(word), false, `${persona} ${path}: ${word} never shows`);
    return res.body;
  };
  /** A form post that succeeded: a 303 to exactly `location`, not cached. */
  const posted = async (persona: Persona, path: string, form: Record<string, string>, location: string) => {
    const res = await send(persona, path, form);
    assert.deepEqual([res.status, res.location, res.cache], [303, location, "no-store"], `${path} answered ${res.status} ${res.location}`);
  };
  return { send, page, posted };
}
const notice = (text: string) => `<section class="p-notice p-notice-success" role="status"><p>${esc(text)}</p></section>`;
const refused = (text: string) => `<section class="p-notice p-notice-error" role="alert"><p>${esc(text)}</p></section>`;
const plainPage = (title: string, text: string) => `<main id="main" class="error-page"><h1>${esc(title)}</h1><p>${esc(text)}</p></main>`;
const recent = (lines: string[]) => `<h2 id="recent-heading">${ST.recent}</h2><ul>${lines.map((l) => `<li>${esc(l)}</li>`).join("")}</ul></section>`;
const earlierLine = () => ST.dayLine(EN.longDate(earlier), ST.minutes(510), false);

test("MY_WORK_ACCEPT_NORMAL a staff member starts their day, answers the stand-up in order, ends the day, asks for leave and withdraws it, claims an expense, edits it at its revision, is shown a stale edit and cancels it, each stored as posted", async (t) => {
  const { page, posted } = await gateway(t);
  const today = await clearOfMidnight();

  // Before the day: not started, the start form, the stand-up waits, the imported day in the last 30 days, and the links on.
  const before = await page("sara", "/me/work");
  assert.ok(before.includes(`<h2 id="today-heading">${esc(EN.longDate(today))}</h2><p>${esc(ST.notStarted)}</p><form method="post" action="/me/work/start"><button class="p-button" type="submit">${ST.startDay}</button></form></section>`), "not started, and the start form");
  assert.ok(before.includes(`<h2 id="standup-heading">${SU.heading}</h2><p>${SU.startDay}</p></section>`), "the stand-up waits for the day");
  assert.ok(before.includes(recent([earlierLine()])), "Sara's imported day only");
  assert.ok(before.includes(`<a href="/me/work/leave">${R.leaveLink}</a> · <a href="/me/work/expenses">${R.expensesLink}</a></nav>`), "the leave and expenses links");
  // The stand-up can't be answered before the day starts, and the eight watched tables stay unchanged.
  let held = await snapshot();
  assert.ok((await page("sara", "/me/work/standup", 409, { question: question.first, answer: "too early" })).includes(refused(SU.refused.not_working!(4000))), "start the day first");
  assert.deepEqual(await snapshot(), held, "no answer before the day");

  // Start the day: one open session of today, timed by the gateway; starting again keeps that one session.
  await posted("sara", "/me/work/start", {}, "/me/work?done=started");
  await posted("sara", "/me/work/start", {}, "/me/work?done=started");
  let days = await saraDays();
  assert.deepEqual(days.map((d) => [d.work_date, d.ended_at, d.minutes]), [[today, null, null]], "one session in progress today");
  const started = days[0]!.started_at.toISOString();
  const open = await page("sara", "/me/work?done=started");
  assert.ok(open.includes(notice(ST.done.started!)), "the started notice");
  assert.ok(open.includes(`<ul><li>${esc(ST.session(EN.clock(started), null, null))}</li></ul><p>${esc(ST.soFar(ST.minutes(0), true))}</p><form method="post" action="/me/work/end"><p>${esc(ST.startedAt(EN.clock(started)))}</p><button class="p-button" type="submit">${ST.endDay}</button></form>`), "the session in progress and the end form");
  assert.ok(open.includes(`<input type="hidden" name="question" value="${question.first}">\n<label for="standup-answer">${esc("What did you finish yesterday?")}</label>`), "the first question is asked");
  assert.ok(open.includes(recent([ST.dayLine(EN.longDate(today), null, false), earlierLine()])), "today, not ended, above the imported day");

  // The stand-up: out of order and blank are refused and leave the eight watched tables unchanged; the first answer is saved, then can't be given twice.
  held = await snapshot();
  assert.ok((await page("sara", "/me/work/standup", 409, { question: question.second, answer: "skipping ahead" })).includes(refused(SU.refused.out_of_order!(4000))), "one at a time, in order");
  assert.ok((await page("sara", "/me/work/standup", 400, { question: question.first, answer: "   " })).includes(refused(SU.refused.invalid_input!(4000))), "an answer needs text");
  assert.deepEqual(await snapshot(), held, "a refused answer left the eight watched tables unchanged");
  await posted("sara", "/me/work/standup", { question: question.first, answer: "Shipped the invoices page" }, "/me/work?done=answered");
  const answered = await page("sara", "/me/work?done=answered");
  assert.ok(answered.includes(notice(ST.done.answered!)), "the answer notice");
  assert.ok(answered.includes(`value="${question.second}">\n<label for="standup-answer">${esc("What's blocking you?")}</label>`), "the second question next");
  assert.ok(answered.includes(`<h3>${SU.yourAnswers}</h3><ul><li><p><strong>What did you finish yesterday?</strong></p><p>Shipped the invoices page</p></li></ul>`), "the answer given");
  held = await snapshot();
  assert.ok((await page("sara", "/me/work/standup", 409, { question: question.first, answer: "again" })).includes(refused(SU.refused.already_answered!(4000))), "answered once a day");
  assert.deepEqual(await snapshot(), held, "the repeated first answer left the eight watched tables unchanged");
  await posted("sara", "/me/work/standup", { question: question.second, answer: "Nothing today" }, "/me/work?done=answered");
  assert.deepEqual((await pool.query("SELECT question_id::text AS q, question, answer, work_date::text AS d, source FROM work_standup_answers WHERE staff_principal_id = 'sara' ORDER BY created_at, id")).rows, [
    { q: question.first, question: "What did you finish yesterday?", answer: "Shipped the invoices page", d: today, source: "app" },
    { q: question.second, question: "What's blocking you?", answer: "Nothing today", d: today, source: "app" },
  ], "both answers, with the wording asked, on today's date");
  assert.ok((await page("sara", "/me/work")).includes(`<p>${esc(SU.allAnswered)}</p>`), "every question answered");

  // End the day: the end and the minutes stored; ending again finds no session in progress.
  await posted("sara", "/me/work/end", {}, "/me/work?done=ended");
  days = await saraDays();
  assert.equal(days.length, 1, "still one session today");
  const day = days[0]!;
  assert.ok(day.ended_at && day.minutes !== null && day.minutes >= 0, "ended, with whole minutes");
  const ended = await page("sara", "/me/work?done=ended");
  assert.ok(ended.includes(notice(ST.done.ended!)), "the ended notice");
  assert.ok(ended.includes(`<ul><li>${esc(ST.session(EN.clock(started), EN.clock(day.ended_at.toISOString()), ST.minutes(day.minutes)))}</li></ul><p>${esc(ST.soFar(ST.minutes(day.minutes), false))}</p><form method="post" action="/me/work/start">`), "the closed session and a new start");
  assert.ok(ended.includes(recent([ST.dayLine(EN.longDate(today), ST.minutes(day.minutes), false), earlierLine()])), "today with its minutes");
  held = await snapshot();
  assert.ok((await page("sara", "/me/work/end", 409, {})).includes(refused(ST.noSession)), "no session in progress");
  assert.deepEqual(await snapshot(), held, "the second end left the eight watched tables unchanged");
  assert.equal(await kuwaitToday(), today, "the day flow stayed on one Kuwait date");

  // Leave: an empty list; a last day before the first is refused with the form kept; the request stored; then withdrawn.
  assert.ok((await page("sara", "/me/work/leave")).includes(`<section class="p-card"><p>${esc(R.noLeave)}</p></section>`), "no leave yet");
  held = await snapshot();
  const backwards = await page("sara", "/me/work/leave", 400, { kind: "casual", fromDate: "2027-01-06", toDate: "2027-01-04", note: "wrong way" });
  assert.ok(backwards.includes(refused(R.refused.invalid_input)), "the last day before the first");
  assert.ok(backwards.includes(`<option value="casual" selected>`) && backwards.includes(`name="fromDate" value="2027-01-06"`) && backwards.includes(">wrong way</textarea>"), "the typed form kept");
  assert.deepEqual(await snapshot(), held, "the refused form left the eight watched tables unchanged");
  await posted("sara", "/me/work/leave", { kind: "vacation", fromDate: "2027-01-04", toDate: "2027-01-06", note: "Family trip" }, "/me/work/leave?done=leave");
  const leaveRows = async () => (await pool.query("SELECT id::text AS id, kind, from_date::text AS f, to_date::text AS t, note, status, filed_by, decided_by, source FROM work_staff_leave WHERE staff_principal_id = 'sara'")).rows;
  const [filed] = await leaveRows();
  assert.deepEqual({ ...filed, id: "" }, { id: "", kind: "vacation", f: "2027-01-04", t: "2027-01-06", note: "Family trip", status: "pending", filed_by: "sara", decided_by: null, source: "app" }, "the request stored, pending");
  const leaveList = await page("sara", "/me/work/leave?done=leave");
  assert.ok(leaveList.includes(notice(R.done.leave!)), "the sent notice");
  assert.ok(leaveList.includes(`<tbody><tr><td>${R.kinds.vacation}</td><td>${esc(R.days(EN.longDate("2027-01-04"), EN.longDate("2027-01-06")))}</td><td>Family trip</td><td>${R.leaveStatus.pending} <form method="post" action="/me/work/leave/${filed.id}/withdraw"><button type="submit">${R.withdraw}</button></form></td></tr></tbody>`), "Sara's request alone, with its withdraw form");
  await posted("sara", `/me/work/leave/${filed.id}/withdraw`, {}, "/me/work/leave?done=withdrawn");
  assert.deepEqual((await leaveRows()).map((r) => [r.status, r.decided_by]), [["withdrawn", "sara"]], "withdrawn by Sara");
  const withdrawn = await page("sara", "/me/work/leave?done=withdrawn");
  assert.ok(withdrawn.includes(notice(R.done.withdrawn!)) && withdrawn.includes(`<td>Family trip</td><td>${R.leaveStatus.withdrawn}</td></tr>`), "withdrawn, with no form");
  held = await snapshot();
  assert.ok((await page("sara", `/me/work/leave/${filed.id}/withdraw`, 409, {})).includes(refused(R.refused.not_pending)), "already decided");
  assert.deepEqual(await snapshot(), held, "the second withdrawal left the eight watched tables unchanged");

  // Expenses: an empty list; a zero amount is refused with the form kept; the claim stored and listed.
  assert.ok((await page("sara", "/me/work/expenses")).includes(`<section class="p-card"><p>${esc(R.noExpenses)}</p></section>`), "no expenses yet");
  const claim = { supplier: "Gulf Books", category: "education_training", purchaseDate: "2026-11-03", amount: "12.5", currencyCode: "KWD", vat: "0.5", reimbursable: "yes", description: "Course books" };
  held = await snapshot();
  const zero = await page("sara", "/me/work/expenses", 400, { ...claim, amount: "0" });
  assert.ok(zero.includes(refused(R.refused.invalid_input)) && zero.includes(`name="supplier" value="Gulf Books"`) && zero.includes(`name="amount" inputmode="decimal" value="0"`), "refused, the typed form kept");
  assert.deepEqual(await snapshot(), held, "the refused form left the eight watched tables unchanged");
  await posted("sara", "/me/work/expenses", claim, "/me/work/expenses?done=expense");
  const expenseRow = async () => (await pool.query("SELECT id::text AS id, supplier, category, purchase_date::text AS d, amount::text AS amount, currency_code AS cur, vat::text AS vat, reimbursable, description, status, revision, filed_by, decided_by FROM work_staff_expenses WHERE staff_principal_id = 'sara'")).rows;
  const [claimed] = await expenseRow();
  const id = claimed.id as string, at = `/me/work/expenses/${id}`;
  assert.deepEqual({ ...claimed, id: "" }, { id: "", supplier: "Gulf Books", category: "education_training", d: "2026-11-03", amount: "12.500", cur: "KWD", vat: "0.500", reimbursable: true, description: "Course books", status: "pending", revision: 1, filed_by: "sara", decided_by: null }, "the claim stored, pending at revision 1");
  const list = await page("sara", "/me/work/expenses?done=expense");
  assert.ok(list.includes(notice(R.done.expense!)), "the sent notice");
  assert.ok(list.includes(`<tbody><tr><td>${esc(EN.longDate("2026-11-03"))}</td><td><a href="${at}">Gulf Books</a></td><td>${R.categories.education_training}</td><td>KWD 12.500</td><td>${R.expenseStatus.pending}</td></tr></tbody>`), "Sara's claim alone");

  // Its page: the facts, the edit form at revision 1 and the cancel form.
  const opened = await page("sara", at);
  assert.ok(opened.includes(`<dt>${R.supplier}</dt><dd>Gulf Books</dd><dt>${R.category}</dt><dd>${R.categories.education_training}</dd>`) && opened.includes(`<dt>${R.amount}</dt><dd>KWD 12.500</dd>`)
    && opened.includes(`<dt>${esc(R.vat)}</dt><dd>KWD 0.500</dd><dt>${R.reimbursableLabel}</dt><dd>${R.yes}</dd>`) && opened.includes(`<dt>${esc(R.description)}</dt><dd>Course books</dd>`), "the expense as stored");
  assert.ok(opened.includes(`<form method="post" action="${at}" class="p-card" aria-labelledby="edit-heading"><h2 id="edit-heading">${R.edit}</h2><input type="hidden" name="revision" value="1">`), "the edit form at revision 1");
  assert.ok(opened.includes(`<form method="post" action="${at}/withdraw" class="p-card"><input type="hidden" name="revision" value="1"><button type="submit">${R.cancelExpense}</button></form>`), "the cancel form at revision 1");

  // Edit at revision 1: stored as revision 2.
  await posted("sara", at, { revision: "1", ...claim, amount: "15", description: "Course books and a binder" }, `${at}?done=saved`);
  const [edited] = await expenseRow();
  assert.deepEqual([edited.amount, edited.description, edited.status, edited.revision], ["15.000", "Course books and a binder", "pending", 2], "the edit stored at revision 2");
  assert.ok((await page("sara", `${at}?done=saved`)).includes(notice(R.done.saved!)), "the saved notice");
  // A second edit still at revision 1 is stale: refused, the expense shown as it is now, the typed changes beside it, the eight watched tables unchanged.
  held = await snapshot();
  const stale = await page("sara", at, 409, { revision: "1", ...claim, amount: "99" });
  assert.ok(stale.includes(refused(R.refused.stale)), "it changed since");
  assert.ok(stale.includes(`<dt>${R.amount}</dt><dd>KWD 15.000</dd>`), "the expense as it is now");
  assert.ok(stale.includes(`<h2 id="attempt-heading">${R.attemptTitle}</h2>`) && stale.includes(`<dt>${R.amount}</dt><dd>99</dd>`), "the typed change, not saved");
  assert.ok(stale.includes(`<h2 id="edit-heading">${R.edit}</h2><input type="hidden" name="revision" value="2">`), "the form at revision 2");
  assert.deepEqual(await snapshot(), held, "the stale edit left the eight watched tables unchanged");

  // Cancel at revision 2: cancelled by Sara, and no form is offered after.
  await posted("sara", `${at}/withdraw`, { revision: "2" }, `${at}?done=cancelled`);
  const [cancelled] = await expenseRow();
  assert.deepEqual([cancelled.status, cancelled.decided_by, cancelled.revision], ["cancelled", "sara", 2], "cancelled by Sara, the revision kept");
  const closed = await page("sara", `${at}?done=cancelled`);
  assert.ok(closed.includes(notice(R.done.cancelled!)) && closed.includes(`<p>${esc(R.pendingOnly)}</p>`) && !closed.includes(`<form method="post" action="${at}`), "cancelled, nothing left to change");
  held = await snapshot();
  assert.ok((await page("sara", `${at}/withdraw`, 409, { revision: "2" })).includes(refused(R.refused.not_pending)), "already decided");
  assert.deepEqual(await snapshot(), held, "the second cancel left the eight watched tables unchanged");

  // An operator admin's My work is their own too: not started, and no one else's days.
  const admin = await page("adel", "/me/work");
  assert.ok(admin.includes(`<p>${esc(ST.notStarted)}</p>`) && admin.includes(`<h2 id="recent-heading">${ST.recent}</h2><p>${esc(ST.noDays)}</p>`), "the admin's own day and no one's days");
  assert.ok((await page("adel", "/me/work/expenses")).includes(`<p>${esc(R.noExpenses)}</p>`), "the admin's own expenses only");
  assert.ok((await page("adel", "/me/work/leave")).includes(`<p>${esc(R.noLeave)}</p>`), "the admin's own leave only");
});

test("MY_WORK_ACCEPT_DENIED people who aren't StudentHub staff, other staff members' requests, bad forms and links, cross-site, signed-out and wrong methods are refused, and none of them stores anything", async (t) => {
  const { send, page } = await gateway(t);
  const held = await snapshot();
  // Not StudentHub staff: a company owner, a company's own staff member, a person with no grant, and operator finance on the day
  // and leave. The same page for each.
  const dayDenied = plainPage(...ST.staffOnly), requestDenied = plainPage(...R.staffOnly);
  for (const persona of ["ownerP", "stfP", "amal", "fay"] as const) {
    assert.ok((await page(persona, "/me/work", 403)).includes(dayDenied), `${persona} /me/work`);
    assert.ok((await page(persona, "/me/work/leave", 403)).includes(requestDenied), `${persona} /me/work/leave`);
    assert.ok((await page(persona, "/me/work/start", 403, {})).includes(dayDenied), `${persona} start`);
    assert.ok((await page(persona, "/me/work/leave", 403, { kind: "vacation", fromDate: "2027-01-04", toDate: "2027-01-04", note: "" })).includes(requestDenied), `${persona} leave request`);
  }
  for (const persona of ["ownerP", "stfP", "amal"] as const) {
    assert.ok((await page(persona, "/me/work/expenses", 403)).includes(requestDenied), `${persona} /me/work/expenses`);
    assert.ok((await page(persona, "/me/work/expenses", 403, { supplier: "x", category: "meals", purchaseDate: "2026-11-03", amount: "1", currencyCode: "KWD", vat: "", description: "" })).includes(requestDenied), `${persona} claim`);
  }
  // Observed, not judged here: operator finance reads expenses, so its own (empty) expense list opens; it still can't claim one.
  assert.ok((await page("fay", "/me/work/expenses")).includes(`<p>${esc(R.noExpenses)}</p>`), "finance: its own empty list");
  assert.ok((await page("fay", "/me/work/expenses", 403, { supplier: "x", category: "meals", purchaseDate: "2026-11-03", amount: "1", currencyCode: "KWD", vat: "", description: "" })).includes(requestDenied), "finance can't claim");

  // Omar's requests are not found for Sara, for the admin and for finance (who read them elsewhere), to open, change or withdraw.
  const theirs = `/me/work/expenses/${omar.expense}`, edit = { revision: "1", supplier: "taken over", category: "meals", purchaseDate: "2026-11-03", amount: "1", currencyCode: "KWD", vat: "", description: "" };
  for (const persona of ["sara", "adel", "fay"] as const) assert.ok((await page(persona, theirs, 404)).includes(plainPage(...R.notFound)), `${persona} opens Omar's expense`);
  for (const persona of ["sara", "adel"] as const) assert.ok((await page(persona, theirs, 404, edit)).includes(plainPage(...R.notFound)), `${persona} edits Omar's expense`);
  assert.ok((await page("sara", `${theirs}/withdraw`, 404, { revision: "1" })).includes(plainPage(...R.notFound)), "Sara cancels Omar's expense");
  assert.ok((await page("sara", `/me/work/leave/${omar.leave}/withdraw`, 404, {})).includes(refused(R.refused.not_found)), "Sara withdraws Omar's leave");
  assert.ok((await page("adel", `/me/work/leave/${omar.leave}/withdraw`, 404, {})).includes(refused(R.refused.not_found)), "the admin withdraws Omar's leave here");

  // Bad forms and links: a field on start, a missing field on a leave request, a broken list cursor; no session to end.
  assert.ok((await page("hana", "/me/work/start", 400, { extra: "x" })).includes(plainPage(...ST.emptyForm)), "start sends nothing");
  assert.ok((await page("hana", "/me/work/leave", 400, { kind: "vacation", staffId: "omar" })).includes(plainPage(...R.badForm)), "a leave form with a field the page never sends");
  for (const path of ["/me/work/leave?after=broken", "/me/work/expenses?after=2026-11-03~nope"]) assert.ok((await page("hana", path, 400)).includes(plainPage(...R.brokenLink)), path);
  assert.ok((await page("hana", "/me/work/end", 409, {})).includes(refused(ST.noSession)), "Hana has no session to end");

  // Cross-site posts.
  const cross = "https://elsewhere.test.invalid";
  assert.ok((await page("hana", "/me/work/start", 403, {}, cross)).includes(plainPage(...T.common.refused)), "cross-site start");
  assert.ok((await page("hana", "/me/work/leave", 403, { kind: "vacation", fromDate: "2027-01-04", toDate: "2027-01-04", note: "" }, cross)).includes(requestDenied), "cross-site leave request");
  // Signed out and an unknown session.
  for (const persona of [null, "unknown"] as const) {
    assert.ok((await page(persona, "/me/work", 401)).includes(plainPage(T.common.signIn, ST.signInMine)), `${persona} /me/work`);
    for (const path of ["/me/work/leave", "/me/work/expenses"]) assert.ok((await page(persona, path, 401)).includes(plainPage(R.signIn, R.signIn)), `${persona} ${path}`);
  }
  // Wrong methods.
  for (const [method, path] of [["GET", "/me/work/start"], ["GET", "/me/work/end"], ["PUT", "/me/work"]] as const) {
    assert.ok((await page("hana", path, 405, undefined, ORIGIN, method)).includes(plainPage(...T.common.notAllowed)), `${method} ${path}`);
  }
  for (const [method, path] of [["GET", `/me/work/leave/${omar.leave}/withdraw`], ["GET", `${theirs}/withdraw`], ["DELETE", "/me/work/expenses"]] as const) {
    assert.ok((await page("hana", path, 405, undefined, ORIGIN, method)).includes(plainPage(...R.badForm)), `${method} ${path}`);
  }
  assert.equal((await send("hana", "/me/work/elsewhere")).status, 404, "an unknown My work path is not a page");
  assert.deepEqual(await snapshot(), held, "no refused request changed the eight watched tables");
});

test("MY_WORK_ACCEPT_OFF with the work lane switched off My work answers unavailable, even to StudentHub staff", async (t) => {
  const { page } = await gateway(t, false);
  const held = await snapshot();
  const dayOff = plainPage(T.common.unavailable[0]!, ST.off), requestsOff = plainPage(R.off, R.off);
  for (const [path, off] of [["/me/work", dayOff], ["/me/work/leave", requestsOff], ["/me/work/expenses", requestsOff]] as const) {
    const body = await page("sara", path, 503);
    assert.ok(body.includes(off), `${path}: switched off, not an error`);
    assert.equal(body.includes(ST.startDay) || body.includes(R.askLeave) || body.includes(R.claim), false, `${path}: no form`);
  }
  assert.ok((await page("sara", "/me/work/start", 503, {})).includes(dayOff), "start: switched off");
  assert.ok((await page("sara", "/me/work/leave", 503, { kind: "vacation", fromDate: "2027-01-04", toDate: "2027-01-04", note: "" })).includes(requestsOff), "leave request: switched off");
  assert.deepEqual(await snapshot(), held, "the eight watched tables are unchanged with the lane off");
});
