import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { createOrganization, createPrincipal, type Role } from "@studenthub/contracts";
import { organizationStoreReadDecision, organizationStoreWriteDecision } from "@studenthub/organizations";
import { PostgresAccessPausesStore, PostgresAuthzStore, PostgresLoginStore, PostgresOrganizationStoresStore, PostgresRecruitRequestsStore } from "@studenthub/db";
import { PostgresBankResultStore, PostgresTransferInvoiceEffects, type BankResultCompletePort } from "@studenthub/db/billing";
import { PostgresRecruitDispatchStore, PostgresTransferPaidFeedStore } from "@studenthub/db/comms";
import { AUB_RESULT_COLUMNS, type BankCell } from "../../billing/src/bank-results.js";
import { TransferLifecycleService } from "../../payroll/src/transfer-lifecycle.js";
import { PostgresTransferLifecycleStore, type PayLifecyclePolicy } from "../src/payroll/postgres-transfer-lifecycle-store.js";
import { pipelineAuthority, pipelineLeadDecision, pipelineRecruiterEligible, recruitStaffDecision, requestCreateDecision, requestReadDecision, requestTransitionAllowed, requestTransitionDecision } from "../../recruit/src/index.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for U-04 (`/notifications`) fed by two more lanes' real writers. A paid transfer line:
// finance submits, previews and applies a bank result file through the pay lane's own store (which completes the
// transfer through TransferLifecycleService), then the transfer-paid dispatcher runs. Recruit invitations: a recruitment
// lead invites a candidate through the gateway's staff invitations form, the candidate accepts through their own
// invitations page, and the recruit outbox dispatcher runs after each step. Each person reads the result on their own
// page through the real gateway (createGatewayServer over createRuntimeLoginFromEnv). It is not release verification:
// the row stays "built" until the separate release check signs it off.
//
// The suite runs in a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server, proven
// new and empty, migrated, used by every fixture write, both dispatchers, the login store and the gateway, and dropped
// afterwards. Each journey drains both dispatchers before it starts and makes its own people, companies and requests,
// so each journey also passes alone.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const OPS = [ROOT];
const ORIGIN = "https://studenthub-feed-paid-recruit.test.invalid";
const TAG = `fp${randomUUID().slice(0, 6)}`;
const REF = "a".repeat(64);
const AUB_FIRST = ["Status", "Status Description", "Debit Narrative", "Credit Narrative"];
const AUB_HEAD = [...AUB_FIRST, ...AUB_RESULT_COLUMNS.filter((c) => !AUB_FIRST.includes(c))];

