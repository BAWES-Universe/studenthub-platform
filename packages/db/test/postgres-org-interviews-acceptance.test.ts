import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { organizationStoreReadDecision, organizationStoreWriteDecision } from "@studenthub/organizations";
import { PostgresAccessPausesStore, PostgresAuthzStore, PostgresLoginStore, PostgresOrganizationStoresStore, PostgresRecruitRequestsStore } from "@studenthub/db";
import { pipelineAuthority, pipelineLeadDecision, pipelineRecruiterEligible, recruitStaffDecision, requestCreateDecision, requestReadDecision, requestTransitionAllowed, requestTransitionDecision } from "../../recruit/src/index.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row O-10 (a company's interviews: /organization/:orgId/interviews). It is
// not release verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// migrated PostgreSQL fixture. Candidates join a company's request pipelines by accepting a lead's invitations, and the
// lead schedules, evaluates and cancels interviews through the real forms. The company's owner, a recruiter grantee of
// the company and the operator lead read the company's interviews page: every interview on that company's requests,
// latest first, with the person, the position (linked to the request's interviews page), the store, the Kuwait time,
// length and mode, the status and the outcome, and never the rating, a note or the place. A paused person's interview is
// left out for the company and kept for the lead, before paging. The page pages 100 at a time. Everyone else gets the
// same not found, signed-out and unknown sessions get the same sign-in answer, bad parameters are refused, and the
// compared tables are unchanged by every read.
//
// The suite runs in a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards.
// Teardown drops only it, after closing every pool. This scopes the suite's own connections; it is not a claim
// about anything else on that server.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const OPS = [ROOT];
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `o10acc${randomUUID().slice(0, 8)}`;
const PLACE = "Avenues, gate 3";
/** The tables a read of the page could conceivably touch; each journey compares exactly these, whole and unfiltered. */
const COMPARED = ["recruit_interviews", "recruit_interview_evaluations", "recruit_pipeline_cards", "recruit_outbox", "account_pauses", "grants", "login_sessions", "organization_deletions"] as const;

interface Persona { readonly id: string; readonly session: string }
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore | undefined, requests: PostgresRecruitRequestsStore, stores: PostgresOrganizationStoresStore;
let lead: Persona;
const UNKNOWN: Persona = { id: "", session: "" };
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

