import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row A-22 (marketing campaigns, the UTM half: /communications/campaigns). It
// is not release verification: the row stays "built" until the separate release check signs it off. It supersedes the
// box card's draft (#945), rebuilt in the suite's own database with literal rows and whole-table comparisons.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// migrated PostgreSQL fixture. StudentHub staff create, edit and retire campaigns through the page's own forms; the page
// and its JSON show each campaign's UTM values, investment and clicks (the last 30 Kuwait days and all time), with
// signups and revenue as not available. Live UTM values are unique, invalid forms are refused with the field's message,
// everyone who is not staff gets the same not found for every method, and cross-site writes are refused.
//
// The suite runs in a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards.
// Teardown drops only it, after closing every pool. This scopes the suite's own connections; it is not a claim
// about anything else on that server.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const PATH = "/communications/campaigns";
const ORIGIN = "https://studenthub-campaigns.test.invalid";
const TAG = `a22acc${randomUUID().slice(0, 8)}`;
/** The tables a campaign request could write; refusals compare exactly these, whole and unfiltered. */
const COMPARED = ["marketing_campaigns", "marketing_campaign_clicks", "grants", "login_sessions"] as const;
const MESSAGE = {
  source: "The source is required and must be at most 100 characters.",
  medium: "The medium is required and must be at most 100 characters.",
  campaign: "The campaign is required and must be at most 100 characters.",
  content: "The content must be at most 100 characters.",
  term: "The term must be at most 100 characters.",
  investment: "The investment must be a number with at most 9 digits and 3 decimal places, and cannot be negative.",
  duplicate: "A live campaign already has those UTM values.",
  unknown: "That campaign no longer exists.",
  retired: "That campaign has been retired and cannot change.",
} as const;

interface Persona { readonly id: string; readonly session: string }
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore | undefined;
const UNKNOWN: Persona = { id: "", session: "" };
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(URL, "a22", (drop) => { dropDb = drop; }, "campaigns_acceptance_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.equal((await pool.query("SELECT 1 FROM grants")).rowCount, 0, "the suite's own database starts with no grant");
  assert.equal((await pool.query("SELECT 1 FROM marketing_campaigns")).rowCount, 0, "the suite's own database starts with no campaign");
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
});
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

