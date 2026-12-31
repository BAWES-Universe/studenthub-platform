import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, runMigrations } from "@studenthub/db";
import { PostgresCampaignsStore } from "@studenthub/db/reports";

const URL = process.env.DATABASE_URL ?? "";
let pool: pg.Pool, authz: PostgresAuthzStore, store: PostgresCampaignsStore, staff: string;
const AT = new Date("2026-11-23T09:00:00Z");

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  store = new PostgresCampaignsStore({ pool });
  staff = `camp-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id: staff, pbuuids: [], email: `${staff}@example.invalid` }));
});
after(async () => { await store.close(); await pool.end(); });

interface Vals { utmSource: string; utmMedium: string; utmCampaign: string; utmContent: string | null; utmTerm: string | null; investment: string }
const vals = (over: Partial<Vals> = {}): Vals =>
  ({ utmSource: "news", utmMedium: "email", utmCampaign: `c-${randomUUID().slice(0, 8)}`, utmContent: null, utmTerm: null, investment: "0", ...over });
async function click(id: string, day: string, clicks: number): Promise<void> {
  await pool.query("INSERT INTO marketing_campaign_clicks(campaign_id, day, clicks) VALUES($1,$2,$3)", [id, day, clicks]);
}

test("REPORTS_CAMPAIGNS create then list: recent clicks are the window, total is all time, optionals are null", async () => {
  const v = vals({ investment: "12.500" });
  const made = await store.create(v, staff, AT);
  assert.ok("id" in made);
  await click(made.id, "2026-11-20", 3); // inside 30 days of 2026-11-23
  await click(made.id, "2026-10-01", 7); // older than 30 days
  const row = (await store.list("2026-11-23", 30)).find(r => r.id === made.id);
  assert.deepEqual(row, { id: made.id, utmSource: "news", utmMedium: "email", utmCampaign: v.utmCampaign, utmContent: null, utmTerm: null, investment: "12.500", retired: false, clicks: { recent: 3, total: 10 } });
});

test("REPORTS_CAMPAIGNS one live campaign per set of UTM values, nulls counting as equal; a retired set can be used again", async () => {
  const v = vals();
  const first = await store.create(v, staff, AT);
  assert.ok("id" in first);
  assert.deepEqual(await store.create(v, staff, AT), { refused: "duplicate" }, "same UTM values, empty content and term, is the same campaign");
  assert.deepEqual(await store.create(vals({ utmCampaign: v.utmCampaign, utmContent: "x" }), staff, AT) && "id", "id", "a different content is a different campaign");
  assert.equal(await store.retire(first.id, AT), true);
  const again = await store.create(v, staff, AT);
  assert.ok("id" in again, "once retired, those UTM values are free again");
  assert.notEqual(again.id, first.id);
});

test("REPORTS_CAMPAIGNS update: unknown id, a retired campaign, a clash with another live one, else it changes", async () => {
  assert.deepEqual(await store.update("not-a-uuid", vals(), AT), { refused: "unknown" });
  assert.deepEqual(await store.update(randomUUID(), vals(), AT), { refused: "unknown" });
  const a = await store.create(vals(), staff, AT), b = await store.create(vals(), staff, AT);
  assert.ok("id" in a && "id" in b);
  const bRow = (await store.list("2026-11-23", 30)).find(r => r.id === b.id)!;
  assert.deepEqual(await store.update(a.id, vals({ utmSource: bRow.utmSource ?? "", utmMedium: bRow.utmMedium ?? "", utmCampaign: bRow.utmCampaign ?? "" }), AT), { refused: "duplicate" });
  assert.equal(await store.update(a.id, vals({ utmCampaign: a.id.slice(0, 8), investment: "9.000" }), AT), true);
  const changed = (await store.list("2026-11-23", 30)).find(r => r.id === a.id)!;
  assert.equal(changed.investment, "9.000");
  await store.retire(a.id, AT);
  assert.deepEqual(await store.update(a.id, vals(), AT), { refused: "retired" });
});

test("REPORTS_CAMPAIGNS retire: unknown id, once only, and the clicks keep their campaign", async () => {
  assert.deepEqual(await store.retire("not-a-uuid", AT), { refused: "unknown" });
  const c = await store.create(vals(), staff, AT);
  assert.ok("id" in c);
  await click(c.id, "2026-11-22", 4);
  assert.equal(await store.retire(c.id, AT), true);
  assert.deepEqual(await store.retire(c.id, AT), { refused: "retired" });
  const row = (await store.list("2026-11-23", 30)).find(r => r.id === c.id)!;
  assert.equal(row.retired, true);
  assert.equal(row.clicks.total, 4, "retiring keeps the clicks already counted");
});

test("REPORTS_CAMPAIGNS list puts retired campaigns last", async () => {
  const tag = randomUUID().slice(0, 8);
  const live = await store.create(vals({ utmCampaign: `zzz-live-${tag}` }), staff, AT), dead = await store.create(vals({ utmCampaign: `aaa-dead-${tag}` }), staff, AT);
  assert.ok("id" in live && "id" in dead);
  await store.retire(dead.id, AT);
  const rows = await store.list("2026-11-23", 30);
  const iLive = rows.findIndex(r => r.id === live.id), iDead = rows.findIndex(r => r.id === dead.id);
  assert.ok(iLive < iDead, "a live campaign sorts before a retired one even when its name sorts later");
});

test("REPORTS_CAMPAIGNS update racing another writer for the same UTM values is refused as duplicate, not an error", async () => {
  const a = await store.create(vals(), staff, AT), b = await store.create(vals(), staff, AT);
  assert.ok("id" in a && "id" in b);
  const target = vals({ utmCampaign: `race-${randomUUID().slice(0, 8)}` });
  const other = await pool.connect();
  try {
    // Another writer takes the values first and has not committed, so the store's pre-check cannot see it.
    await other.query("BEGIN");
    await other.query("UPDATE marketing_campaigns SET utm_campaign = $2 WHERE id = $1", [a.id, target.utmCampaign]);
    const racing = store.update(b.id, target, AT);
    await new Promise(r => setTimeout(r, 200));
    await other.query("COMMIT");
    assert.deepEqual(await racing, { refused: "duplicate" });
  } finally { other.release(); }
});

test("REPORTS_CAMPAIGNS removing the creator works on live and retired campaigns; the creator cannot be swapped", async () => {
  const creator = `camp-gone-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id: creator, pbuuids: [], email: `${creator}@example.invalid` }));
  const live = await store.create(vals(), creator, AT), retired = await store.create(vals(), creator, AT);
  assert.ok("id" in live && "id" in retired);
  assert.equal(await store.retire(retired.id, AT), true);
  await assert.rejects(pool.query("UPDATE marketing_campaigns SET created_by_principal_id = $2 WHERE id = $1", [live.id, staff]), /creator cannot change/);
  await pool.query("DELETE FROM principals WHERE id = $1", [creator]);
  const rows = (await pool.query("SELECT id, created_by_principal_id, retired_at IS NOT NULL AS retired FROM marketing_campaigns WHERE id = ANY($1::uuid[]) ORDER BY retired", [[live.id, retired.id]])).rows;
  assert.deepEqual(rows, [{ id: live.id, created_by_principal_id: null, retired: false }, { id: retired.id, created_by_principal_id: null, retired: true }]);
  await assert.rejects(pool.query("UPDATE marketing_campaigns SET investment = 1 WHERE id = $1", [retired.id]), /retired campaign cannot change/, "anything else on a retired campaign is still refused");
});