/** A signed-in person with these grants (none by default); their display name is what the page shows. */
async function persona(prefix: string, displayName: string, grants: { orgId: string; role: string; scope?: "self" | "subtree" }[] = []): Promise<Persona> {
  const id = `${TAG}-${prefix}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName, email: `${id}@example.invalid` }));
  if (grants.length) await authz.grantMany(id, grants as never);
  const session = token();
  await logins!.sessions.put({ id: session, personId: id });
  return { id, session };
}
const candidate = (prefix: string, name: string) => persona(prefix, name, [{ orgId: ROOT, role: "candidate", scope: "self" }]);

/** A company under root with its owner and one store. */
async function company(key: string, name: string): Promise<{ orgId: string; owner: Persona; store: string; storeId: string }> {
  const orgId = `${TAG}-${key}`;
  await authz.upsertOrganization(createOrganization({ id: orgId, name, parentOrgId: ROOT }));
  const owner = await persona(`${key}-owner`, `Owner ${key} ${TAG}`, [{ orgId, role: "org-owner", scope: "self" }]);
  const store = `Avenues ${key} ${TAG}`;
  const storeId = ((await stores.create(owner.id, orgId, { name: store, location: null, brandId: null, mallId: null })) as { storeId: string }).storeId;
  return { orgId, owner, store, storeId };
}

/** Row count and an order-independent hash of each compared table, whole. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of COMPARED) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
async function pause(who: Persona): Promise<void> {
  await pool.query("INSERT INTO account_pauses (id, principal_id, paused_by, reason, suspended_grants, suspended_stores) VALUES ($1, $2, $3, 'Synthetic pause', '[]', '[]')", [randomUUID(), who.id, lead.id]);
}

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(URL, "o10", (drop) => { dropDb = drop; }, "orginterviews_acceptance_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.equal((await pool.query("SELECT 1 FROM grants")).rowCount, 0, "the suite's own database starts with no grant");
  assert.equal((await pool.query("SELECT 1 FROM recruit_interviews")).rowCount, 0, "the suite's own database starts with no interview");
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  // The recruitment lead: an operator admin (pipelineLeadDecision, recruitStaffDecision, internalNoteDecision).
  lead = await persona("lead", `Lead ${TAG}`, [{ orgId: ROOT, role: "admin", scope: "subtree" }]);
  stores = new PostgresOrganizationStoresStore({ pool, writeDecision: organizationStoreWriteDecision, readDecision: organizationStoreReadDecision });
  requests = new PostgresRecruitRequestsStore({
    pool, createDecision: (r, o, a) => requestCreateDecision(r, o, a, OPS), readDecision: (r, o, a) => requestReadDecision(r, o, a, OPS),
    transitionDecision: (r, o, a) => requestTransitionDecision(r, o, a, OPS), staffDecision: (r) => recruitStaffDecision(r, OPS), transitionAllowed: requestTransitionAllowed,
    managedStores: async () => [], paused: (ids: readonly string[]) => new PostgresAccessPausesStore({ pool }).paused(ids),
    pipelineAuthority: (p, a, r) => pipelineAuthority(p, a, pipelineLeadDecision(r, OPS), pipelineRecruiterEligible(r, OPS)),
  });
});
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`,
  };
  // Each resource's cleanup is registered as soon as it is acquired, so a later setup failure cannot leak it. The steps
  // run in reverse order of acquisition; every step runs, and the first failure is rethrown.
  const cleanups: Array<() => unknown> = [];
  t.after(async () => {
    let failure: unknown;
    for (const step of cleanups.reverse()) { try { await step(); } catch (error) { failure ??= error; } }
    if (failure !== undefined) throw failure;
  });
  const saved = process.env.OPERATOR_READER_PAGES;
  delete process.env.OPERATOR_READER_PAGES;
  let runtime;
  try { runtime = createRuntimeLoginFromEnv(env)!; } finally { if (saved !== undefined) process.env.OPERATOR_READER_PAGES = saved; }
  cleanups.push(() => runtime.close());
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  return async (path: string, who: Persona | null, { body, method }: { body?: Record<string, string>; method?: string } = {}) => {
    const cookie = who === UNKNOWN ? token() : who?.session;
    const res = await fetch(base + path, {
      method: method ?? (body ? "POST" : "GET"), redirect: "manual",
      headers: { accept: "text/html", ...(cookie ? { cookie: `__Host-studenthub_session=${cookie}` } : {}), origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" },
      ...(body ? { body: new URLSearchParams(body).toString() } : {}),
    });
    return { status: res.status, text: await res.text() };
  };
}
type Call = Awaited<ReturnType<typeof gateway>>;