/** A signed-in person with these grants (none by default). */
async function persona(prefix: string, grants: { orgId: string; role: string; scope: "self" | "subtree" }[] = []): Promise<Persona> {
  const id = `${TAG}-${prefix}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `Person ${prefix} ${TAG}`, email: `${id}@example.invalid` }));
  if (grants.length) await authz.grantMany(id, grants as never);
  const session = token();
  await logins!.sessions.put({ id: session, personId: id });
  return { id, session };
}
const staff = (prefix: string) => persona(prefix, [{ orgId: ROOT, role: "staff", scope: "subtree" }]);

/** Row count and an order-independent hash of each compared table, whole. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of COMPARED) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
/** The stored campaigns with this campaign value, as literal rows (timestamps as facts about them). */
async function stored(campaign: string) {
  return (await pool.query(
    `SELECT id::text, utm_source, utm_medium, utm_campaign, utm_content, utm_term, investment::text, created_by_principal_id,
            created_at::text, (updated_at = created_at) AS untouched, (retired_at IS NOT NULL) AS retired, (retired_at = updated_at OR retired_at IS NULL) AS retired_last
       FROM marketing_campaigns WHERE utm_campaign = $1 ORDER BY created_at, id`, [campaign])).rows;
}

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/workspace`,
  };
  // Each resource's cleanup is registered as soon as it is acquired, so a later setup failure cannot leak it. The steps
  // run in reverse order of acquisition; every step runs, and the first failure is rethrown.
  const cleanups: Array<() => unknown> = [];
  t.after(async () => {
    let failure: unknown;
    for (const step of cleanups.reverse()) { try { await step(); } catch (error) { failure ??= error; } }
    if (failure !== undefined) throw failure;
  });
  const runtime = createRuntimeLoginFromEnv(env)!;
  cleanups.push(() => runtime.close());
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  return async (who: Persona | null, { path = PATH, method, accept = "text/html", body, headers = {} }: { path?: string; method?: string; accept?: string; body?: URLSearchParams | string; headers?: Record<string, string> } = {}) => {
    const cookie = who === UNKNOWN ? token() : who?.session;
    const res = await fetch(base + path, {
      method: method ?? (body === undefined ? "GET" : "POST"), redirect: "manual",
      headers: { accept, ...(cookie ? { cookie: `__Host-studenthub_session=${cookie}` } : {}),
        ...(body === undefined ? {} : { origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" }), ...headers },
      ...(body === undefined ? {} : { body: body.toString() }),
    });
    return { status: res.status, location: res.headers.get("location"), type: res.headers.get("content-type"), text: await res.text() };
  };
}
type Call = Awaited<ReturnType<typeof gateway>>;

const decode = (value: string) => value.replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
const esc = (value: string) => value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
/** The one table row whose campaign cell is this value. */
function rowOf(page: string, campaign: string): string {
  const rows = [...page.matchAll(/<tr[^>]*>[^]*?<\/tr>/g)].map((m) => m[0]).filter((r) => r.includes(`<td>${esc(campaign)}</td>`));
  assert.equal(rows.length, 1, `exactly one row for ${campaign}`);
  return rows[0]!;
}
/** The fields of a form as the page renders them (create: the new-campaign form; update/retire: that campaign's row). */
function form(page: string, action: "create" | "update" | "retire", campaign?: string): URLSearchParams {
  const scope = campaign ? rowOf(page, campaign) : page;
  const markup = [...scope.matchAll(/<form method="post" action="\/communications\/campaigns">([^]*?)<\/form>/g)].map((m) => m[1]!).find((m) => m.includes(`name="action" value="${action}"`));
  assert.ok(markup, `the ${action} form is rendered`);
  const values = new URLSearchParams();
  for (const input of markup.matchAll(/<input ([^>]+)>/g)) {
    const name = /name="([^"]+)"/.exec(input[1]!)?.[1];
    if (name) values.set(name, decode(/value="([^"]*)"/.exec(input[1]!)?.[1] ?? ""));
  }
  return values;
}
type Values = { utmSource: string; utmMedium: string; utmCampaign: string; utmContent: string; utmTerm: string; investment: string };
const fresh = (prefix: string): Values => {
  const n = randomUUID().slice(0, 8);
  return { utmSource: `${prefix}-src-${n}`, utmMedium: `${prefix}-med-${n}`, utmCampaign: `${prefix}-camp-${n}`, utmContent: `${prefix}-content`, utmTerm: `${prefix}-term`, investment: "12.5" };
};
const fill = (fields: URLSearchParams, values: Partial<Values>) => { for (const [k, v] of Object.entries(values)) fields.set(k, v); return fields; };
async function pageFor(call: Call, who: Persona): Promise<string> {
  const res = await call(who);
  assert.equal(res.status, 200, "fixture: the campaigns page loads");
  return res.text;
}
async function create(call: Call, who: Persona, values: Values) {
  return call(who, { body: fill(form(await pageFor(call, who), "create"), values) });
}
/** A JSON answer, or its raw text when it is not JSON (a redirect's empty body), so a wrong answer fails as an assertion. */
const parsed = (text: string): unknown => { try { return JSON.parse(text) as unknown; } catch { return text; } };
/** The Kuwait day the page says it shows ("as of YYYY-MM-DD (Kuwait time)"). */
const asOf = (page: string): string => { const day = /as of (\d{4}-\d{2}-\d{2}) \(Kuwait time\)/.exec(page)?.[1]; assert.ok(day, "the page states its Kuwait day"); return day; };
const alert = (page: string) => /<p role="alert">(.*?)<\/p>/.exec(page)?.[1] ?? null;
/** The leading cells of a campaign's row: five UTM values, the investment and the two click counts. */
const cells = (v: { utmSource: string; utmMedium: string; utmCampaign: string; utmContent: string | null; utmTerm: string | null }, investment: string, recent: number, total: number) =>
  `${[v.utmSource, v.utmMedium, v.utmCampaign, v.utmContent, v.utmTerm].map((x) => (x === null ? "<td><small>—</small></td>" : `<td>${esc(x)}</td>`)).join("")}<td>${investment}</td><td>${recent}</td><td>${total}</td>`;

