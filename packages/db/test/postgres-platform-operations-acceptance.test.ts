import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { errorPage } from "../../../apps/gateway/src/shell/error-pages.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row A-28, platform operations (/platform/operations and
// /platform/operations/jobs/<name>). It is not release verification: the row stays "built" until the separate release
// check signs it off.
//
// The page shows the whole platform's job runs and email outbox, so the journey runs in a database of its own
// (helpers/isolated-import-database), proven new and empty, migrated, and dropped afterwards even if setup or a close
// fails: every run, message and attempt the page counts is one this suite wrote. The real gateway (createGatewayServer over
// createRuntimeLoginFromEnv, cookie sessions in login_sessions, grants in PostgreSQL) serves it with the clock pinned.
// An admin at the operator organization sees the platform go from never run, to healthy, to four things needing
// attention, job by job; everyone else, and every request the page does not serve, gets the not-found answer.

const BASE_URL = process.env.DATABASE_URL ?? "";
/** This run's own database (helpers/isolated-import-database), set in before(); every connection uses only it. */
let URL = "";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const PAGE = "/platform/operations";
const NOT_FOUND_JSON = '{"ok":false,"error":"not_found"}';
// 09:00 UTC is 12:00 in Kuwait.
const NOW = Date.parse("2031-03-12T09:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms);
const SECRET = "Private heading for the operations journey";

type Persona = "admin" | "staff" | "companyAdmin" | "nobody";
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore;
const who = {} as Record<Persona, string>;
const sessions = {} as Record<Persona | "unknown", string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail; the helper proves the pool
  // reaches that new, empty database before it migrates, and every fixture write, the login store and the gateway use
  // only its exact URL.
  db = await isolatedImportDatabase(BASE_URL, "a28", (drop) => { dropDb = drop; }, "operations_acceptance_");
  pool = db.pool;
  URL = db.own(db.url);
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM job_runs) AS runs, (SELECT count(*)::int FROM email_outbox) AS messages, (SELECT count(*)::int FROM email_attempts) AS attempts")).rows,
    [{ runs: 0, messages: 0, attempts: 0 }], "the suite's own database starts with no job run, message or attempt");
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(URL) });
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  const company = "company-operations";
  await authz.upsertOrganization(createOrganization({ id: company, name: "Company", parentId: ROOT } as never));
  for (const key of ["admin", "staff", "companyAdmin", "nobody"] as const) {
    who[key] = `${key}-${randomUUID()}`;
    await authz.registerPrincipal(createPrincipal({ id: who[key], pbuuids: [], email: `${who[key]}@example.invalid` }));
    sessions[key] = token(); await logins.sessions.put({ id: sessions[key], personId: who[key] });
  }
  await authz.grantMany(who.admin, [{ orgId: ROOT, role: "admin", scope: "subtree" }]);
  await authz.grantMany(who.staff, [{ orgId: ROOT, role: "staff", scope: "subtree" }]);
  await authz.grantMany(who.companyAdmin, [{ orgId: company, role: "admin", scope: "subtree" }]);
  sessions.unknown = token();
});
after(async () => {
  // Close the login store, then drop the suite's own database (which ends its pool), even if the close fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(URL), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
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
  return async (persona: Persona | "unknown" | null, path: string, { method = "GET", accept = "text/html" }: { method?: string; accept?: string } = {}) => {
    const hasBody = method !== "GET" && method !== "HEAD";
    const res = await fetch(base + path, { method, redirect: "manual",
      headers: { accept, ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin: ORIGIN, "sec-fetch-site": "same-origin",
        ...(hasBody ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
      ...(hasBody ? { body: "action=flush" } : {}) });
    return { status: res.status, headers: res.headers, text: await res.text() };
  };
}
type Call = Awaited<ReturnType<typeof gateway>>;
type Answer = Awaited<ReturnType<Call>>;

async function run(jobName: string, outcome: "succeeded" | "failed" | "refused_overlap", startedMsAgo: number, durationMs: number) {
  await pool.query("INSERT INTO job_runs(run_id,job_name,started_at,finished_at,duration_ms,outcome) VALUES($1,$2,$3,$4,$5,$6)",
    [randomUUID(), jobName, ago(startedMsAgo), ago(startedMsAgo - durationMs), durationMs, outcome]);
}
/** One message for the person with no grant, queued and due the given minutes ago, with attempts at the given minutes ago. */
async function message(state: string, createdMinutesAgo: number, dueMinutesAgo: number, attempts: readonly { outcome: string; minutesAgo: number }[] = []) {
  const id = randomUUID();
  await pool.query(`INSERT INTO email_outbox(id,class,recipient_principal_id,template_parameters,idempotency_key,state,attempts,next_attempt_at,created_at)
    VALUES($1,'account.notice',$2,$3,$4,$5,$6,$7,$8)`,
  [id, who.nobody, JSON.stringify({ heading: SECRET, message: SECRET }), `ops-${id}`, state, attempts.length, ago(dueMinutesAgo * 60_000), ago(createdMinutesAgo * 60_000)]);
  for (const [i, a] of attempts.entries())
    await pool.query("INSERT INTO email_attempts(message_id,class,attempt_number,outcome,failure_code,at) VALUES($1,'account.notice',$2,$3,$4,$5)",
      [id, i + 1, a.outcome, a.outcome === "failed" ? "provider_timeout" : null, ago(a.minutesAgo * 60_000)]);
}
/** Every row the page reads, so a read can be shown to write nothing. */
const tables = async () => (await pool.query<{ s: string }>(`SELECT concat_ws('|',
  (SELECT string_agg(run_id::text||outcome, ',' ORDER BY run_id) FROM job_runs),
  (SELECT string_agg(id::text||state||attempts||next_attempt_at::text, ',' ORDER BY id) FROM email_outbox),
  (SELECT count(*) FROM email_attempts), (SELECT count(*) FROM job_leases), (SELECT count(*) FROM authorization_mutation_audit)) AS s`)).rows[0]!.s;

function isOk(answer: Answer, type: "html" | "json", label: string) {
  assert.equal(answer.status, 200, label);
  assert.equal(answer.headers.get("content-type"), type === "html" ? "text/html; charset=utf-8" : "application/json", label);
  assert.equal(answer.headers.get("cache-control"), "no-store", label);
  assert.equal(answer.headers.get("vary"), "Accept", label);
}
function isNotFound(answer: Answer, accept: string, label: string) {
  assert.equal(answer.status, 404, label);
  assert.equal(answer.text, accept === "text/html" ? errorPage("not-found").html : NOT_FOUND_JSON, label);
}
/** The job table's rows as [label, last run, outcome, schedule, link]. */
const jobRows = (page: Answer) => [...page.text.matchAll(/<tr><th scope="row">([^<]*)<\/th><td>([^<]*)<\/td><td>(.*?)<\/td><td>(.*?)<\/td><td><a class="text-link" href="([^"]*)">View job<\/a><\/td><\/tr>/g)].map(m => m.slice(1));
const attempts = (page: Answer) => /<tbody><tr><td>(\d+)<\/td><td>(.*?)<\/td><td>(\d+)<\/td><td>(\d+)<\/td><\/tr><\/tbody>/.exec(page.text)?.slice(1);
const field = (page: Answer, name: string) => new RegExp(`<div><dt>${name}</dt><dd>(.*?)</dd></div>`).exec(page.text)?.[1];
const LINKS = { heartbeat: `${PAGE}/jobs/heartbeat`, missed_run_check: `${PAGE}/jobs/missed_run_check`, email_delivery: `${PAGE}/jobs/email_delivery` };

test("OPERATIONS_ACCEPT_NORMAL an operator admin sees the platform go from never run, to healthy, to four things needing attention, job by job, without changing anything", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const call = await gateway(t);

  // Never run: every job is late (no success yet), nothing is waiting, and three things need attention.
  let page = await call("admin", PAGE);
  isOk(page, "html", "never run");
  assert.ok(page.text.includes('<p class="status-warn" role="status">3 things need attention.</p>'));
  assert.ok(page.text.includes('<p class="field-meta">Checked 12 Mar 2031, 12:00 Kuwait time.</p>'));
  assert.deepEqual(jobRows(page), [
    ["Worker heartbeat", "Never run", "None", "<strong>Late</strong>", LINKS.heartbeat],
    ["Late job check", "Never run", "None", "<strong>Late</strong>", LINKS.missed_run_check],
    ["Email delivery", "Never run", "None", "<strong>Late</strong>", LINKS.email_delivery]]);
  assert.equal(field(page, "Waiting to send"), "0");
  assert.equal(field(page, "Overdue"), "0");
  assert.deepEqual(attempts(page), ["0", "0", "0", "0"]);
  for (const link of ['href="/admin/jobs">Job details</a>', 'href="/admin/outbox">Email messages</a>', 'href="/platform/integrations">Integrations</a>']) assert.ok(page.text.includes(link), link);

  // Healthy: each job succeeded 30 seconds ago; old attempts from yesterday are outside the 24 hours.
  await run("heartbeat", "succeeded", 30_000, 120);
  await run("missed_run_check", "succeeded", 30_000, 45);
  await run("email_delivery", "succeeded", 30_000, 900);
  await message("sent", 2000, 2000, [{ outcome: "failed", minutesAgo: 24 * 60 }]);
  const healthy = await tables();
  page = await call("admin", PAGE);
  assert.ok(page.text.includes('<p class="status-ok" role="status">Everything is running.</p>'), "healthy");
  assert.deepEqual(jobRows(page), [
    ["Worker heartbeat", "12 Mar 2031, 11:59 Kuwait time", "Succeeded", "On time", LINKS.heartbeat],
    ["Late job check", "12 Mar 2031, 11:59 Kuwait time", "Succeeded", "On time", LINKS.missed_run_check],
    ["Email delivery", "12 Mar 2031, 11:59 Kuwait time", "Succeeded", "On time", LINKS.email_delivery]]);
  assert.deepEqual(attempts(page), ["0", "0", "0", "0"], "an attempt exactly 24 hours ago is outside");
  assert.equal(await tables(), healthy, "reading the page writes nothing");

  // Trouble. The heartbeat's latest run failed, though an earlier success keeps it on schedule. The late job check last
  // succeeded exactly one and a half intervals ago (on time); a success a millisecond earlier is late. Email delivery's latest
  // run was skipped for an overlap and is on time. Email: one message overdue (due 16 minutes ago, queued two hours
  // ago), one sending and due exactly 15 minutes ago (not overdue yet), one due in the future, and attempts in the last
  // 24 hours of each outcome.
  await run("heartbeat", "failed", 10_000, 250);
  await pool.query("DELETE FROM job_runs WHERE job_name = 'missed_run_check'");
  await run("missed_run_check", "succeeded", 90_045, 45);
  await run("email_delivery", "refused_overlap", 5_000, 0);
  await message("pending", 120, 16, [{ outcome: "failed", minutesAgo: 30 }]);
  await message("sending", 20, 15);
  await message("pending", 5, -10);
  await message("sent", 60, 60, [{ outcome: "failed", minutesAgo: 50 }, { outcome: "sent", minutesAgo: 24 * 60 - 1 }]);
  await message("not_sent", 10, 10, [{ outcome: "not_sent", minutesAgo: 9 }]);
  await message("suppressed", 10, 10, [{ outcome: "suppressed", minutesAgo: 8 }, { outcome: "suppressed", minutesAgo: -1 }]);
  page = await call("admin", PAGE);
  assert.ok(page.text.includes('<p class="status-warn" role="status">3 things need attention.</p>'), "on the lateness boundary the check is on time");
  assert.equal(jobRows(page)[1]![3], "On time");
  await pool.query("DELETE FROM job_runs WHERE job_name = 'missed_run_check'");
  await run("missed_run_check", "succeeded", 90_046, 45);
  page = await call("admin", PAGE);
  isOk(page, "html", "trouble");
  assert.ok(page.text.includes('<p class="status-warn" role="status">4 things need attention.</p>'), "failed run, late job, overdue email, failed attempts");
  assert.deepEqual(jobRows(page), [
    ["Worker heartbeat", "12 Mar 2031, 11:59 Kuwait time", "<strong>Failed</strong>", "On time", LINKS.heartbeat],
    ["Late job check", "12 Mar 2031, 11:58 Kuwait time", "Succeeded", "<strong>Late</strong>", LINKS.missed_run_check],
    ["Email delivery", "12 Mar 2031, 11:59 Kuwait time", "Skipped: the previous run was still going", "On time", LINKS.email_delivery]]);
  assert.equal(field(page, "Waiting to send"), "3, the oldest queued 12 Mar 2031, 10:00 Kuwait time");
  assert.equal(field(page, "Overdue"), "<strong>1</strong>");
  assert.deepEqual(attempts(page), ["1", "<strong>2</strong>", "1", "1"], "sent 1, failed 2, not sent 1, suppressed 1 (one in the future)");
  assert.ok(!page.text.includes(SECRET) && !page.text.includes("example.invalid") && !page.text.includes(who.nobody), "no message content, address or recipient");
  assert.doesNotMatch(page.text, /<form|<input|method="post"|flush/i, "nothing to act on, and no cache flush");

  // The JSON carries the same view, exactly.
  const json = await call("admin", PAGE, { accept: "application/json" });
  isOk(json, "json", "the operations JSON");
  assert.deepEqual(JSON.parse(json.text), { status: "ok", checkedAt: new Date(NOW).toISOString(), needsAttention: 4,
    jobs: [
      { name: "heartbeat", late: false, lastRun: { startedAt: ago(10_000).toISOString(), durationMs: 250, outcome: "failed" } },
      { name: "missed_run_check", late: true, lastRun: { startedAt: ago(90_046).toISOString(), durationMs: 45, outcome: "succeeded" } },
      { name: "email_delivery", late: false, lastRun: { startedAt: ago(5_000).toISOString(), durationMs: 0, outcome: "refused_overlap" } }],
    email: { waiting: 3, overdue: 1, oldestWaitingSince: ago(120 * 60_000).toISOString(), last24Hours: { sent: 1, failed: 2, not_sent: 1, suppressed: 1 } } });
  assert.ok(!json.text.includes(SECRET) && !json.text.includes("example.invalid"));

  // Each job's own page and JSON.
  const detail = await call("admin", `${PAGE}/jobs/heartbeat`);
  isOk(detail, "html", "the heartbeat page");
  assert.ok(detail.text.includes("<h1>Worker heartbeat</h1>"));
  assert.equal(field(detail, "Last run started"), "12 Mar 2031, 11:59 Kuwait time");
  assert.equal(field(detail, "Duration"), "250 ms");
  assert.equal(field(detail, "Outcome"), "Failed");
  assert.equal(field(detail, "Schedule"), "On time");
  assert.ok(detail.text.includes(`<a class="text-link" href="${PAGE}">Back to operations</a>`));
  const late = await call("admin", `${PAGE}/jobs/missed_run_check`);
  assert.ok(late.text.includes("<h1>Late job check</h1>"));
  assert.equal(field(late, "Schedule"), "Late");
  assert.equal(field(late, "Duration"), "45 ms");
  assert.equal(field(await call("admin", `${PAGE}/jobs/email_delivery`), "Outcome"), "Skipped: the previous run was still going");
  const detailJson = await call("admin", `${PAGE}/jobs/missed_run_check`, { accept: "application/json" });
  isOk(detailJson, "json", "a job's JSON");
  assert.deepEqual(JSON.parse(detailJson.text), { status: "ok", checkedAt: new Date(NOW).toISOString(),
    job: { name: "missed_run_check", late: true, lastRun: { startedAt: ago(90_046).toISOString(), durationMs: 45, outcome: "succeeded" } } });

  // HEAD answers like GET, with no body.
  for (const [path, accept] of [[PAGE, "text/html"], [`${PAGE}/jobs/heartbeat`, "text/html"], [PAGE, "application/json"]] as const) {
    const head = await call("admin", path, { method: "HEAD", accept });
    isOk(head, accept === "text/html" ? "html" : "json", `HEAD ${path} ${accept}`);
    assert.equal(head.text, "");
  }
  const trouble = await tables();
  await call("admin", PAGE); await call("admin", `${PAGE}/jobs/heartbeat`, { accept: "application/json" });
  assert.equal(await tables(), trouble, "reading the page and a job writes nothing");
});

test("OPERATIONS_ACCEPT_DENIED anyone but an operator admin, any action and any other path get the not-found answer, and an admin whose grant is taken back loses the page at once", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const call = await gateway(t);
  const start = await tables();

  for (const persona of ["staff", "companyAdmin", "nobody", "unknown", null] as const) for (const path of [PAGE, `${PAGE}/jobs/heartbeat`]) {
    for (const accept of ["text/html", "application/json"]) isNotFound(await call(persona, path, { accept }), accept, `${path} ${accept} as ${persona ?? "signed out"}`);
    assert.equal((await call(persona, path, { method: "HEAD" })).status, 404, `HEAD ${path} as ${persona ?? "signed out"}`);
  }

  // No action, not even for the admin: no flush, no rerun, no retry.
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) for (const path of [PAGE, `${PAGE}/jobs/heartbeat`]) {
    for (const accept of ["text/html", "application/json"]) isNotFound(await call("admin", path, { method, accept }), accept, `${method} ${path} ${accept}`);
  }

  // Paths the page does not serve: a job that does not exist, a name of the wrong shape, a query on a job, a deeper
  // path, an empty name, the bare jobs path, a name that does not decode, and a lookalike path.
  for (const path of [`${PAGE}/jobs/payroll`, `${PAGE}/jobs/Heartbeat`, `${PAGE}/jobs/heartbeat?raw=1`, `${PAGE}/jobs/heartbeat/runs`, `${PAGE}/jobs/`,
    `${PAGE}/jobs`, `${PAGE}/jobs/%E0%A4%A`, `${PAGE}x`, `${PAGE}/heartbeat`]) {
    for (const accept of ["text/html", "application/json"]) isNotFound(await call("admin", path, { accept }), accept, `${path} ${accept}`);
  }
  isOk(await call("admin", PAGE), "html", "the admin afterwards");
  assert.equal(await tables(), start, "no refusal writes anything");

  // The admin loses the page on the very next request once the grant is taken back.
  await authz.revokeMany(who.admin, [{ orgId: ROOT, role: "admin" }] as never);
  for (const path of [PAGE, `${PAGE}/jobs/heartbeat`]) for (const accept of ["text/html", "application/json"]) isNotFound(await call("admin", path, { accept }), accept, `${path} ${accept} after revocation`);
});