/** The company asks for staff; returns the open request's id. */
async function ask(c: { orgId: string; owner: Persona; storeId: string }, positionTitle: string): Promise<string> {
  const created = await requests.create(c.owner.id, c.orgId, { storeId: c.storeId, positionTitle, description: `Help at the store ${TAG}`, compensationText: "3 KWD an hour", positionType: "part_time",
    headcount: 2, periodStart: "2026-12-01", periodEnd: "2026-12-31", payModel: "hourly", gender: "any", location: null, priority: 0, draft: false });
  assert.equal(created.kind, "created", `fixture: the company asks for ${positionTitle}`);
  return (created as { requestId: string }).requestId;
}
/** The lead invites the person and they accept, through the real forms: returns their pipeline card's id. */
async function onPipeline(call: Call, requestId: string, person: Persona): Promise<string> {
  assert.equal((await call(`/recruit/staff/requests/${requestId}/invitations`, lead, { body: { personId: person.id } })).status, 303, "fixture: the lead invites the person");
  const invitation = (await pool.query<{ id: string }>("SELECT id FROM recruit_invitations WHERE request_id = $1 AND person_principal_id = $2", [requestId, person.id])).rows[0]!.id;
  assert.equal((await call(`/recruit/invitations/${invitation}/accept`, person, { body: {} })).status, 303, "fixture: the person accepts");
  return (await pool.query<{ id: string }>("SELECT id FROM recruit_pipeline_cards WHERE request_id = $1 AND person_principal_id = $2", [requestId, person.id])).rows[0]!.id;
}
/** `days` from now at `hhmm` Kuwait time: the schedule form's value, the page's text, and the instant. */
function at(days: number, hhmm: string, now = Date.now()) {
  const date = new Date(now + days * 86_400_000 + 3 * 3_600_000).toISOString().slice(0, 10);
  return { form: `${date}T${hhmm}`, shown: `${date} ${hhmm} (Kuwait)`, date };
}
const MODE = { in_person: "In person", phone: "Phone", video: "Video" } as const;
/** The lead schedules an interview through the request's interviews form; returns its id. */
async function schedule(call: Call, requestId: string, cardId: string, when: ReturnType<typeof at>, mode: keyof typeof MODE): Promise<string> {
  const res = await call(`/recruit/requests/${requestId}/interviews`, lead, { body: { requestId, cardId, scheduledAt: when.form, durationMinutes: "45", mode, location: PLACE } });
  assert.equal(res.status, 303, "fixture: the lead schedules an interview");
  return (await pool.query<{ id: string }>("SELECT id FROM recruit_interviews WHERE card_id = $1 ORDER BY created_at DESC, id LIMIT 1", [cardId])).rows[0]!.id;
}
const page = (orgId: string, query = "") => `/organization/${encodeURIComponent(orgId)}/interviews${query}`;
/** Each table row, from the person's header cell to the end of the row. */
const rowsOf = (html: string) => [...html.matchAll(/<tr><th scope="row">(.*?)<\/tr>/g)].map((m) => m[1]!);
/** The row a company's page shows for one interview. */
const row = (name: string, requestId: string, position: string, store: string, when: string, mode: keyof typeof MODE, status: string, outcome = "") =>
  `${name}</th><td><a class="text-link" href="/recruit/requests/${requestId}/interviews">${position}</a></td><td>${store}</td><td>${when} · 45 min · ${MODE[mode]}</td><td>${status}</td><td>${outcome}</td>`;
const pager = (html: string) => /<nav aria-label="Pages">(.*?)<\/nav>/.exec(html)?.[1] ?? null;