test("CAMPAIGN_ACCEPT_CREATE operator staff create campaigns through the page's form; the page and its JSON show the values, investment and clicks, with signups and revenue as not available", async (t) => {
  const call = await gateway(t);
  const operator = await staff("create");
  const first = await call(operator);
  assert.equal(first.status, 200, "page: status");
  assert.ok(first.text.includes("<h1>Marketing campaigns</h1>") && first.text.includes("<h2>New campaign</h2>"), "page: the title and the new-campaign form");
  assert.ok(first.text.includes("<li>Signups: Not available <small>(waits on attribution at signup, which the access lane holds)</small></li>")
    && first.text.includes("<li>Revenue: Not available <small>(waits on transfers from the pay lane)</small></li>"), "page: signups and revenue are not available");
  const values = { ...fresh("create"), utmContent: `<b>"Eid" & co</b> ${TAG}` };
  const made = await call(operator, { body: fill(form(first.text, "create"), values) });
  assert.deepEqual([made.status, made.location], [303, PATH], "create: back to the page");
  const [row] = await stored(values.utmCampaign);
  assert.deepEqual({ ...row, id: "-", created_at: "-" }, { id: "-", utm_source: values.utmSource, utm_medium: values.utmMedium, utm_campaign: values.utmCampaign, utm_content: values.utmContent,
    utm_term: values.utmTerm, investment: "12.500", created_by_principal_id: operator.id, created_at: "-", untouched: true, retired: false, retired_last: true }, "create: the stored campaign");
  // Fixture clicks: today and 29 days ago are recent; 30 days ago counts in all time only; tomorrow counts in neither.
  // The service takes its Kuwait day when each request is served, so the clicks are seeded relative to the day the page
  // itself reports, and that page and the JSON are read afterwards. If either reports another day (Kuwait midnight
  // passed in between), a fresh disposable campaign is created and seeded on the new day and read again, once more at
  // most: the date cannot change twice within one attempt.
  type Seeded = { v: Values; id: string; page: string; body: { status: string; day: string; clickDays: number; missing: unknown; campaigns: { id: string }[] } };
  async function seed(v: Values, id: string): Promise<Seeded | undefined> {
    const day = asOf(await pageFor(call, operator));
    await pool.query(`INSERT INTO marketing_campaign_clicks (campaign_id, day, clicks) SELECT $1::uuid, $2::date + d, c
      FROM (VALUES (0, 3), (-29, 2), (-30, 5), (1, 7)) AS v(d, c)`, [id, day]);
    const page = await pageFor(call, operator);
    const json = await call(operator, { accept: "application/json" });
    assert.equal(json.status, 200, "json: status");
    const body = JSON.parse(json.text) as Seeded["body"];
    return asOf(page) === day && body.day === day ? { v, id, page, body } : undefined;
  }
  let seeded = await seed(values, row!.id as string);
  if (!seeded) {
    const retry = { ...fresh("create-retry"), utmContent: values.utmContent };
    assert.equal((await create(call, operator, retry)).status, 303, "fixture: a fresh campaign for the new Kuwait day");
    seeded = await seed(retry, (await stored(retry.utmCampaign))[0]!.id as string);
  }
  assert.ok(seeded, "the clicks were read on the Kuwait day they were seeded for");
  const { v, id, page, body } = seeded;
  assert.ok(rowOf(page, v.utmCampaign).startsWith(`<tr>${cells(v, "12.500", 5, 10)}<td><details><summary>Edit</summary>`), "page: the row's values (escaped), investment and clicks, with an edit form");
  assert.deepEqual(Object.fromEntries(form(page, "update", v.utmCampaign)), { action: "update", id, ...v, investment: "12.500" }, "page: the edit form carries the stored values");
  assert.deepEqual(body.campaigns.find((c) => c.id === id), { id, ...v, investment: "12.500", retired: false, clicks: { recent: 5, total: 10 } }, "json: the campaign");
  assert.deepEqual([body.status, body.clickDays, body.missing], ["ok", 30, [{ label: "Signups", waitsOn: "attribution at signup, which the access lane holds" }, { label: "Revenue", waitsOn: "transfers from the pay lane" }]], "json: the click window and what is not available");

  // Values are trimmed, an empty optional field is stored as nothing, and an empty investment as 0.
  const bare = fresh("bare");
  const plain = await call(operator, { body: fill(form(page, "create"), { utmSource: `  ${bare.utmSource} `, utmMedium: bare.utmMedium, utmCampaign: bare.utmCampaign, utmContent: "", utmTerm: "  ", investment: "" }) });
  assert.equal(plain.status, 303, "create bare: status");
  assert.deepEqual((await stored(bare.utmCampaign)).map((r) => [r.utm_source, r.utm_content, r.utm_term, r.investment]), [[bare.utmSource, null, null, "0.000"]], "create bare: trimmed, nothing for the empty optional fields, investment 0");
  assert.ok(rowOf(await pageFor(call, operator), bare.utmCampaign).startsWith(`<tr>${cells({ ...bare, utmContent: null, utmTerm: null }, "0.000", 0, 0)}`), "create bare: the row shows dashes and no clicks");
});