test("REPORTS_CAMPAIGNS clicks after the as-of day are not counted", async () => {
  const c = await store.create(vals(), staff, AT);
  assert.ok("id" in c);
  await click(c.id, "2026-11-23", 2); await click(c.id, "2026-11-24", 5);
  const row = (await store.list("2026-11-23", 30)).find(r => r.id === c.id)!;
  assert.deepEqual(row.clicks, { recent: 2, total: 2 });
});

test("REPORTS_CAMPAIGNS a click finds its campaign by own id, legacy id or live UTM values, and none is lost when they arrive together", async () => {
  const v = vals({ utmContent: "story" }), day = "2026-11-23";
  const made = { id: randomUUID() }, legacy = `utm_${randomUUID()}`;
  // As the import would write it: which legacy campaign it is can only be set when it is created.
  await pool.query(`INSERT INTO marketing_campaigns(id, utm_source, utm_medium, utm_campaign, utm_content, utm_term, investment, legacy_utm_uuid, created_by_principal_id, created_at, updated_at)
    VALUES ($1, $2, $3, $4, $5, $6, 0, $7, $8, $9, $9)`, [made.id, v.utmSource, v.utmMedium, v.utmCampaign, v.utmContent, v.utmTerm, legacy, staff, AT]);
  const { investment: _none, ...values } = v;
  const total = async (id: string) => (await store.list(day, 30)).find(r => r.id === id)!.clicks;
  // Clicks arriving together, under a cap that admits all of them (the cap's own test drops the excess).
  const wide = new PostgresCampaignsStore({ pool, clicksInFlightMax: 16 });
  assert.deepEqual(await Promise.all(Array.from({ length: 12 }, (_, i) => wide.click(i % 3 === 0 ? { id: made.id } : i % 3 === 1 ? { id: legacy } : { values }, day))), Array(12).fill(true));
  assert.deepEqual(await total(made.id), { recent: 12, total: 12 });
  for (const link of [{ id: randomUUID() }, { id: "utm_unknown" }, { values: { ...values, utmContent: null } }]) assert.equal(await store.click(link, day), false);
  assert.deepEqual(await total(made.id), { recent: 12, total: 12 });
  // Retired: links already sent out by id still count; the UTM values now belong to whichever campaign is live.
  assert.equal(await store.retire(made.id, AT), true);
  assert.equal(await store.click({ values }, day), false);
  assert.equal(await store.click({ id: legacy }, day), true);
  const again = await store.create(v, staff, AT);
  assert.ok("id" in again);
  assert.equal(await store.click({ values }, "2026-11-24"), true);
  assert.deepEqual([await total(made.id), (await store.list("2026-11-24", 30)).find(r => r.id === again.id)!.clicks], [{ recent: 13, total: 13 }, { recent: 1, total: 1 }]);
});

