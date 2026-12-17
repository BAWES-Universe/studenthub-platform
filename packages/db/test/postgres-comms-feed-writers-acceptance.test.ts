import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { createOrganization, createPrincipal, type Role } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { PostgresPlacementFeedStore, PostgresTransferInitiatedFeedStore } from "@studenthub/db/comms";
import { PostgresWorkPlacementStore } from "@studenthub/db/work";
import { DEFAULT_OPERATOR_ORG_IDS } from "@studenthub/organizations";
import { PlacementService } from "../../work/src/index.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for U-04 (`/notifications`) fed by two lanes' real writers: a staff placement through
// PlacementService and the placement feed dispatcher, and a transfer marked payment received (the pay lane's lifecycle
// history and status change, in one transaction) through the transfer-initiated feed dispatcher. The person reads the
// result on their own page through the real gateway (createGatewayServer over createRuntimeLoginFromEnv). It is not
// release verification: the row stays "built" until the separate release check signs it off.
//
// The suite runs in a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server, proven
// new and empty, migrated, used by every fixture write, both dispatchers, the login store and the gateway, and dropped
// afterwards. Each journey drains both dispatchers before it starts and makes its own people, companies and stores, so
// each journey also passes alone.

const URL = process.env.DATABASE_URL ?? "";
const OPERATOR = DEFAULT_OPERATOR_ORG_IDS[0]!;
const ORIGIN = "https://studenthub-feed-writers.test.invalid";
const KEY = Buffer.alloc(32, 37).toString("base64");
const TAG = `fw${randomUUID().slice(0, 6)}`;
const REF = "a".repeat(64);

let db: IsolatedImportDatabase | undefined;
/** Teardown steps, each registered the moment its resource exists; run last-first, every one even if another fails. */
const cleanups: (() => Promise<unknown>)[] = [];
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore;
let placements: PlacementService, placementFeed: PostgresPlacementFeedStore, transferFeed: PostgresTransferInitiatedFeedStore;
const sessions = new Map<string, string>();
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  // FEED_WRITERS_RUN names this run's database (the mutation harness sets a fresh one per child, so it can find and drop
  // exactly that child's database after a timeout); by itself the suite uses "writers".
  const label = process.env.FEED_WRITERS_RUN ?? "writers";
  if (!/^[a-z0-9]{1,12}$/.test(label)) throw Error("FEED_WRITERS_RUN must be 1 to 12 lower-case letters or digits");
  db = await isolatedImportDatabase(URL, label, (drop) => { cleanups.push(drop); }, "feed_writers_acceptance_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  const loginStore = logins;
  cleanups.push(async () => loginStore.close?.());
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM principals) AS p, (SELECT count(*)::int FROM notifications) AS n, (SELECT count(*)::int FROM work_assignments) AS a, (SELECT count(*)::int FROM pay_transfers) AS t")).rows,
    [{ p: 0, n: 0, a: 0, t: 0 }], "the suite's own database starts with no person, notification, placement or transfer");
  await authz.upsertOrganization(createOrganization({ id: OPERATOR, name: "StudentHub" }));
  placementFeed = new PostgresPlacementFeedStore({ pool });
  transferFeed = new PostgresTransferInitiatedFeedStore({ pool });
  placements = new PlacementService({ store: new PostgresWorkPlacementStore(pool), grants: authz, newId: () => randomUUID(), now: () => new Date("2026-11-15T08:00:00Z") });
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
/** A company under the operator, with one store per name given. */
async function company(name: string, ...stores: string[]) {
  const id = `${TAG}-co-${randomUUID()}`;
  await authz.upsertOrganization(createOrganization({ id, name, parentOrgId: OPERATOR }));
  const ids: string[] = [];
  for (const store of stores) {
    const storeId = randomUUID();
    await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,$3,$4,$4)", [storeId, id, store, REF]);
    ids.push(storeId);
  }
  return { id, stores: ids };
}
/** An active hourly contract for the person at the store, so a placement there is allowed. */
async function contract(who: string, companyId: string, store: string) {
  const currency = randomUUID();
  await pool.query("INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,status,created_by_ref,updated_by_ref,created_at,updated_at) VALUES($1,'currency',$2,$2,'active',$3,$3,now(),now())", [currency, `kwd-${currency}`, REF]);
  await pool.query(`INSERT INTO pay_contracts(id,candidate_principal_id,company_org_id,store_id,pay_model,start_date,currency_id,transfer_cost,auto_generate,status,candidate_hourly_rate,company_hourly_rate,created_at,updated_at)
    VALUES($1,$2,$3,$4,'hourly','2026-01-01',$5,0,false,'active',1,2,clock_timestamp(),clock_timestamp())`, [randomUUID(), who, companyId, store, currency]);
}
async function drain() {
  let total = 0;
  for (let n; (n = await placementFeed.dispatch(1000, new Date()) + await transferFeed.dispatch(1000, new Date())) > 0;) total += n;
  return total;
}
/** A draft transfer at the company, with one line per [person, store, total]. */
async function transfer(companyId: string, lines: [string, string, string][]) {
  const id = randomUUID();
  await pool.query("INSERT INTO pay_transfers(id,company_id,period_start,period_end,currency_code) VALUES($1,$2,'2026-10-01','2026-10-31','KWD')", [id, companyId]);
  const lineIds: string[] = [];
  for (const [who, store, total] of lines) {
    const lineId = `${TAG}-line-${randomUUID()}`;
    await pool.query("INSERT INTO pay_transfer_lines(id,transfer_id,person_id,store_id,currency_code,candidate_total,company_total,note,calculation) VALUES($1,$2,$3,$4,'KWD',$5,'99.000','synthetic','{}')", [lineId, id, who, store, total]);
    lineIds.push(lineId);
  }
  return { id, lines: lineIds };
}
/** One lifecycle step as the pay lane's adapter records it: the history row and the status change, in one transaction. */
async function step(transferId: string, actor: string, action: string, from: string, to: string, at: Date) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("INSERT INTO pay_transfer_lifecycle_history(transfer_id,actor_id,action,from_status,to_status,deleted,occurred_at,source_version) SELECT id,$2,$3,$4,$5,false,$6,version FROM pay_transfers WHERE id=$1", [transferId, actor, action, from, to, at]);
    await c.query("UPDATE pay_transfers SET status=$2,version=version+1,payment_received_on=CASE WHEN $3 THEN ($4::timestamptz AT TIME ZONE 'Asia/Kuwait')::date ELSE payment_received_on END WHERE id=$1", [transferId, to, action === "payment_received", at]);
    await c.query("COMMIT");
  } catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
}
/** Every feed row of these people, whole, in a fixed order. */
async function stored(people: string[]): Promise<string[]> {
  return (await pool.query<{ r: string }>("SELECT n::text AS r FROM notifications n WHERE recipient_principal_id=ANY($1::text[]) ORDER BY recipient_principal_id,created_at,id", [people])).rows.map((x) => x.r);
}