let db: IsolatedImportDatabase | undefined;
/** Teardown steps, each registered the moment its resource exists; run last-first, every one even if another fails. */
const cleanups: (() => Promise<unknown>)[] = [];
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore;
let paidFeed: PostgresTransferPaidFeedStore, recruitFeed: PostgresRecruitDispatchStore, requests: PostgresRecruitRequestsStore;
let finance = "", lead = "";
const sessions = new Map<string, string>();
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
const policy: PayLifecyclePolicy = { authorize: async () => true, unassignedPersonIds: async () => [] };
const lifecycle = () => new TransferLifecycleService(new PostgresTransferLifecycleStore(pool, policy, new PostgresTransferInvoiceEffects()), () => new Date("2026-11-25T10:00:00Z"));
const completes: BankResultCompletePort = async (tx, who, id) => (await lifecycle().transitionInTransaction(tx, who, id, "complete")).kind === "changed";
const bankResults = () => new PostgresBankResultStore(pool, policy, new PostgresTransferInvoiceEffects(), completes, async (_c, who) => who === finance);

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  // FEED_PAID_RECRUIT_RUN names this run's database (the mutation harness sets a fresh one per child, so it can find and
  // drop exactly that child's database after a timeout); by itself the suite uses "paidrecruit".
  const label = process.env.FEED_PAID_RECRUIT_RUN ?? "paidrecruit";
  if (!/^[a-z0-9]{1,12}$/.test(label)) throw Error("FEED_PAID_RECRUIT_RUN must be 1 to 12 lower-case letters or digits");
  db = await isolatedImportDatabase(URL, label, (drop) => { cleanups.push(drop); }, "feed_paid_recruit_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  const loginStore = logins;
  cleanups.push(async () => loginStore.close?.());
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM principals) AS p, (SELECT count(*)::int FROM notifications) AS n, (SELECT count(*)::int FROM recruit_outbox) AS r, (SELECT count(*)::int FROM bank_result_confirmations) AS b")).rows,
    [{ p: 0, n: 0, r: 0, b: 0 }], "the suite's own database starts with no person, notification, recruit event or bank confirmation");
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  paidFeed = new PostgresTransferPaidFeedStore({ pool });
  recruitFeed = new PostgresRecruitDispatchStore({ pool });
  requests = new PostgresRecruitRequestsStore({
    pool, createDecision: (r, o, a) => requestCreateDecision(r, o, a, OPS), readDecision: (r, o, a) => requestReadDecision(r, o, a, OPS),
    transitionDecision: (r, o, a) => requestTransitionDecision(r, o, a, OPS), staffDecision: (r) => recruitStaffDecision(r, OPS), transitionAllowed: requestTransitionAllowed,
    managedStores: async () => [], paused: (ids: readonly string[]) => new PostgresAccessPausesStore({ pool }).paused(ids),
    pipelineAuthority: (p, a, r) => pipelineAuthority(p, a, pipelineLeadDecision(r, OPS), pipelineRecruiterEligible(r, OPS)),
  });
  finance = await person("finance");
  // One recruitment lead for the suite: the operator allows a single root admin grant.
  lead = await person("lead", [{ orgId: ROOT, role: "admin", scope: "subtree" }]);
});
after(async () => {
  const errors: unknown[] = [];
  for (const step of cleanups.reverse()) { try { await step(); } catch (error) { errors.push(error); } }
  if (errors.length) throw errors[0];
});