test("REPORTS_CAMPAIGNS a click held up in the database is ended by its own deadline, writes nothing and gives the session back", { timeout: 15_000 }, async () => {
  const made = await store.create(vals(), staff, AT);
  assert.ok("id" in made);
  // One session only, so the session the cancelled click used is the one checked and reused afterwards.
  const single = new pg.Pool({ connectionString: URL, max: 1 });
  const day = "2026-11-23", bounded = new PostgresCampaignsStore({ pool: single, clickTimeoutMs: 200 });
  assert.throws(() => new PostgresCampaignsStore({ pool, clickTimeoutMs: 0 }), /invalid_click_timeout/);
  assert.equal(await bounded.click({ id: made.id }, day), true, "fixture: one click");
  // Another session holds the day's row, so the next click's upsert waits on its lock.
  const holder = await pool.connect();
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT 1 FROM marketing_campaign_clicks WHERE campaign_id = $1 AND day = $2 FOR UPDATE", [made.id, day]);
    const started = Date.now();
    await assert.rejects(bounded.click({ id: made.id }, day), (error: { code?: string }) => error.code === "57014", "the statement is cancelled at its deadline");
    const took = Date.now() - started;
    assert.ok(took >= 150 && took < 2_000, `ended near its deadline (${took} ms)`);
  } finally { await holder.query("ROLLBACK"); holder.release(); }
  const clicks = (await store.list(day, 30)).find(r => r.id === made.id)!.clicks;
  assert.deepEqual(clicks, { recent: 1, total: 1 }, "the cancelled click wrote nothing and was not retried");
  // The session went back to the pool clean: no transaction left open, no timeout left set.
  try {
    const idle = await single.connect();
    try {
      assert.deepEqual((await idle.query("SELECT current_setting('statement_timeout') AS t, txid_current_if_assigned() AS x")).rows[0], { t: "0", x: null });
    } finally { idle.release(); }
    assert.equal(await bounded.click({ id: made.id }, day), true, "the next click counts");
  } finally { await single.end(); }
});

test("REPORTS_CAMPAIGNS while the database is slow, clicks past the cap are dropped before they ask the shared pool for a session", { timeout: 15_000 }, async () => {
  const made = await store.create(vals(), staff, AT);
  assert.ok("id" in made);
  const day = "2026-11-23";
  assert.throws(() => new PostgresCampaignsStore({ pool, clicksInFlightMax: 0 }), /invalid_clicks_in_flight_max/);
  // A pool of one session, as a busy shared pool looks: a staff query holds its only session.
  const shared = new pg.Pool({ connectionString: URL, max: 1 });
  const capped = new PostgresCampaignsStore({ pool: shared, clicksInFlightMax: 2 });
  const staffQuery = await shared.connect();
  let held = true;
  try {
    const waiting: Promise<boolean>[] = [capped.click({ id: made.id }, day), capped.click({ id: made.id }, day)];
    const started = Date.now();
    const extra = Array.from({ length: 5 }, () => capped.click({ id: made.id }, day));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const dropped = await Promise.race([Promise.all(extra), new Promise<"waiting">(r => { timer = setTimeout(() => r("waiting"), 1_000); })]);
    clearTimeout(timer);
    assert.deepEqual(dropped, Array(5).fill(false), "past the cap: dropped, not waiting for a session");
    assert.ok(Date.now() - started < 200, "at once, without waiting for a session");
    assert.equal(shared.waitingCount, 2, "only the capped clicks wait for the pool");
    // A staff query asked for now waits behind at most the cap, not behind every click.
    staffQuery.release(); held = false;
    assert.deepEqual(await Promise.all(waiting), [true, true], "the capped clicks count once the session is free");
    await Promise.allSettled(extra);
    assert.equal(await capped.click({ id: made.id }, day), true, "and the cap is free again");
    assert.deepEqual((await store.list(day, 30)).find(r => r.id === made.id)!.clicks, { recent: 3, total: 3 });
  } finally { if (held) staffQuery.release(); await shared.end(); }
});