test("ORGINT_ACCEPT_NORMAL the owner, a recruiter of the company and the lead see every interview on the company's requests, latest first, with the outcome only; a paused person is left out for the company", async (t) => {
  const call = await gateway(t);
  const a = await company("alpha", `Sultan & Sons <Trading> ${TAG}`);
  const rival = await company("beta", `Rival Co ${TAG}`);
  const recruiter = await persona("recruiter", `Recruiter ${TAG}`, [{ orgId: a.orgId, role: "recruiter", scope: "self" }]);
  const noor = await candidate("noor", `Noor <N> ${TAG}`), badr = await candidate("badr", `Badr ${TAG}`), sara = await candidate("sara", `Sara ${TAG}`);
  const cashier = `Weekend cashier ${TAG}`, barista = `Morning barista ${TAG}`, packer = `Evening packer ${TAG}`;
  const r1 = await ask(a, cashier), r2 = await ask(a, barista), rb = await ask(rival, packer);
  // One clock read for every date, so a Kuwait midnight between reads can't shift one day.
  const now = Date.now();
  const day9 = at(9, "10:30", now), day8 = at(8, "10:30", now), day7 = at(7, "12:00", now), day6 = at(6, "09:15", now);
  // Noor: evaluated on the cashier request (latest), cancelled on the barista request (earliest); Badr scheduled between.
  const evaluated = await schedule(call, r1, await onPipeline(call, r1, noor), day9, "in_person");
  await schedule(call, r2, await onPipeline(call, r2, badr), day8, "video");
  const cancelled = await schedule(call, r2, await onPipeline(call, r2, noor), day7, "phone");
  await schedule(call, rb, await onPipeline(call, rb, sara), day6, "in_person");
  const shared = `Friendly with customers ${TAG}`, internal = `Ask about Fridays ${TAG}`;
  assert.equal((await call(`/recruit/interviews/${evaluated}/evaluate`, lead, { body: { requestId: r1, outcome: "passed", rating: "4", sharedNote: shared, internalNote: internal } })).status, 303, "fixture: the lead records the evaluation");
  assert.equal((await call(`/recruit/interviews/${cancelled}/cancel`, lead, { body: { requestId: r2 } })).status, 303, "fixture: the lead cancels");
  const before = await snapshot();

  const all = [
    row("Noor &lt;N&gt; " + TAG, r1, cashier, a.store, day9.shown, "in_person", "Completed", "Passed"),
    row(`Badr ${TAG}`, r2, barista, a.store, day8.shown, "video", "Scheduled"),
    row("Noor &lt;N&gt; " + TAG, r2, barista, a.store, day7.shown, "phone", "Cancelled"),
  ];
  const ownerPage = await call(page(a.orgId), a.owner);
  assert.equal(ownerPage.status, 200, "owner: status");
  const html = ownerPage.text;
  assert.ok(html.includes(`<nav aria-label="Breadcrumb"><a href="/organization/${a.orgId}">Company</a></nav><h1>Interviews</h1>`), "owner: the breadcrumb and the title");
  assert.ok(html.includes(`<p>Every interview on Sultan &amp; Sons &lt;Trading&gt; ${TAG}'s hiring requests, latest first. Open a position for its evaluations.</p>`), "owner: the company's name, escaped");
  assert.deepEqual(rowsOf(html), all, "owner: every interview on the company's requests, latest first, with the Kuwait time, length, mode, status and outcome");
  assert.ok(!html.includes(shared) && !html.includes(internal) && !html.includes("4/5") && !html.includes(PLACE), "owner: never the notes, the rating or the place");
  assert.ok(!html.includes(packer) && !html.includes(`Sara ${TAG}`), "owner: never another company's interview");
  assert.equal(pager(html), null, "owner: one page, no pager");
  for (const [label, who] of [["recruiter", recruiter], ["lead", lead]] as const) {
    const res = await call(page(a.orgId), who);
    assert.equal(res.status, 200, `${label}: status`);
    assert.deepEqual(rowsOf(res.text), all, `${label}: the same interviews`);
  }
  const head = await call(page(a.orgId), a.owner, { method: "HEAD" });
  assert.deepEqual([head.status, head.text], [200, ""], "owner: HEAD answers 200 with no body");
  assert.deepEqual(rowsOf((await call(page(rival.orgId), rival.owner)).text), [row(`Sara ${TAG}`, rb, packer, rival.store, day6.shown, "in_person", "Scheduled")], "rival owner: only their own company's interview");
  assert.deepEqual(await snapshot(), before, "reading the pages leaves the compared tables unchanged");

  await pause(badr);
  const visible = [all[0], all[2]];
  assert.deepEqual(rowsOf((await call(page(a.orgId), a.owner)).text), visible, "paused: the owner no longer sees the paused person's interview");
  assert.deepEqual(rowsOf((await call(page(a.orgId), recruiter)).text), visible, "paused: nor does the recruiter");
  assert.deepEqual(rowsOf((await call(page(a.orgId), lead)).text), all, "paused: the lead still sees every interview");
});