async function person(label: string, grants: { orgId: string; role: Role; scope?: "self" | "subtree" }[] = []) {
  const id = `${TAG}-${label}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `${label} ${TAG}`, email: `${label}.${TAG}@example.invalid` }));
  if (grants.length) await authz.grantMany(id, grants);
  const sid = token();
  await logins.sessions.put({ id: sid, personId: id });
  sessions.set(id, sid);
  return id;
}
async function drain() {
  let total = 0;
  for (let n; (n = await paidFeed.dispatch(1000, new Date()) + await recruitFeed.dispatch(1000, new Date())) > 0;) total += n;
  return total;
}
/** Every feed row of these people, whole, in a fixed order. */
async function stored(people: string[]): Promise<string[]> {
  return (await pool.query<{ r: string }>("SELECT n::text AS r FROM notifications n WHERE recipient_principal_id=ANY($1::text[]) ORDER BY recipient_principal_id,created_at,id", [people])).rows.map((x) => x.r);
}

/** A company under the operator with one store, and a transfer from it whose payment was received: one line per [person, total]. */
async function receivedTransfer(companyName: string, storeName: string, lines: [string, string][]) {
  const companyId = `${TAG}-co-${randomUUID()}`, store = randomUUID(), id = randomUUID();
  await authz.upsertOrganization(createOrganization({ id: companyId, name: companyName, parentOrgId: ROOT }));
  await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,$3,$4,$4)", [store, companyId, storeName, REF]);
  await pool.query("INSERT INTO pay_transfers(id,company_id,period_start,period_end,currency_code) VALUES($1,$2,'2026-10-01','2026-10-31','KWD')", [id, companyId]);
  const lineIds: string[] = [];
  for (const [who, total] of lines) {
    const line = `${TAG}-line-${randomUUID()}`;
    await pool.query("INSERT INTO pay_transfer_lines(id,transfer_id,person_id,store_id,currency_code,candidate_total,company_total,note,calculation) VALUES($1,$2,$3,$4,'KWD',$5,$5,'synthetic','{}')", [line, id, who, store, total]);
    lineIds.push(line);
  }
  const actor = { principalId: finance, actingAs: false };
  for (const action of ["lock", "payment_received"] as const) assert.equal((await lifecycle().transition(actor, id, action)).kind, "changed", `fixture: ${action}`);
  return { id, companyId, lines: lineIds };
}
/** A bank result file as the bank returns it (AUB): [status, reference or failure text, line id]. */
async function submit(...rows: [string, string, string][]) {
  const cells: BankCell[][] = [[], AUB_HEAD, ...rows.map(([status, reference, line]) => [status, reference, "x", line])];
  const result = await bankResults().submit({ principalId: finance, actingAs: false },
    { format: "aub", contentSha256: createHash("sha256").update(JSON.stringify(cells) + randomUUID()).digest("hex"), cells });
  assert.equal(result.kind, "submitted", "fixture: finance submits the bank file");
  return (result as { fileId: string }).fileId;
}
async function preview(fileId: string) {
  const review = await bankResults().preview({ principalId: finance, actingAs: false }, fileId);
  assert.equal(review.kind, "review", "finance previews the bank file");
  return review.kind === "review" ? review.reviewId : "";
}
const bankRef = () => `REF-${randomUUID()}`;

/** A company under the operator with its owner and one store; the owner asks for staff and the request is open. */
async function openRequest(companyName: string, positionTitle: string) {
  const orgId = `${TAG}-rco-${randomUUID()}`;
  const owner = await person("owner");
  await authz.upsertOrganization(createOrganization({ id: orgId, name: companyName, parentOrgId: ROOT }));
  await authz.grantMany(owner, [{ orgId, role: "org-owner", scope: "self" }]);
  const stores = new PostgresOrganizationStoresStore({ pool, writeDecision: organizationStoreWriteDecision, readDecision: organizationStoreReadDecision });
  const storeId = ((await stores.create(owner, orgId, { name: `Avenues ${TAG}`, location: null, brandId: null, mallId: null })) as { storeId: string }).storeId;
  const created = await requests.create(owner, orgId, { storeId, positionTitle, description: `Help at the store ${TAG}`, compensationText: "3 KWD an hour", positionType: "part_time",
    headcount: 2, periodStart: "2026-12-01", periodEnd: "2026-12-31", payModel: "hourly", gender: "any", location: null, priority: 0, draft: false });
  assert.equal(created.kind, "created", `fixture: the company asks for ${positionTitle}`);
  return { orgId, owner, requestId: (created as { requestId: string }).requestId };
}

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/notifications`,
  };
  const saved = process.env.OPERATOR_READER_PAGES;
  delete process.env.OPERATOR_READER_PAGES;
  let runtime;
  try { runtime = createRuntimeLoginFromEnv(env); } finally { if (saved !== undefined) process.env.OPERATOR_READER_PAGES = saved; }
  assert.ok(runtime);
  const live = runtime;
  const server = createGatewayServer(undefined, undefined, undefined, live.application);
  t.after(async () => { try { server.closeAllConnections(); server.close(); } finally { await live.close(); } });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const call = (path: string, as: string, body?: Record<string, string>) => fetch(base + path, {
    method: body ? "POST" : "GET", redirect: "manual",
    headers: { accept: "text/html", cookie: `__Host-studenthub_session=${sessions.get(as)}`, origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" },
    ...(body ? { body: new URLSearchParams(body).toString() } : {}),
  });
  return {
    call,
    /** The person's feed page: its lines (link and text, as the page escapes it) and the bell's label. */
    feed: async (as: string) => {
      const r = await call("/notifications", as);
      assert.equal(r.status, 200);
      const html = await r.text();
      const list = /<ol>([\s\S]*?)<\/ol>/.exec(html)?.[1];
      assert.ok(list !== undefined, "the page has the feed list");
      return {
        lines: [...list.matchAll(/<li class="profile-card"><a href="([^"]*)">([^<]*)<\/a>/g)].map((m) => ({ href: m[1]!, text: m[2]! })),
        bell: /<a class="nav-item" href="\/notifications" aria-label="([^"]*)">/.exec(html)?.[1],
      };
    },
  };
}