async function gateway(t: TestContext) {
  const runtime = createRuntimeLoginFromEnv({
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/notifications`, SAFE_WRITE_SIGNING_KEY: KEY,
  });
  assert.ok(runtime);
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  t.after(async () => { try { server.closeAllConnections(); server.close(); } finally { await runtime.close(); } });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  return {
    /** The person's feed page: its lines (link and text) and the bell's label. */
    feed: async (as: string) => {
      const r = await fetch(`${base}/notifications`, { headers: { accept: "text/html", cookie: `__Host-studenthub_session=${sessions.get(as)}` } });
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

test("FEEDW_ACCEPT_PLACEMENT a staff placement reaches only the placed person's page, once, with the store as it is now", async (t) => {
  await drain();
  const { id: companyId, stores: [store] } = await company("Sultan Co", "Avenues");
  const staff = await person("placement-staff", [{ orgId: OPERATOR, role: "staff", scope: "subtree" }]);
  const placed = await person("placement-person"), bystander = await person("placement-bystander");
  await contract(placed, companyId, store!);
  const http = await gateway(t);
  assert.deepEqual((await http.feed(placed)).lines, [], "nothing before the placement");

  const out = await placements.place(staff, { personId: placed, storeId: store!, startDate: "2026-11-20" });
  assert.equal(out.kind, "placed");
  assert.deepEqual((await http.feed(placed)).lines, [], "nothing before the dispatcher runs");
  assert.equal(await drain(), 1, "the dispatcher writes one feed row");
  assert.equal(await drain(), 0, "and nothing on a second run");

  const page = await http.feed(placed);
  assert.deepEqual(page.lines, [{ href: "/work", text: "You were placed at Avenues, Sultan Co, starting 2026-11-20." }]);
  assert.equal(page.bell, "Notifications (1 unread)");
  for (const other of [staff, bystander]) assert.deepEqual((await http.feed(other)).lines, [], "staff and a bystander see nothing");

  await pool.query("UPDATE organization_stores SET name='Avenues Mall' WHERE id=$1", [store]);
  const before = await stored([placed, staff, bystander]);
  assert.deepEqual((await http.feed(placed)).lines, [{ href: "/work", text: "You were placed at Avenues Mall, Sultan Co, starting 2026-11-20." }], "the line reads the store as it is now");
  assert.deepEqual(await stored([placed, staff, bystander]), before, "reading the page writes nothing");
});

test("FEEDW_ACCEPT_TRANSFER a received transfer reaches each line's person once; a locked one reaches nobody", async (t) => {
  await drain();
  const { id: companyId, stores: [avenues, marina] } = await company("Gulf Co", "Avenues", "Marina");
  const staff = await person("transfer-staff", [{ orgId: OPERATOR, role: "staff", scope: "subtree" }]);
  const first = await person("transfer-first"), second = await person("transfer-second"), waiting = await person("transfer-waiting");
  const received = await transfer(companyId, [[first, avenues!, "12.500"], [first, marina!, "1250.000"], [second, marina!, "3.000"]]);
  const locked = await transfer(companyId, [[waiting, avenues!, "7.000"]]);
  const http = await gateway(t);

  await step(received.id, staff, "lock", "draft", "locked", new Date("2026-11-19T08:00:00Z"));
  await step(locked.id, staff, "lock", "draft", "locked", new Date("2026-11-19T08:00:00Z"));
  assert.equal(await drain(), 0, "a locked transfer is not yet initiated");
  await step(received.id, staff, "payment_received", "locked", "distributing", new Date("2026-11-20T09:30:00Z"));
  assert.equal(await drain(), 3, "one feed row for each line");
  assert.equal(await drain(), 0, "and nothing on a second run");

  const firstPage = await http.feed(first);
  assert.deepEqual(firstPage.lines.map((line) => line.text).sort(), [
    "New transfer initiated: KWD 1,250.000 for Marina, Gulf Co.",
    "New transfer initiated: KWD 12.500 for Avenues, Gulf Co.",
  ]);
  assert.ok(firstPage.lines.every((line) => line.href === "/pay"), "each line opens the person's pay history");
  assert.equal(firstPage.bell, "Notifications (2 unread)");
  assert.deepEqual((await http.feed(second)).lines, [{ href: "/pay", text: "New transfer initiated: KWD 3.000 for Marina, Gulf Co." }]);
  for (const other of [waiting, staff]) {
    const page = await http.feed(other);
    assert.deepEqual(page.lines, [], "the locked transfer's person and the staff member see nothing");
    assert.equal(page.bell, "Notifications");
  }
});

test("FEEDW_ACCEPT_FOREIGN a feed row naming someone else's placement or line is neither shown nor counted", async (t) => {
  await drain();
  const { id: companyId, stores: [store] } = await company("Coast Co", "Kout");
  const staff = await person("foreign-staff", [{ orgId: OPERATOR, role: "staff", scope: "subtree" }]);
  const owner = await person("foreign-owner"), reader = await person("foreign-reader");
  await contract(owner, companyId, store!);
  const out = await placements.place(staff, { personId: owner, storeId: store!, startDate: "2026-11-21" });
  assert.equal(out.kind, "placed");
  const pay = await transfer(companyId, [[owner, store!, "5.000"]]);
  await step(pay.id, staff, "lock", "draft", "locked", new Date("2026-11-19T08:00:00Z"));
  await step(pay.id, staff, "payment_received", "locked", "distributing", new Date("2026-11-20T09:30:00Z"));
  assert.equal(await drain(), 2);
  const assignment = out.kind === "placed" ? out.assignment.id : "";
  // Rows a faulty writer could leave in the reader's feed, pointing at the owner's placement and line.
  for (const [kind, subject] of [["work.assigned", `work_assignment:${assignment}`], ["pay.transfer_initiated", `pay_line:${pay.lines[0]}`]]) {
    await pool.query("INSERT INTO notifications(recipient_principal_id,kind,subject_reference,parameters,dedupe_key) VALUES($1,$2,$3,'{}'::jsonb,$4)", [reader, kind, subject, randomUUID()]);
  }
  const http = await gateway(t);
  const page = await http.feed(reader);
  assert.deepEqual(page.lines, [], "the reader sees neither line");
  assert.equal(page.bell, "Notifications", "and neither is counted");
  const ownerPage = await http.feed(owner);
  assert.deepEqual(ownerPage.lines.map((line) => line.text).sort(), [
    "New transfer initiated: KWD 5.000 for Kout, Coast Co.",
    "You were placed at Kout, Coast Co, starting 2026-11-21.",
  ]);
  assert.equal(ownerPage.bell, "Notifications (2 unread)");
});
