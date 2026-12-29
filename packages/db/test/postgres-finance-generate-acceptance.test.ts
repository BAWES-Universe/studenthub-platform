import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { PostgresLoginStore, runMigrations } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";

// Synthetic acceptance evidence for release row A-18, Staff Generate (/finance/generate and /finance/generate/:id).
// It is not release verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// freshly migrated PostgreSQL schema of its own, so every company, contract, hour and grant in it is this suite's and
// every figure is asserted exactly. Who may generate is decided only by the real wiring (the central finance gate and
// the per-company settle rule, checked again by the pay lines and generation stores); the suite never stubs it.

const BASE_URL = process.env.DATABASE_URL ?? "";
const ORIGIN = "https://studenthub.test.invalid";
const PATH = "/finance/generate";
const SCHEMA = `generate_acceptance_${randomUUID().replaceAll("-", "")}`;
// Everything generating may write, hashed before and after each refusal.
const WRITE_TABLES = ["pay_transfers", "pay_transfer_lines", "pay_line_audit", "pay_generation_claims", "pay_generation_roots", "pay_generation_receipts"] as const;
type Persona = "finance" | "finance2" | "financeCompany" | "staff" | "person" | "unknown";
let admin: pg.Pool, pool: pg.Pool, logins: PostgresLoginStore, url: string;
const sessions = {} as Record<Persona, string>;
const shop: Record<string, string> = {};
const contract: Record<string, string> = {};
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of WRITE_TABLES) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  admin = new pg.Pool({ connectionString: BASE_URL });
  await admin.query(`CREATE SCHEMA ${SCHEMA}`);
  const scoped = new globalThis.URL(BASE_URL);
  scoped.searchParams.set("options", `-c search_path=${SCHEMA}`);
  url = scoped.toString();
  pool = new pg.Pool({ connectionString: url });
  await runMigrations(pool);
  logins = new PostgresLoginStore({ connectionString: url });
  // root is StudentHub. Sultan Co (P) and its sub-company Sultan Kids (C) sit under it. Outside Co (X) is outside StudentHub.
  await pool.query("INSERT INTO organizations(id,name,parent_org_id) VALUES ('root','StudentHub',NULL),('P','P legal','root'),('C','C legal','P'),('X','X legal',NULL)");
  await pool.query("INSERT INTO organization_profiles(org_id,name_en) VALUES ('P','Sultan Co'),('C','Sultan Kids'),('X','Outside Co')");
  for (const [org, name] of [["P", "Avenues"], ["C", "Marina"], ["X", "Elsewhere"]] as const) {
    shop[org] = randomUUID();
    await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,$3,$4,$4)", [shop[org], org, name, "a".repeat(64)]);
  }
  const people = { finance: "fin", finance2: "fin2", financeCompany: "fco", staff: "stf", person: "nobody" } as const;
  for (const id of Object.values(people)) await pool.query("INSERT INTO principals(id) VALUES($1)", [id]);
  await pool.query("INSERT INTO grants(principal_id,org_id,role,scope) VALUES ('fin','root','finance','subtree'),('fin2','root','finance','subtree'),('fco','P','finance','subtree'),('stf','root','staff','subtree')");
  for (const [persona, id] of Object.entries(people)) { sessions[persona as Persona] = token(); await logins.sessions.put({ id: sessions[persona as Persona], personId: id }); }
  sessions.unknown = token();
  const kwd = randomUUID();
  await pool.query("INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,code,status,created_by_ref,updated_by_ref,created_at,updated_at) VALUES($1,'currency','Kuwaiti dinar','kuwaiti dinar','KWD','active',$2,$2,now(),now())", [kwd, "a".repeat(64)]);
  // Amal: Avenues, 1.250 an hour, billed 2.000 plus 0.500 a line; 3h and 2h30m approved, 1h rejected. Badr: Avenues, 1.000 / 1.500;
  // 4h approved, 1h rejected. Dana works at Sultan Kids (a sub-company, its own transfers) and Outside Co is outside StudentHub.
  const hours: [person: string, org: string, candidate: string, company: string, cost: string, sessions: [day: string, seconds: number, status: string][]][] = [
    ["amal", "P", "1.250", "2.000", "0.500", [["2026-11-03", 3 * 3600, "approved"], ["2026-11-04", 9000, "approved"], ["2026-11-05", 3600, "rejected"]]],
    ["badr", "P", "1.000", "1.500", "0", [["2026-11-10", 4 * 3600, "approved"], ["2026-11-11", 3600, "rejected"]]],
    ["dana", "C", "2.000", "3.000", "0", [["2026-11-12", 3600, "approved"]]],
    ["omar", "X", "2.000", "3.000", "0", [["2026-11-12", 3600, "approved"]]],
  ];
  for (const [person, org, candidate, company, cost, worked] of hours) {
    await pool.query("INSERT INTO principals(id,display_name) VALUES($1,$2)", [person, `${person[0]!.toUpperCase()}${person.slice(1)} Synthetic`]);
    contract[person] = randomUUID();
    await pool.query(`INSERT INTO pay_contracts(id,candidate_principal_id,company_org_id,store_id,pay_model,start_date,currency_id,transfer_cost,auto_generate,status,
      candidate_hourly_rate,company_hourly_rate,created_at,updated_at) VALUES($1,$2,$3,$4,'hourly','2026-10-01',$5,$6,false,'active',$7,$8,now(),now())`,
      [contract[person], person, org, shop[org], kwd, cost, candidate, company]);
    const assignment = randomUUID();
    await pool.query("INSERT INTO work_assignments(id,person_principal_id,org_id,store_id,pay_contract_id,contract_resolution,start_date,source,created_by) VALUES($1,$2,$3,$4,$5,'{}','2026-10-01','staff','fin')",
      [assignment, person, org, shop[org], contract[person]]);
    for (const [day, seconds, status] of worked) {
      const start = new Date(`${day}T06:00:00Z`);
      await pool.query("INSERT INTO work_sessions(id,assignment_id,person_principal_id,org_id,store_id,work_date,started_at,ended_at,source,status,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'manual',$9,'fin')",
        [randomUUID(), assignment, person, org, shop[org], day, start, new Date(start.getTime() + seconds * 1000), status]);
    }
  }
});
after(async () => {
  await logins?.close?.(); await pool?.end();
  if (admin) { await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); await admin.end(); }
});

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: url, OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`,
  };
  const runtime = createRuntimeLoginFromEnv(env)!;
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  t.after(async () => { server.closeAllConnections(); server.close(); await runtime.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  return (persona: Persona | null, path: string, form?: string, accept = "application/json", origin = ORIGIN, type = "application/x-www-form-urlencoded") => fetch(base + path, { method: form === undefined ? "GET" : "POST", redirect: "manual",
    headers: { accept, ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin, "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site",
      ...(form === undefined ? {} : { "content-type": type }) }, ...(form === undefined ? {} : { body: form }) });
}
type Call = Awaited<ReturnType<typeof gateway>>;
interface Preview { transferId: string; orgId: string; companyName: string; version: number; batchKey: string; revision: string; ready: boolean;
  lines: { personId: string; personName: string; storeName: string; candidateTotal: string; companyTotal: string; calculation: { contractId: string } }[];
  totals: Record<string, { candidateTotal: string; companyTotal: string }>; blocked: { key: string; reason: string }[] }
/** The command id the form carries each time it is shown, as Finance's browser would send it back. */
async function formCommand(call: Call, persona: Persona = "finance"): Promise<string> {
  const html = await (await call(persona, PATH, undefined, "text/html")).text();
  return /<input type="hidden" name="command" value="([0-9a-f-]{36})">/u.exec(html)?.[1] ?? assert.fail("the form carries a command id");
}
async function draft(call: Call, start = "2026-11-01", end = "2026-11-30", command?: string): Promise<string> {
  const res = await call("finance", PATH, `company=P&start=${start}&end=${end}&command=${command ?? await formCommand(call)}`, "text/html");
  assert.equal(res.status, 303, "creating the draft opens its preview");
  const location = res.headers.get("location") ?? "";
  assert.match(location, /^\/finance\/generate\/[0-9a-f-]{36}$/u);
  return location.slice(PATH.length + 1);
}
async function preview(call: Call, id: string): Promise<Preview> {
  const res = await call("finance", `${PATH}/${id}`);
  assert.equal(res.status, 200); assert.equal(res.headers.get("cache-control"), "no-store");
  return await res.json() as Preview;
}
const add = (p: Preview) => `key=${p.batchKey}&revision=${p.revision}&version=${p.version}`;

test("GENERATE_ACCEPT_NORMAL central Finance creates a company's draft, previews exactly its approved contracted hours, and adds them once", async (t) => {
  const call = await gateway(t);
  const form = await call("finance", PATH);
  assert.equal(form.status, 200);
  assert.deepEqual(await form.json(), { companies: [{ orgId: "P", name: "Sultan Co" }, { orgId: "C", name: "Sultan Kids" }] }, "every company Finance settles, by name; not StudentHub itself, not Outside Co");
  const page = await (await call("finance", PATH, undefined, "text/html")).text();
  assert.ok(page.includes('<option value="P">Sultan Co</option>') && !page.includes("Outside Co"));
  const id = await draft(call);
  const shown = await preview(call, id);
  assert.deepEqual([shown.companyName, shown.orgId, shown.version, shown.ready, shown.blocked], ["Sultan Co", "P", 0, true, []]);
  // Amal 5h30m: 6.875 paid, 11.000 + 0.500 billed. Badr 4h: 4.000 and 6.000. Rejected hours, and Dana's at the sub-company, are not in it.
  assert.deepEqual(shown.lines.map((l) => [l.personName, l.storeName, l.candidateTotal, l.companyTotal, l.calculation.contractId]),
    [["Amal Synthetic", "Avenues", "6.875", "11.500", contract.amal], ["Badr Synthetic", "Avenues", "4.000", "6.000", contract.badr]]);
  assert.deepEqual(shown.totals, { KWD: { candidateTotal: "10.875", companyTotal: "17.500" } });
  const html = await (await call("finance", `${PATH}/${id}`, undefined, "text/html")).text();
  assert.ok(html.includes("<button>Add these 2 lines</button>") && html.includes(`value="${shown.revision}"`));
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM pay_transfer_lines WHERE transfer_id=$1", [id])).rows[0].n, 0, "previewing writes nothing");
  const added = await call("finance", `${PATH}/${id}`, add(shown), "text/html");
  assert.equal(added.status, 303); assert.equal(added.headers.get("location"), `/finance/transfers/${id}`);
  const detail = await (await call("finance", `/finance/transfers/${id}`)).json() as { status: string; lines: { personName: string; candidateTotal: string; companyTotal: string; paid: boolean }[] };
  assert.equal(detail.status, "draft");
  assert.deepEqual(detail.lines.map((l) => [l.personName, l.candidateTotal, l.companyTotal, l.paid]), [["Amal Synthetic", "6.875", "11.500", false], ["Badr Synthetic", "4.000", "6.000", false]]);
  const stored = await snapshot();
  const again = await call("finance", `${PATH}/${id}`, add(shown), "text/html");
  assert.equal(again.status, 303, "the same preview again returns the first result");
  assert.deepEqual(await snapshot(), stored, "and writes nothing more");
  assert.deepEqual((await pool.query("SELECT person_id, contract_id FROM pay_generation_claims WHERE transfer_id=$1 ORDER BY person_id", [id])).rows,
    [{ person_id: "amal", contract_id: contract.amal }, { person_id: "badr", contract_id: contract.badr }]);
  // The same people and period on a second draft are claims now: blocked, nothing to add.
  const second = await preview(call, await draft(call));
  assert.equal(second.ready, false);
  assert.deepEqual(second.blocked.map((b) => b.reason), ["existing_line_including_manual", "existing_line_including_manual"]);
});

test("GENERATE_ACCEPT_CHANGED a rate changed after the preview adds nothing and shows the fresh preview, which then adds", async (t) => {
  const call = await gateway(t);
  const id = await draft(call, "2026-12-01", "2026-12-31");
  await pool.query("INSERT INTO work_sessions(id,assignment_id,person_principal_id,org_id,store_id,work_date,started_at,ended_at,source,status,created_by) SELECT $1,a.id,'badr','P',a.store_id,'2026-12-02','2026-12-02T06:00:00Z','2026-12-02T08:00:00Z','manual','approved','fin' FROM work_assignments a WHERE a.person_principal_id='badr'", [randomUUID()]);
  const shown = await preview(call, id);
  assert.deepEqual(shown.lines.map((l) => [l.personName, l.candidateTotal]), [["Badr Synthetic", "2.000"]]);
  await pool.query("UPDATE pay_contracts SET candidate_hourly_rate=1.100, updated_at=now() WHERE id=$1", [contract.badr]);
  const stored = await snapshot();
  const refused = await call("finance", `${PATH}/${id}`, add(shown));
  assert.equal(refused.status, 409);
  const body = await refused.json() as { error: string; preview: Preview };
  assert.equal(body.error, "snapshot_changed");
  assert.deepEqual(body.preview.lines.map((l) => [l.personName, l.candidateTotal]), [["Badr Synthetic", "2.200"]], "the fresh preview carries the new rate");
  assert.deepEqual(await snapshot(), stored, "nothing was written");
  const page = await call("finance", `${PATH}/${id}`, add(shown), "text/html");
  assert.equal(page.status, 409); assert.ok((await page.text()).includes("Nothing was added"));
  assert.equal((await call("finance", `${PATH}/${id}`, add(body.preview), "text/html")).status, 303, "the fresh preview adds");
  assert.deepEqual((await pool.query("SELECT candidate_total::text FROM pay_transfer_lines WHERE transfer_id=$1", [id])).rows, [{ candidate_total: "2.200" }]);
});

test("GENERATE_ACCEPT_DENIED only central Finance reaches any of it, a company outside its settle rule reads as missing, and cross-site posts are refused; nothing is written", async (t) => {
  const call = await gateway(t);
  const id = await draft(call, "2026-10-01", "2026-10-31");
  const shown = await preview(call, id);
  const stored = await snapshot();
  for (const persona of ["financeCompany", "staff", "person"] as const) {
    assert.equal((await call(persona, PATH)).status, 404, `${persona}: the form`);
    assert.equal((await call(persona, PATH, `company=P&start=2026-10-01&end=2026-10-31&command=${randomUUID()}`)).status, 404, `${persona}: creating`);
    assert.equal((await call(persona, `${PATH}/${id}`)).status, 404, `${persona}: the preview`);
    assert.equal((await call(persona, `${PATH}/${id}`, add(shown))).status, 404, `${persona}: adding`);
  }
  for (const persona of ["unknown", null] as const) assert.equal((await call(persona, PATH)).status, 401);
  assert.equal((await call("finance", PATH, `company=X&start=2026-10-01&end=2026-10-31&command=${randomUUID()}`)).status, 404, "Outside Co reads like a missing company");
  assert.equal((await call("finance", PATH, `company=root&start=2026-10-01&end=2026-10-31&command=${randomUUID()}`)).status, 404, "StudentHub itself is never settled");
  assert.equal((await call("finance", PATH, `company=nope&start=2026-10-01&end=2026-10-31&command=${randomUUID()}`)).status, 404);
  assert.equal((await call("finance", PATH, `company=P&start=2026-10-31&end=2026-10-01&command=${randomUUID()}`)).status, 400);
  assert.equal((await call("finance", PATH, `company=P&start=2026-10-01&end=2026-10-31&command=${randomUUID()}`, "application/json", "https://elsewhere.invalid")).status, 403);
  assert.equal((await call("finance", `${PATH}/${id}`, add(shown), "application/json", "https://elsewhere.invalid")).status, 403);
  assert.equal((await call("finance", `${PATH}/${randomUUID()}`)).status, 404);
  // A draft of Outside Co (made here directly, as fixture) is not Finance's to preview or add to.
  const outside = randomUUID();
  await pool.query("INSERT INTO pay_transfers(id,company_id,period_start,period_end,currency_code) VALUES($1,'X','2026-11-01','2026-11-30','KWD')", [outside]);
  const fixture = await snapshot();
  assert.equal((await call("finance", `${PATH}/${outside}`)).status, 404);
  assert.equal((await call("finance", `${PATH}/${outside}`, add(shown))).status, 404);
  assert.deepEqual(await snapshot(), fixture, "no refusal wrote anything");
  assert.notDeepEqual(fixture, stored, "the snapshot sees a write");
});

test("GENERATE_ACCEPT_LOST_REPLY the same form sent again opens the draft it made; a new form, or another person's, makes a new one", async (t) => {
  const call = await gateway(t);
  const drafts = async () => (await pool.query<{ id: string }>("SELECT id FROM pay_transfers WHERE company_id='P' AND period_start='2027-01-01' ORDER BY id")).rows.map((r) => r.id);
  const command = await formCommand(call);
  const form = `company=P&start=2027-01-01&end=2027-01-31&command=${command}`;
  const json = (body: string) => JSON.stringify(Object.fromEntries(new URLSearchParams(body)));
  const api = (persona: Persona, body: string) => call(persona, PATH, json(body), "application/json", ORIGIN, "application/json");
  const first = await api("finance", form);
  assert.equal(first.status, 201);
  const made = await first.json() as { kind: string; transferId: string; replayed: boolean };
  assert.deepEqual([made.kind, made.replayed], ["created", false]);
  const stored = await snapshot();
  // The reply was lost and the form is sent again, once and then twice at the same moment: the same draft, nothing written.
  const again = await api("finance", form);
  assert.deepEqual([again.status, await again.json()], [200, { kind: "created", transferId: made.transferId, replayed: true }]);
  const racing = await Promise.all([call("finance", PATH, form, "text/html"), call("finance", PATH, form, "text/html")]);
  assert.deepEqual(racing.map((r) => [r.status, r.headers.get("location")]), [[303, `${PATH}/${made.transferId}`], [303, `${PATH}/${made.transferId}`]], "the browser opens the first draft");
  assert.deepEqual(await snapshot(), stored, "a resent form writes nothing");
  assert.deepEqual(await drafts(), [made.transferId], "one draft");
  // A new form for the same company and period is a deliberate new draft.
  const second = await api("finance", `company=P&start=2027-01-01&end=2027-01-31&command=${await formCommand(call)}`);
  const other = await second.json() as { transferId: string; replayed: boolean };
  assert.deepEqual([second.status, other.replayed], [201, false]);
  // Another Finance user sending the same command id gets a draft of their own, never the first person's.
  const theirs = await api("finance2", form);
  const own = await theirs.json() as { transferId: string; replayed: boolean };
  assert.deepEqual([theirs.status, own.replayed], [201, false]);
  // The same command with other inputs is another form: another draft, never the first one relabelled.
  const changed = await api("finance", `company=P&start=2027-01-01&end=2027-01-30&command=${command}`);
  assert.equal(changed.status, 201);
  const relabelled = ((await changed.json()) as { transferId: string }).transferId;
  assert.notEqual(relabelled, made.transferId);
  assert.deepEqual((await drafts()).sort(), [made.transferId, other.transferId, own.transferId, relabelled].sort(), "four drafts, one per form and person");
  assert.deepEqual((await pool.query("SELECT actor_id FROM pay_line_audit WHERE transfer_id = ANY($1) AND operation='create_transfer' ORDER BY actor_id", [[made.transferId, other.transferId, own.transferId]])).rows.map((r) => r.actor_id),
    ["fin", "fin", "fin2"], "each draft created once, by the person whose form it was");
  // Without a command id, nothing is created.
  const before = await snapshot();
  assert.equal((await call("finance", PATH, "company=P&start=2027-01-01&end=2027-01-31")).status, 400);
  assert.deepEqual(await snapshot(), before);
});