test("FEEDPR_ACCEPT_PAID an applied bank file reaches only the paid line's person, once; a preview and a failed row reach nobody", async (t) => {
  await drain();
  const paid = await person("paid-person"), failed = await person("paid-failed"), bystander = await person("paid-bystander");
  const transfer = await receivedTransfer("Sultan Co", "Avenues", [[paid, "1234.500"], [failed, "8.000"]]);
  const http = await gateway(t);

  const fileId = await submit(["SUCCESS", bankRef(), transfer.lines[0]!], ["FAIL", "Account closed", transfer.lines[1]!]);
  const reviewId = await preview(fileId);
  assert.equal(await drain(), 0, "a preview is rolled back: nothing to dispatch");
  assert.deepEqual((await http.feed(paid)).lines, [], "nothing after the preview");
  assert.equal((await bankResults().apply({ principalId: finance, actingAs: false }, fileId, reviewId)).kind, "applied", "finance applies what it reviewed");
  assert.deepEqual((await http.feed(paid)).lines, [], "nothing before the dispatcher runs");
  assert.equal(await drain(), 1, "the dispatcher writes one feed row, for the paid line only");
  assert.equal(await drain(), 0, "and nothing on a second run");

  await pool.query("UPDATE organizations SET name='Sultan Group' WHERE id=$1", [transfer.companyId]);
  const page = await http.feed(paid);
  assert.deepEqual(page.lines, [{ href: "/pay", text: "KWD 1,234.500 for Avenues, Sultan Group has been transferred to your bank account." }], "the line reads the company as it is now");
  assert.equal(page.bell, "Notifications (1 unread)");
  for (const other of [failed, finance, bystander]) {
    const otherPage = await http.feed(other);
    assert.deepEqual(otherPage.lines, [], "the failed row's person, finance and a bystander see nothing");
    assert.equal(otherPage.bell, "Notifications");
  }
  const before = await stored([paid, failed, finance, bystander]);
  await http.feed(paid);
  assert.deepEqual(await stored([paid, failed, finance, bystander]), before, "reading the page writes nothing");
});

