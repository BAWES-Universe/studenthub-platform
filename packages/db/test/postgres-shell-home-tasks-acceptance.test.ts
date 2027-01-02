import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { createOrganization, createPrincipal, type Role } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row U-01: what is waiting for a person on their home page (/workspace). It is
// not release verification: the row stays "built" until the separate release check signs it off. The real gateway and its
// real stores run over a database of its own. The wording, the clock's edges, photos and failures of one part are covered
// in apps/gateway/test/candidate-tasks.test.ts.

const BASE_URL = process.env.DATABASE_URL ?? "", ORIGIN = "https://studenthub.test.invalid", ROOT = "root", COMPANY = "tasks-company";
const PEOPLE = { sara: "candidate", omar: "candidate", fresh: "candidate", staff: "staff", nobody: null } as const satisfies Record<string, Role | null>;
type Person = keyof typeof PEOPLE;
const sessions = {} as Record<Person, string>, id = (person: Person) => `tasks-${person}`;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined, logins: PostgresLoginStore | undefined;
let stop: (() => Promise<void>) | undefined, base = "", interviewId = "";

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  db = await isolatedImportDatabase(BASE_URL, "tasks", (drop) => { dropDb = drop; }, "tasks_acceptance_");
  const pool = db.pool, authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  await authz.upsertOrganization(createOrganization({ id: COMPANY, name: "Sample Cafe & Sons", parentOrgId: ROOT }));
  for (const [person, role] of Object.entries(PEOPLE) as [Person, Role | null][]) {
    await authz.registerPrincipal(createPrincipal({ id: id(person), pbuuids: [], displayName: person, email: `${id(person)}@example.invalid` }));
    if (role) await authz.grantMany(id(person), [{ orgId: ROOT, role, scope: role === "staff" ? "subtree" : "self" }]);
    sessions[person] = token(); await logins.sessions.put({ id: sessions[person], personId: id(person) });
  }
  const storeId = randomUUID();
  await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES ($1,$2,'Avenues',$3,$3)", [storeId, COMPANY, "a".repeat(64)]);
  const request = async (title: string) => { const requestId = randomUUID(); await pool.query(`INSERT INTO recruit_requests(id,org_id,store_id,position_title,description,compensation_text,position_type,headcount,status)
    VALUES($1,$2,$3,$4,'d','3 KWD an hour','part_time',1,'open')`, [requestId, COMPANY, storeId, title]); return requestId; };
  const barista = await request("Barista"), cashier = await request("Cashier");
  // Sara: an invitation to answer, one already declined, an interview ahead, a placement and nothing on her record yet.
  // Omar: placed, with his bank details and Civil ID in order. Fresh: a candidate with neither work nor a Civil ID.
  await pool.query("INSERT INTO recruit_invitations(id,request_id,person_principal_id,status,answered_at) VALUES($1,$2,$3,'sent',NULL),($4,$5,$3,'declined',now())", [randomUUID(), cashier, id("sara"), randomUUID(), barista]);
  const card = randomUUID(); interviewId = randomUUID();
  await pool.query("INSERT INTO recruit_pipeline_cards(id, request_id, person_principal_id, stage) VALUES($1, $2, $3, 'interviewing')", [card, barista, id("sara")]);
  await pool.query("INSERT INTO recruit_interviews(id, card_id, scheduled_at, duration_minutes, mode) VALUES ($1, $2, now() + interval '2 days', 45, 'phone')", [interviewId, card]);
  for (const person of ["sara", "omar"] as const) await pool.query(`INSERT INTO work_assignments(id,person_principal_id,org_id,store_id,contract_resolution,start_date,end_date,source,created_by)
    VALUES($1,$2,$3,$4,'{}',current_date - 30,NULL,'staff',$5)`, [randomUUID(), id(person), COMPANY, storeId, id("staff")]);
  const bank = randomUUID();
  await pool.query(`INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,status,created_by_ref,updated_by_ref,created_at,updated_at)
    VALUES($1,'bank','Sample Bank','sample bank','active',$2,$2,now(),now())`, [bank, "a".repeat(64)]);
  await pool.query("INSERT INTO candidate_bank_details (principal_id, bank_id, iban, beneficiary_name) VALUES ($1, $2, 'GB82WEST12345698765432', 'Omar Sample')", [id("omar"), bank]);

  // The Civil ID key is read from the process, not from the settings passed in.
  const heldKey = process.env.CIVIL_ID_ENCRYPTION_KEY; process.env.CIVIL_ID_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  let runtime: NonNullable<ReturnType<typeof createRuntimeLoginFromEnv>>;
  try { runtime = createRuntimeLoginFromEnv({
    DATABASE_URL: db.own(db.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize", OIDC_TOKEN_URL: "https://identity.test.invalid/token",
    OIDC_JWKS_URL: "https://identity.test.invalid/jwks", LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`, SAFE_WRITE_SIGNING_KEY: randomBytes(32).toString("base64"), WORK_LANE_ENABLED: "true",
  })!; } finally { if (heldKey === undefined) delete process.env.CIVIL_ID_ENCRYPTION_KEY; else process.env.CIVIL_ID_ENCRYPTION_KEY = heldKey; }
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  stop = async () => { try { server.closeAllConnections(); server.close(); } finally { await runtime.close(); } };
  const saved = await runtime.application.civilId!.save({ principalId: id("omar"), country: "KW", number: "290010100000", expiry: "2035-12-31", revision: 0, submissionId: randomUUID() });
  assert.equal(saved.ok, true, "fixture: Omar's Civil ID");
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  base = `http://127.0.0.1:${address.port}`;
});
after(async () => { try { await stop?.(); } finally { try { await logins?.close?.(); } finally { await dropDb?.(); } } });

const get = async (person: Person, path: string, accept = "text/html") => {
  const res = await fetch(base + path, { redirect: "manual", headers: { accept, cookie: `__Host-studenthub_session=${sessions[person]}` } });
  return { status: res.status, text: await res.text() };
};
const OWN = `/workspace?${new URLSearchParams({ org_id: ROOT, role: "candidate" })}`;
/** What the page says is waiting, as [title, text, link]. */
async function waiting(person: Person, path: string) {
  const page = await get(person, path);
  assert.equal(page.status, 200, `${person} opens ${path}`);
  const section = /<section class="tasks".*?<\/section>/s.exec(page.text)?.[0] ?? "";
  return [...section.matchAll(/<li><div><h3>([^<]*)<\/h3><p>([^<]*)<\/p><\/div><a href="([^"]*)">/g)].map((m) => [m[1]!, m[2]!, m[3]!] as const);
}
const CIVIL = ["Finish your Civil ID", "Still missing: the number, the expiry date. You can’t be paid until we have your valid Civil ID.", "/profile/civil-id"] as const;

test("TASKS_ACCEPT_WAITING a candidate's home lists what is waiting, on both of its addresses, and each item opens", async () => {
  for (const path of ["/workspace", OWN]) {
    const [interview, ...rest] = await waiting("sara", path);
    assert.deepEqual([interview?.[0], interview?.[2]], ["Your next interview", `/recruit/interviews/${interviewId}`], path);
    assert.match(interview![1], /, Kuwait time\. Barista at Sample Cafe &amp; Sons\.$/);
    assert.deepEqual(rest, [["You have an invitation to answer", "Cashier at Sample Cafe &amp; Sons.", "/recruit/invitations"], CIVIL,
      ["Add your bank details", "You can’t be paid until we have your bank details.", "/profile/bank"]], path);
  }
  for (const [title, , href] of await waiting("sara", OWN)) assert.equal((await get("sara", href)).status, 200, `${title} opens`);
});

test("TASKS_ACCEPT_OTHERS nobody sees another person's items, and what is in order or does not apply is not asked for", async () => {
  assert.deepEqual(await waiting("omar", OWN), [], "Omar has everything in order");
  assert.deepEqual(await waiting("fresh", OWN), [CIVIL], "bank details are asked of someone with work");
  assert.deepEqual(await waiting("nobody", "/workspace"), [], "a person without a role");
  for (const path of ["/workspace", `/workspace?${new URLSearchParams({ org_id: ROOT, role: "staff" })}`]) assert.deepEqual(await waiting("staff", path), [], `staff ${path}`);
  assert.doesNotMatch((await get("sara", OWN, "application/json")).text, /waiting|invitation|Civil ID/i, "the JSON is as it was");
});