test("ORGINT_ACCEPT_PAGES the page shows 100 interviews at a time, links earlier and later pages, hides paused people before paging, and says when there are none", async (t) => {
  const call = await gateway(t);
  const p = await company("pages", `Paging Co ${TAG}`);
  const empty = await company("empty", `Empty Co ${TAG}`);
  const huda = await candidate("huda", `Huda ${TAG}`), yusuf = await candidate("yusuf", `Yusuf ${TAG}`);
  const position = `Stock clerk ${TAG}`;
  const requestId = await ask(p, position);
  const now = Date.now();
  const earliest = at(7, "09:00", now), latest = at(10, "09:00", now), bulk = at(8, "08:00", now);
  const hudaCard = await onPipeline(call, requestId, huda);
  await schedule(call, requestId, hudaCard, earliest, "in_person");
  await schedule(call, requestId, await onPipeline(call, requestId, yusuf), latest, "in_person");
  // Fixture: 100 more of Huda's interviews, one a minute from 08:00 Kuwait on day 8 (between the two scheduled above).
  await pool.query(`INSERT INTO recruit_interviews (id, card_id, scheduled_at, duration_minutes, mode, status, scheduled_by_principal_id)
    SELECT gen_random_uuid(), $1, $2::timestamptz + make_interval(mins => g), 45, 'phone', 'scheduled', $3 FROM generate_series(0, 99) g`, [hudaCard, `${bulk.date}T05:00:00Z`, lead.id]);
  await pause(yusuf);
  const before = await snapshot();
  const minute = (g: number) => row(`Huda ${TAG}`, requestId, position, p.store, `${bulk.date} ${String(8 + Math.floor(g / 60)).padStart(2, "0")}:${String(g % 60).padStart(2, "0")} (Kuwait)`, "phone", "Scheduled");
  const bulkRows = Array.from({ length: 100 }, (_, i) => minute(99 - i));
  const first = row(`Huda ${TAG}`, requestId, position, p.store, earliest.shown, "in_person", "Scheduled");
  const yusufRow = row(`Yusuf ${TAG}`, requestId, position, p.store, latest.shown, "in_person", "Scheduled");
  const earlier = `<a href="/organization/${p.orgId}/interviews?page=2">Earlier interviews</a>`;
  const later = `<a href="/organization/${p.orgId}/interviews">Later interviews</a>`;

  // The owner: 101 visible interviews (Yusuf is paused), so 100 on page one and Huda's first on page two.
  const one = await call(page(p.orgId), p.owner);
  assert.equal(one.status, 200, "owner page 1: status");
  assert.deepEqual(rowsOf(one.text), bulkRows, "owner page 1: the 100 latest visible interviews, latest first");
  assert.equal(pager(one.text), earlier, "owner page 1: links the earlier page only");
  const two = await call(page(p.orgId, "?page=2"), p.owner);
  assert.deepEqual(rowsOf(two.text), [first], "owner page 2: the one remaining interview");
  assert.equal(pager(two.text), later, "owner page 2: links the later page only");
  const three = await call(page(p.orgId, "?page=3"), p.owner);
  assert.equal(three.status, 200, "owner page 3: status");
  assert.deepEqual(rowsOf(three.text), [], "owner page 3: no rows");
  assert.ok(three.text.includes("<p>No more interviews.</p>"), "owner page 3: says there are no more");
  assert.equal(pager(three.text), `<a href="/organization/${p.orgId}/interviews?page=2">Later interviews</a>`, "owner page 3: links page 2");
  // The lead: all 102, Yusuf's first; the bulk's earliest moves to page two.
  const leadOne = await call(page(p.orgId), lead), leadTwo = await call(page(p.orgId, "?page=2"), lead);
  assert.deepEqual(rowsOf(leadOne.text), [yusufRow, ...bulkRows.slice(0, 99)], "lead page 1: the paused person's interview first, then 99 more");
  assert.deepEqual(rowsOf(leadTwo.text), [bulkRows[99], first], "lead page 2: the two remaining interviews");
  // A company with no interviews.
  const none = await call(page(empty.orgId), empty.owner);
  assert.equal(none.status, 200, "empty company: status");
  assert.ok(none.text.includes("<p>No interviews have been scheduled for this company yet.</p>") && rowsOf(none.text).length === 0 && pager(none.text) === null, "empty company: says none are scheduled, no table or pager");
  assert.deepEqual(await snapshot(), before, "paging leaves the compared tables unchanged");
});