test("CAMPAIGN_ACCEPT_EDIT_RETIRE an operator admin edits a staff member's campaign and retires it; a retired campaign is listed last, cannot be edited, and an old form changes nothing", async (t) => {
  const call = await gateway(t);
  const operator = await staff("edit"), admin = await persona("admin", [{ orgId: ROOT, role: "admin", scope: "subtree" }]);
  const values = fresh("edit");
  assert.equal((await create(call, operator, values)).status, 303, "fixture: staff create the campaign");
  const [original] = await stored(values.utmCampaign);
  const oldEdit = form(await pageFor(call, admin), "update", values.utmCampaign);
  const changed = { ...fresh("edited"), investment: "99.125" };
  await new Promise((resolve) => setTimeout(resolve, 5));
  const edited = await call(admin, { body: fill(new URLSearchParams(oldEdit), changed) });
  assert.deepEqual([edited.status, edited.location], [303, PATH], "edit: back to the page");
  assert.deepEqual(await stored(values.utmCampaign), [], "edit: the old campaign value is gone");
  assert.deepEqual(await stored(changed.utmCampaign), [{ ...original, utm_source: changed.utmSource, utm_medium: changed.utmMedium, utm_campaign: changed.utmCampaign, utm_content: changed.utmContent,
    utm_term: changed.utmTerm, investment: "99.125", untouched: false }], "edit: the same campaign (id, creator, creation time) with the new values and a later update time");

  const retired = await call(admin, { body: form(await pageFor(call, admin), "retire", changed.utmCampaign) });
  assert.deepEqual([retired.status, retired.location], [303, PATH], "retire: back to the page");
  assert.deepEqual(await stored(changed.utmCampaign), [{ ...original, utm_source: changed.utmSource, utm_medium: changed.utmMedium, utm_campaign: changed.utmCampaign, utm_content: changed.utmContent,
    utm_term: changed.utmTerm, investment: "99.125", untouched: false, retired: true }], "retire: the campaign is retired, at its last update");
  const page = await pageFor(call, admin);
  assert.equal(rowOf(page, changed.utmCampaign), `<tr class="retired">${cells(changed, "99.125", 0, 0)}<td><small>Retired</small></td></tr>`, "retire: the row says Retired with no edit or retire form");
  const live = fresh("live");
  assert.equal((await create(call, admin, { ...live, utmCampaign: `zzz-${live.utmCampaign}` })).status, 303, "fixture: a live campaign whose name sorts after it");
  const after = await pageFor(call, admin);
  assert.ok(after.indexOf(rowOf(after, `zzz-${live.utmCampaign}`)) < after.indexOf(rowOf(after, changed.utmCampaign)), "retire: retired campaigns are listed after live ones");

  const before = await snapshot();
  const replay = await call(admin, { body: fill(new URLSearchParams(oldEdit), changed) });
  assert.deepEqual([replay.status, alert(replay.text)], [400, MESSAGE.retired], "old edit form: refused as retired");
  const again = await call(admin, { body: new URLSearchParams({ action: "retire", id: original!.id as string }) });
  assert.deepEqual([again.status, alert(again.text)], [400, MESSAGE.retired], "retire again: refused as retired");
  assert.deepEqual(await snapshot(), before, "old edit and retire again: the compared tables are unchanged");
});

