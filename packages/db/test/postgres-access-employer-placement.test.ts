import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, runMigrations } from "@studenthub/db";
import { PostgresEmployerPlacementStore } from "@studenthub/db/access";

// Decision SHU-200 (B3): the employer view shows civil ID images only for people who work for the request's company
// now. Placement comes from Work assignments only (imported ones included), never from a recruit card's stage; it
// ends the day after the assignment's end date in Kuwait, with no grace period.

const URL = process.env.DATABASE_URL ?? "";
let pool: pg.Pool, authz: PostgresAuthzStore, placement: PostgresEmployerPlacementStore;
const run = randomUUID().slice(0, 8);

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  pool = new pg.Pool({ connectionString: URL });
  await runMigrations(pool);
  authz = new PostgresAuthzStore(pool);
  placement = new PostgresEmployerPlacementStore({ pool });
});
after(async () => { await placement.close(); await pool.end(); });

async function principal(name: string) {
  const id = `epl-${run}-${name}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid` }));
  return id;
}
async function company(name: string) {
  const orgId = `epl-${run}-${name}`, stores = [randomUUID(), randomUUID()];
  await authz.upsertOrganization(createOrganization({ id: orgId, name }));
  for (const id of stores) await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,'Mall',$3,$3)", [id, orgId, "a".repeat(64)]);
  return { orgId, stores };
}
async function request(orgId: string, storeId: string | null) {
  const id = randomUUID();
  // A request with no store exists only as an imported legacy request.
  await pool.query(`INSERT INTO recruit_requests(id,org_id,store_id,position_title,description,compensation_text,position_type,headcount,status,legacy_request_uuid,legacy_digest)
    VALUES($1,$2,$3,'Seller','d','3 KWD an hour','part_time',1,'open',$4,$5)`, [id, orgId, storeId, storeId ? null : randomUUID(), storeId ? null : "f".repeat(64)]);
  return id;
}
// Dates relative to today in Kuwait; an end of null is open.
async function assign(person: string, orgId: string, storeId: string, start: number, end: number | null, creator: string | null) {
  await pool.query(`INSERT INTO work_assignments(id,person_principal_id,org_id,store_id,contract_resolution,start_date,end_date,source,created_by,legacy_ref,legacy_digest)
    SELECT $1,$2,$3,$4,'{}',t.d + $5::int,CASE WHEN $6::int IS NULL THEN NULL ELSE t.d + $6::int END,$7,$8,$9,CASE WHEN $9::text IS NULL THEN NULL ELSE repeat('e',64) END
      FROM (SELECT (clock_timestamp() AT TIME ZONE 'Asia/Kuwait')::date AS d) t`,
  [randomUUID(), person, orgId, storeId, start, end, creator ? "staff" : "import", creator, creator ? null : `epl-${run}-${person.slice(-12)}`]);
}

test("EMPLOYER_PLACEMENT civil ID sight follows a current Work assignment at the request's company, imported ones too, and ends with it", async () => {
  const staff = await principal("staff");
  const acme = await company("acme"), other = await company("other");
  const companyWide = await request(acme.orgId, null), atStore = await request(acme.orgId, acme.stores[0]!);
  const people = Object.fromEntries(await Promise.all(["open", "imported", "endsToday", "endedYesterday", "startsLater", "elsewhere", "otherStore", "none"]
    .map(async (name) => [name, await principal(name)] as const)));
  await assign(people.open!, acme.orgId, acme.stores[0]!, -30, null, staff);
  await assign(people.imported!, acme.orgId, acme.stores[0]!, -400, null, null);
  await assign(people.endsToday!, acme.orgId, acme.stores[0]!, -30, 0, staff);
  await assign(people.endedYesterday!, acme.orgId, acme.stores[0]!, -30, -1, staff);
  await assign(people.startsLater!, acme.orgId, acme.stores[0]!, 7, null, staff);
  await assign(people.elsewhere!, other.orgId, other.stores[0]!, -30, null, staff);
  await assign(people.otherStore!, acme.orgId, acme.stores[1]!, -30, null, staff);
  const seen: Record<string, [boolean, boolean]> = {};
  for (const [name, id] of Object.entries(people)) seen[name] = [await placement.placedThrough(id, companyWide), await placement.placedThrough(id, atStore)];
  assert.deepEqual(seen, {
    open: [true, true], imported: [true, true], endsToday: [true, true], endedYesterday: [false, false], startsLater: [true, true],
    elsewhere: [false, false], otherStore: [true, false], none: [false, false],
  }, "a company-wide request counts any of the company's stores, a store request only its own; an ended assignment never counts");
  assert.equal(await placement.placedThrough(people.open!, randomUUID()), false, "an unknown request places nobody");
});