test("ORGINT_ACCEPT_DENIED other companies, the interviewee and callers without a grant get the same not found, a deleted company is closed to its own readers, sign-in and bad parameters are refused, and nothing changes", async (t) => {
  const call = await gateway(t);
  const d = await company("delta", `Delta Co ${TAG}`);
  const gone = await company("gone", `Gone Co ${TAG}`);
  const other = await company("other", `Other Co ${TAG}`);
  const caller = await persona("caller", `Caller ${TAG}`);
  const lama = await candidate("lama", `Lama ${TAG}`);
  const position = `Night guard ${TAG}`, oldPosition = `Old cashier ${TAG}`;
  const requestId = await ask(d, position), goneRequest = await ask(gone, oldPosition);
  const when = at(7, "11:00");
  await schedule(call, requestId, await onPipeline(call, requestId, lama), when, "in_person");
  await schedule(call, goneRequest, await onPipeline(call, goneRequest, lama), when, "in_person");
  await pool.query("INSERT INTO organization_deletions (org_id, receipt_ref) VALUES ($1, $2)", [gone.orgId, randomUUID().replaceAll("-", "").padEnd(64, "0")]);
  assert.equal((await pool.query("SELECT 1 FROM grants WHERE principal_id = $1", [caller.id])).rowCount, 0, "starting state: the caller holds no grant");
  const before = await snapshot();

  const notFound = await call(page(`${TAG}-nosuch`), d.owner);
  assert.equal(notFound.status, 404, "an unknown company: not found");
  for (const [label, who] of [["another company's owner", other.owner], ["the interviewee", lama], ["a caller with no grant", caller]] as const) {
    const res = await call(page(d.orgId), who);
    assert.equal(res.status, 404, `denied: ${label} status`);
    assert.equal(res.text, notFound.text, `denied: ${label} gets the same bytes as an unknown company`);
  }
  const goneOwner = await call(page(gone.orgId), gone.owner);
  assert.equal(goneOwner.status, 404, "deleted company: its owner status");
  assert.equal(goneOwner.text, notFound.text, "deleted company: its owner gets the same bytes as an unknown company");
  const goneLead = await call(page(gone.orgId), lead);
  assert.equal(goneLead.status, 200, "deleted company: the lead status");
  assert.deepEqual(rowsOf(goneLead.text), [row(`Lama ${TAG}`, goneRequest, oldPosition, gone.store, when.shown, "in_person", "Scheduled")], "deleted company: the lead still reads its interviews");

  const signedOut = await call(page(d.orgId), null);
  assert.equal(signedOut.status, 401, "signed out: asks to sign in");
  const unknown = await call(page(d.orgId), UNKNOWN);
  assert.deepEqual([unknown.status, unknown.text], [signedOut.status, signedOut.text], "unknown session: the same status and bytes as signed out");
  for (const query of ["?page=0", "?page=abc", "?sort=asc", "?page=1&page=2", "?page=1&x=1"]) {
    assert.equal((await call(page(d.orgId, query), d.owner)).status, 400, `bad parameters: ${query} refused`);
  }
  assert.equal((await call(page("stores"), lead)).status, 404, "a reserved company id: not found");
  assert.ok(!(await call(page(d.orgId, "?page=0"), d.owner)).text.includes(position), "a refused request shows no interview");
  assert.deepEqual(await snapshot(), before, "denied and refused requests leave the compared tables unchanged");
});