test("CAMPAIGN_ACCEPT_DUPLICATE live UTM values are one campaign: a duplicate create or edit is refused, two racing creates make one, and retired values can be used again", async (t) => {
  const call = await gateway(t);
  const operator = await staff("duplicate");
  const values = fresh("dup"), other = fresh("other");
  assert.equal((await create(call, operator, values)).status, 303, "fixture: the first campaign");
  assert.equal((await create(call, operator, other)).status, 303, "fixture: another campaign");
  const before = await snapshot();
  const duplicate = await create(call, operator, values);
  assert.deepEqual([duplicate.status, alert(duplicate.text)], [400, MESSAGE.duplicate], "duplicate create: refused");
  const clash = await call(operator, { body: fill(form(await pageFor(call, operator), "update", other.utmCampaign), values) });
  assert.deepEqual([clash.status, alert(clash.text)], [400, MESSAGE.duplicate], "duplicate edit: refused");
  assert.deepEqual(await snapshot(), before, "duplicates: the compared tables are unchanged");

  // Empty content and term count as the same tag.
  const blank = { ...fresh("blank"), utmContent: "", utmTerm: "" };
  assert.equal((await create(call, operator, blank)).status, 303, "fixture: a campaign without content or term");
  const blankAgain = await create(call, operator, blank);
  assert.deepEqual([blankAgain.status, alert(blankAgain.text)], [400, MESSAGE.duplicate], "duplicate without content or term: refused");
  assert.equal((await stored(blank.utmCampaign)).length, 1, "duplicate without content or term: one campaign");

  const racing = fresh("race");
  const rendered = await pageFor(call, operator);
  const answers = await Promise.all([0, 1].map(() => call(operator, { body: fill(form(rendered, "create"), racing) })));
  assert.deepEqual(answers.map((a) => a.status).sort(), [303, 400], "racing creates: one made, one refused");
  assert.equal(alert(answers.find((a) => a.status === 400)!.text), MESSAGE.duplicate, "racing creates: the refusal says duplicate");
  assert.equal((await stored(racing.utmCampaign)).length, 1, "racing creates: one campaign stored");

  assert.equal((await call(operator, { body: form(await pageFor(call, operator), "retire", values.utmCampaign) })).status, 303, "retire the first");
  assert.equal((await create(call, operator, values)).status, 303, "the retired values can be used again");
  assert.deepEqual((await stored(values.utmCampaign)).map((r) => r.retired), [true, false], "two campaigns with those values: the old one retired, the new one live");
});