test("FEEDPR_ACCEPT_RECRUIT an invitation reaches only the invited person; their acceptance reaches only the lead who invited them", async (t) => {
  await drain();
  const invited = await person("recruit-invited", [{ orgId: ROOT, role: "candidate", scope: "self" }]);
  const bystander = await person("recruit-bystander", [{ orgId: ROOT, role: "candidate", scope: "self" }]);
  const { orgId, owner, requestId } = await openRequest("Gulf Co", "Weekend cashier");
  const http = await gateway(t);

  const sent = await http.call(`/recruit/staff/requests/${requestId}/invitations`, lead, { personId: invited });
  assert.equal(sent.status, 303, "the lead invites the person through the staff form");
  const invitationId = (await pool.query<{ id: string }>("SELECT id FROM recruit_invitations WHERE request_id=$1 AND person_principal_id=$2", [requestId, invited])).rows[0]!.id;
  assert.deepEqual((await http.feed(invited)).lines, [], "nothing before the dispatcher runs");
  assert.equal(await drain(), 1, "the dispatcher writes one feed row");
  assert.equal(await drain(), 0, "and nothing on a second run");

  await pool.query("UPDATE organizations SET name='Gulf Group' WHERE id=$1", [orgId]);
  const invitedPage = await http.feed(invited);
  assert.deepEqual(invitedPage.lines, [{ href: "/recruit/invitations", text: "You&#39;re invited to apply for Weekend cashier at Gulf Group." }], "the line reads the company as it is now");
  assert.equal(invitedPage.bell, "Notifications (1 unread)");
  for (const other of [lead, owner, bystander]) assert.deepEqual((await http.feed(other)).lines, [], "the lead, the company owner and a bystander see nothing yet");

  const accepted = await http.call(`/recruit/invitations/${invitationId}/accept`, invited, {});
  assert.equal(accepted.status, 303, "the person accepts on their invitations page");
  assert.equal(await drain(), 1, "the dispatcher writes one feed row for the acceptance");
  const leadPage = await http.feed(lead);
  assert.deepEqual(leadPage.lines, [{ href: `/recruit/staff/requests/${requestId}/invitations`, text: "An invitation to Weekend cashier at Gulf Group was accepted." }], "the lead sees the acceptance, linked to the request");
  assert.equal(leadPage.bell, "Notifications (1 unread)");
  assert.deepEqual((await http.feed(invited)).lines.map((line) => line.text), ["You&#39;re invited to apply for Weekend cashier at Gulf Group."], "the person's own page is unchanged");
  for (const other of [owner, bystander]) {
    const page = await http.feed(other);
    assert.deepEqual(page.lines, [], "the company owner and a bystander still see nothing");
    assert.equal(page.bell, "Notifications");
  }
});

test("FEEDPR_ACCEPT_FOREIGN a feed row naming someone else's payment or invitation is neither shown nor counted", async (t) => {
  await drain();
  const owner = await person("foreign-owner", [{ orgId: ROOT, role: "candidate", scope: "self" }]);
  const reader = await person("foreign-reader", [{ orgId: ROOT, role: "candidate", scope: "self" }]);
  const transfer = await receivedTransfer("Coast Co", "Kout", [[owner, "5.000"]]);
  const fileId = await submit(["SUCCESS", bankRef(), transfer.lines[0]!]);
  assert.equal((await bankResults().apply({ principalId: finance, actingAs: false }, fileId, await preview(fileId))).kind, "applied");
  const { requestId } = await openRequest("Coast Co", "Night stocker");
  const http = await gateway(t);
  assert.equal((await http.call(`/recruit/staff/requests/${requestId}/invitations`, lead, { personId: owner })).status, 303);
  assert.equal(await drain(), 2);
  const confirmation = (await pool.query<{ id: string }>("SELECT id::text FROM bank_result_confirmations WHERE line_id=$1", [transfer.lines[0]])).rows[0]!.id;
  const event = (await pool.query<{ id: string }>("SELECT id::text FROM recruit_outbox WHERE request_id=$1", [requestId])).rows[0]!.id;
  // Rows a faulty writer could leave in the reader's feed, pointing at the owner's payment and invitation.
  for (const [kind, subject] of [["pay.transfer_paid", `bank_confirmation:${confirmation}`], ["recruit.invitation.sent", `recruit_outbox:${event}`]]) {
    await pool.query("INSERT INTO notifications(recipient_principal_id,kind,subject_reference,parameters,dedupe_key) VALUES($1,$2,$3,'{}'::jsonb,$4)", [reader, kind, subject, randomUUID()]);
  }
  const page = await http.feed(reader);
  assert.deepEqual(page.lines, [], "the reader sees neither line");
  assert.equal(page.bell, "Notifications", "and neither is counted");
  const ownerPage = await http.feed(owner);
  assert.deepEqual(ownerPage.lines.map((line) => line.text).sort(), [
    "KWD 5.000 for Kout, Coast Co has been transferred to your bank account.",
    "You&#39;re invited to apply for Night stocker at Coast Co.",
  ]);
  assert.equal(ownerPage.bell, "Notifications (2 unread)");
});