test("CAMPAIGN_ACCEPT_INVALID invalid forms are refused with the field's message and change none of the compared tables", async (t) => {
  const call = await gateway(t);
  const operator = await staff("invalid");
  const values = fresh("bad");
  assert.equal((await create(call, operator, values)).status, 303, "fixture: one campaign to update");
  const page = await pageFor(call, operator);
  const id = form(page, "update", values.utmCampaign).get("id")!;
  const before = await snapshot();
  const cases: [string, Partial<Values>, string][] = [
    ["no source", { utmSource: "" }, MESSAGE.source],
    ["a blank medium", { utmMedium: "   " }, MESSAGE.medium],
    ["a campaign of 101 characters", { utmCampaign: "c".repeat(101) }, MESSAGE.campaign],
    ["a control character in content", { utmContent: "a\u0007b" }, MESSAGE.content],
    ["a term of 101 characters", { utmTerm: "t".repeat(101) }, MESSAGE.term],
    ["a negative investment", { investment: "-1" }, MESSAGE.investment],
    ["four decimal places", { investment: "1.2345" }, MESSAGE.investment],
    ["ten digits", { investment: "1234567890" }, MESSAGE.investment],
  ];
  for (const [label, change, message] of cases) {
    const res = await call(operator, { body: fill(form(page, "create"), { ...fresh("case"), ...change }) });
    assert.deepEqual([res.status, alert(res.text)], [400, message], `create with ${label}: refused with its message`);
  }
  const edit = await call(operator, { body: fill(form(page, "update", values.utmCampaign), { utmCampaign: "" }) });
  assert.deepEqual([edit.status, alert(edit.text)], [400, MESSAGE.campaign], "edit with no campaign: refused with its message");
  for (const [label, body] of [
    ["update of an unknown campaign", fill(new URLSearchParams({ action: "update", id: randomUUID() }), fresh("ghost"))],
    ["update of a malformed id", fill(new URLSearchParams({ action: "update", id: "not-a-uuid" }), fresh("ghost"))],
    ["retire of an unknown campaign", new URLSearchParams({ action: "retire", id: randomUUID() })],
  ] as const) {
    const res = await call(operator, { body });
    assert.deepEqual([res.status, alert(res.text)], [400, MESSAGE.unknown], `${label}: refused as unknown`);
  }
  const asJson = await call(operator, { accept: "application/json", body: fill(form(page, "create"), { ...fresh("json"), utmCampaign: "" }) });
  assert.deepEqual([asJson.status, parsed(asJson.text)], [400, { status: "invalid", field: "invalid_campaign" }], "a JSON caller gets the refusal's code");
  const malformed: [string, URLSearchParams | string, Record<string, string>?][] = [
    ["an extra field", fill(form(page, "create"), { ...fresh("x"), extra: "1" } as never)],
    ["a repeated field", `${fill(form(page, "create"), fresh("x"))}&utmSource=again`],
    ["an unknown action", fill(form(page, "create"), { ...fresh("x"), action: "delete" } as never)],
    ["a body over 8 KB", fill(form(page, "create"), { ...fresh("x"), utmTerm: "t".repeat(9000) })],
    ["a non-form content type", fill(form(page, "create"), fresh("x")), { "content-type": "text/plain" }],
  ];
  for (const [label, body, headers] of malformed) {
    const res = await call(operator, { body, headers });
    assert.deepEqual([res.status, parsed(res.text)], [400, { status: "invalid", field: "form" }], `${label}: refused as a bad form`);
  }
  assert.deepEqual(await snapshot(), before, "invalid forms: the compared tables are unchanged");
  assert.equal(id.length, 36, "the update form carried the campaign's id");
});

test("CAMPAIGN_ACCEPT_DENIED everyone who is not operator staff gets the same not found for reading, creating and retiring, and nothing changes", async (t) => {
  const call = await gateway(t);
  const operator = await staff("owner");
  const values = fresh("denied");
  assert.equal((await create(call, operator, values)).status, 303, "fixture: a campaign to target");
  const page = await pageFor(call, operator);
  const createBody = fill(form(page, "create"), fresh("attempt")), retireBody = form(page, "retire", values.utmCampaign);
  const company = `${TAG}-company`;
  await authz.upsertOrganization(createOrganization({ id: company, name: `Company ${TAG}`, parentOrgId: ROOT }));
  const callers: [string, Persona | null][] = [
    ["signed out", null], ["an unknown session", UNKNOWN], ["a person with no grant", await persona("zero")],
    ["a candidate", await persona("candidate", [{ orgId: ROOT, role: "candidate", scope: "self" }])],
    ["a company's admin", await persona("company-admin", [{ orgId: company, role: "admin", scope: "subtree" }])],
    ["staff without the subtree", await persona("self-staff", [{ orgId: ROOT, role: "staff", scope: "self" }])],
    ["a recruiter over the operator's subtree", await persona("recruiter", [{ orgId: ROOT, role: "recruiter", scope: "subtree" }])],
  ];
  const before = await snapshot();
  const expected = await call(null);
  assert.equal(expected.status, 404, "signed out: not found");
  assert.ok(expected.text.includes("<h1>Not found</h1>") && !expected.text.includes(values.utmCampaign), "signed out: the not-found page, no campaign");
  for (const [label, who] of callers) {
    for (const [what, request] of [["read", { }], ["create", { body: new URLSearchParams(createBody) }], ["retire", { body: new URLSearchParams(retireBody) }],
      ["create from another site", { body: new URLSearchParams(createBody), headers: { origin: "https://elsewhere.test.invalid" } }], ["delete", { method: "DELETE" }]] as const) {
      const res = await call(who, request);
      assert.deepEqual([res.status, res.text], [404, expected.text], `${label} ${what}: the same not found`);
    }
    const json = await call(who, { accept: "application/json" });
    assert.deepEqual([json.status, parsed(json.text)], [404, { status: "not_found" }], `${label} JSON: not found`);
  }
  assert.deepEqual(await snapshot(), before, "denied: the compared tables are unchanged");
  assert.equal((await call(operator, { method: "DELETE" })).status, 405, "staff: another method is not allowed");
});

test("CAMPAIGN_ACCEPT_ORIGIN operator staff writes from another site, a cross-site fetch or without an origin are refused and change nothing", async (t) => {
  const call = await gateway(t);
  const operator = await staff("origin");
  const target = fresh("target"), attempt = fresh("attempt");
  assert.equal((await create(call, operator, target)).status, 303, "fixture: a campaign to target");
  const page = await pageFor(call, operator);
  const before = await snapshot();
  for (const [label, headers] of [["another origin", { origin: "https://elsewhere.test.invalid" }], ["a cross-site fetch", { "sec-fetch-site": "cross-site" }], ["no origin", { origin: "" }]] as const) {
    for (const [what, body] of [["create", fill(form(page, "create"), attempt)], ["retire", form(page, "retire", target.utmCampaign)]] as const) {
      const res = await call(operator, { body, headers: { ...headers } });
      assert.deepEqual([res.status, parsed(res.text)], [403, { status: "forbidden" }], `${label} ${what}: forbidden`);
    }
  }
  assert.deepEqual(await snapshot(), before, "cross-site: the compared tables are unchanged");
  assert.equal((await call(operator, { body: fill(form(page, "create"), attempt) })).status, 303, "the same create from the page's own origin is taken");
  assert.equal((await stored(attempt.utmCampaign)).length, 1, "and stored once");
});

test("CAMPAIGN_ACCEPT_CLICK a visitor who opens the link the page gives reaches the page without the tags, and staff see one more click", async (t) => {
  const call = await gateway(t);
  const operator = await staff("click");
  const live = fresh("click");
  assert.equal((await create(call, operator, live)).status, 303, "fixture: a campaign");
  const id = (await stored(live.utmCampaign))[0]!.id as string;
  const link = `${ORIGIN}/?utm_id=${id}`;
  assert.ok((await call(operator)).text.includes(`<code>${link}</code>`), "the page gives the campaign's link");
  const visit = await call(null, { path: link.slice(ORIGIN.length) });
  assert.deepEqual([visit.status, visit.location], [302, "/"], "a signed-out visitor is sent on without the tags");
  assert.equal((await call(null, { path: visit.location! })).status, 200, "and reaches the page");
  const clicks = async () => (JSON.parse((await call(operator, { accept: "application/json" })).text) as { campaigns: { id: string; clicks: unknown }[] }).campaigns.find(c => c.id === id)!.clicks;
  assert.deepEqual(await clicks(), { recent: 1, total: 1 }, "one visit is one click");
  const before = await snapshot();
  assert.equal((await call(null, { path: "/?utm_id=utm_no-such-campaign" })).status, 302, "an unknown campaign still gives the page");
  assert.deepEqual([await clicks(), await snapshot()], [{ recent: 1, total: 1 }, before], "and counts nothing");
});
