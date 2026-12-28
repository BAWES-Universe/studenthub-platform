/**
 * Reports pages in a real browser: A-24 /reports/operations, A-25 /workspace/statistics (with the firing hit map, a
 * company's detail and the spike email switch) and A-31 /reports/revenue (with a month page).
 *
 * Real Chromium (the Playwright pin) drives the real gateway (createRuntimeLoginFromEnv -> createGatewayServer) over
 * HTTPS with a disposable CA (prepare-tls.mjs), backed by a database of its own on a loopback PostgreSQL server
 * (helpers/isolated-import-database: created fresh, migrated, dropped afterwards). Synthetic data only, dated from the
 * run's own Kuwait day. Screenshots and evidence.json are written; no cookies, session values, HTML, traces or HAR are
 * recorded. TLS verification stays on. This is synthetic evidence for the pages in a browser, not release verification.
 *
 * Env: COMMS_BROWSER_DATABASE_URL (or DATABASE_URL), BROWSER_ACCEPTANCE_TLS_CERT and _KEY (and HOME with the CA trusted,
 * as prepare-tls.mjs sets), COMMS_REPORTS_BROWSER_ARTIFACTS (default artifacts/comms-reports-browser-acceptance). The
 * pinned Chromium is required; only COMMS_BROWSER_EXECUTABLE (a local run with another Chromium build) lifts the pin,
 * and the evidence says so.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import path from "node:path";

const root = process.cwd();
const output = path.resolve(process.env.COMMS_REPORTS_BROWSER_ARTIFACTS || "artifacts/comms-reports-browser-acceptance");
const OPERATIONS = "/reports/operations", STATISTICS = "/workspace/statistics", FIRINGS = "/workspace/statistics/firings", REVENUE = "/reports/revenue";
const TAG = `rb${randomUUID().slice(0, 8)}`;
const COMPANY = `Spike Trading ${TAG}`;
const PAGES = [["operations", OPERATIONS, "Operations"], ["statistics", STATISTICS, "Statistics"], ["firings", FIRINGS, "Placements ended per company"], ["revenue", REVENUE, "Revenue"]];
const names = [
  ...[390, 1280].flatMap((width) => PAGES.map(([label]) => `${label}-layout-${width}`)),
  "operations-links", "statistics-to-company-detail", "statistics-spike-email-on-off", "statistics-keyboard",
  "revenue-month-page", "refused-not-found",
];
const evidence = {
  schemaVersion: 1, syntheticOnly: true, candidateSha: null, playwrightVersion: null, chromiumVersion: null, expectedChromiumVersion: null,
  pinnedChromium: null, startedAt: new Date().toISOString(), cases: names.map((name) => ({ name, status: "NOT_RUN" })),
  policy: "Synthetic data only. No cookies, session values, HTML dumps, traces or HAR recorded. TLS verification enabled.",
};
const cleanups = [];
// Every cleanup wait is bounded, so a hung Chromium cannot stop the database drop, the browser close or the report.
// The bound is 60 s; only a control lowers it (COMMS_BROWSER_CLEANUP_BOUND_MS, 100 to 600000 ms).
const CLEANUP_BOUND_MS = (() => {
  const value = process.env.COMMS_BROWSER_CLEANUP_BOUND_MS;
  if (value === undefined || value === "") return 60_000;
  assert.ok(/^[1-9][0-9]{2,5}$/.test(value) && Number(value) <= 600_000, "COMMS_BROWSER_CLEANUP_BOUND_MS is 100 to 600000 ms");
  return Number(value);
})();
// After the bounded cleanup, the run still holds its database drop: it waits up to this long more for the drop in flight,
// then checks the catalog by exact name, and without proof hands the database over in its record (run-database.ts). The
// wait is 120 s; only a control lowers it (COMMS_BROWSER_DROP_SETTLE_MS, 100 to 600000 ms).
const DROP_SETTLE_MS = (() => {
  const value = process.env.COMMS_BROWSER_DROP_SETTLE_MS;
  if (value === undefined || value === "") return 120_000;
  assert.ok(/^[1-9][0-9]{2,5}$/.test(value) && Number(value) <= 600_000, "COMMS_BROWSER_DROP_SETTLE_MS is 100 to 600000 ms");
  return Number(value);
})();
// Set once the run's record exists: settles the run's database before the report (see the outer finally).
let settleRunDatabase;
/**
 * Settles as `work` does, or rejects with `what` "did not finish within N s" once the bound passes. The timer is cleared
 * as soon as the race settles, so it never outlives the wait. It is not unref'd: a hung close must still reach the bound
 * even when nothing else keeps the process alive.
 */
const within = (work, what) => {
  let timer;
  const bound = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not finish within ${CLEANUP_BOUND_MS / 1000} s`)), CLEANUP_BOUND_MS); });
  return Promise.race([Promise.resolve().then(work), bound]).finally(() => clearTimeout(timer));
};
let browser;
const report = async () => {
  await mkdir(output, { recursive: true });
  evidence.finishedAt = new Date().toISOString();
  // A blocker or a cleanup failure makes the whole run invalid, whatever the cases say: evidence.json records it as
  // valid: false, and the Markdown says so first.
  const invalid = [evidence.blocker && `Blocker: ${evidence.blocker}`, evidence.cleanupFailure && `Cleanup failure: ${evidence.cleanupFailure}`].filter(Boolean);
  evidence.valid = invalid.length === 0;
  await writeFile(path.join(output, "evidence.json"), JSON.stringify(evidence, null, 2) + "\n");
  const lines = evidence.cases.map((c) => `- ${c.status} ${c.name}${c.screenshot ? ` (${c.screenshot})` : ""}${c.error ? `: ${c.error}` : ""}`);
  const verdict = invalid.length ? `**Run invalid.** ${invalid.join(" ")}\n\n` : "";
  await writeFile(path.join(output, "evidence.md"), `# Reports browser acceptance\n\n${verdict}Candidate ${evidence.candidateSha}, Chromium ${evidence.chromiumVersion} (pinned: ${evidence.pinnedChromium}).\n\n${lines.join("\n")}\n`);
};

/** The Kuwait day (YYYY-MM-DD) of `date`, and whole months before it as YYYY-MM. */
const kuwaitDay = (date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kuwait" }).format(date);
const monthsBefore = (day, n) => { const [y, m] = day.split("-").map(Number); const d = new Date(Date.UTC(y, m - 1 - n, 1)); return d.toISOString().slice(0, 7); };
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const monthName = (month) => `${MONTH_NAMES[Number(month.slice(5)) - 1]} ${month.slice(0, 4)}`;

try {
  evidence.candidateSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  if (process.env.BROWSER_ACCEPTANCE_SHA) assert.equal(evidence.candidateSha, process.env.BROWSER_ACCEPTANCE_SHA, "the checkout is the requested candidate");
  if (process.argv.includes("--initialize-report")) { evidence.blocker = "Browser execution has not started; see the workflow steps."; await report(); process.exit(0); }

  const require = createRequire(import.meta.url);
  evidence.playwrightVersion = JSON.parse(await readFile(require.resolve("playwright/package.json"), "utf8")).version;
  const manifest = JSON.parse(await readFile(path.join(path.dirname(require.resolve("playwright-core/package.json")), "browsers.json"), "utf8"));
  evidence.expectedChromiumVersion = manifest.browsers.find((b) => b.name === "chromium").browserVersion;
  const { chromium } = await import("playwright");
  const { createOrganization, createPrincipal } = await import("@studenthub/contracts");
  const { PostgresAuthzStore, PostgresLoginStore } = await import("@studenthub/db");
  const { PostgresTransferInvoiceEffects } = await import("@studenthub/db/billing");
  const { TransferLifecycleService } = await import("../../dist/packages/payroll/src/transfer-lifecycle.js");
  const { PostgresTransferLifecycleStore } = await import("../../dist/packages/db/src/payroll/postgres-transfer-lifecycle-store.js");
  const { createRuntimeLoginFromEnv } = await import("../../dist/apps/gateway/src/login-runtime.js");
  const { createGatewayServer } = await import("../../dist/apps/gateway/src/index.js");
  const { isolatedImportDatabase } = await import("../../dist/packages/db/test/helpers/isolated-import-database.js");

  // The database: a fresh one of this run's own, on a loopback server only.
  const base = process.env.COMMS_BROWSER_DATABASE_URL || process.env.DATABASE_URL;
  assert.ok(base, "COMMS_BROWSER_DATABASE_URL (a disposable loopback PostgreSQL) is required");
  // The effective endpoint, not only the authority: no ?host=/?hostaddr=/service override, no PGHOST elsewhere.
  const { assertLoopbackDatabase } = await import("../../dist/tools/browser-acceptance/src/loopback-database.js");
  assertLoopbackDatabase(base);
  const log = console.log; console.log = () => {};
  // The drop is registered the moment the helper hands it over (before CREATE DATABASE), so a failed migration or setup
  // still drops the database.
  let db;
  // A supervisor (the close control) may hand over the exact database name, and asks for evidence once this run created it;
  // recordedRunDatabase passes both through.
  const { recordedRunDatabase, databaseAbsent, honourHandedOverDatabases } = await import("../../dist/tools/browser-acceptance/src/run-database.js");
  // The run records its database's exact name in a new file of its own in the output folder the moment its CREATE
  // commits, and marks it dropped once its own drop succeeds (tools/browser-acceptance/src/run-database.ts).
  const record = recordedRunDatabase(output, TAG);
  // A direct run (no supervisor) first honours what earlier direct runs handed over in this output folder: each record
  // there with handoff: true, made on this same server, names one database of this runner's, dropped by that exact name
  // and checked gone.
  if (!record.given) { const honoured = await honourHandedOverDatabases(output, base, "comms_reports_browser_"); if (honoured.length) evidence.honouredHandoffs = honoured; }
  settleRunDatabase = () => record.settle(DROP_SETTLE_MS, (name, server) => databaseAbsent(base, name, server));
  cleanups.push(() => record.finish());
  try { db = await isolatedImportDatabase(base, "run", (drop) => cleanups.push(record.dropStep(drop, (name, server) => databaseAbsent(base, name, server))), "comms_reports_browser_", record.given, record.onCreated, undefined, record.hooks); } finally { console.log = log; }
  const pool = db.pool, authz = new PostgresAuthzStore(pool);
  const logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  cleanups.push(() => logins.close?.());
  await authz.upsertOrganization(createOrganization({ id: "root", name: "StudentHub" }));

  // The gateway over HTTPS on localhost, with the disposable certificate.
  const certPath = process.env.BROWSER_ACCEPTANCE_TLS_CERT, keyPath = process.env.BROWSER_ACCEPTANCE_TLS_KEY;
  assert.ok(certPath && keyPath, "BROWSER_ACCEPTANCE_TLS_CERT and BROWSER_ACCEPTANCE_TLS_KEY are required (prepare-tls.mjs)");
  let gateway;
  const server = createServer({ cert: await readFile(certPath), key: await readFile(keyPath) }, (req, res) => gateway.emit("request", req, res));
  cleanups.push(async () => { server.closeAllConnections(); if (server.listening) await new Promise((resolve) => server.close(resolve)); });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "localhost", resolve); });
  const baseURL = `https://localhost:${server.address().port}`;
  const runtime = createRuntimeLoginFromEnv({
    DATABASE_URL: db.own(db.url), OIDC_ISSUER: "https://synthetic-provider.invalid", OIDC_CLIENT_ID: "synthetic-reports-browser",
    OIDC_CLIENT_SECRET: "synthetic-unused-not-a-provider-credential", OIDC_CALLBACK_URL: `${baseURL}/login/callback`,
    OIDC_AUTHORIZATION_URL: "https://synthetic-provider.invalid/authorize", OIDC_TOKEN_URL: "https://synthetic-provider.invalid/token",
    OIDC_JWKS_URL: "https://synthetic-provider.invalid/jwks", LOGIN_ALLOWED_RETURN_URLS: `${baseURL}/workspace`,
  });
  assert.ok(runtime, "the complete runtime is constructed");
  cleanups.push(() => runtime.close());
  gateway = createGatewayServer(undefined, undefined, undefined, runtime.application);

  // People: the one operator admin, operator staff, operator finance and a candidate, each with a session of their own.
  const principal = async (prefix) => {
    const id = `${TAG}-${prefix}-${randomUUID()}`;
    await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `Person ${prefix} ${TAG}`, email: `${id}@example.invalid` }));
    return id;
  };
  const persona = async (prefix, grants) => {
    const id = await principal(prefix);
    await authz.grantMany(id, grants);
    const session = (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
    await logins.sessions.put({ id: session, personId: id });
    return { id, cookie: { name: "__Host-studenthub_session", value: session, domain: "localhost", path: "/", secure: true, httpOnly: true, sameSite: "Lax" } };
  };
  const admin = await persona("admin", [{ orgId: "root", role: "admin", scope: "subtree" }]);
  const staff = await persona("staff", [{ orgId: "root", role: "staff", scope: "subtree" }]);
  const finance = await persona("finance", [{ orgId: "root", role: "finance", scope: "subtree" }]);
  const candidate = await persona("candidate", [{ orgId: "root", role: "candidate", scope: "self" }]);

  // The fixture, dated from the run's own Kuwait day. One company, under the root organization, with a store. Its
  // placements (one person each, as placements of one person may not overlap): five ending today and one at the end of last month: six over twelve months is an average of 0.5, so this
  // month (5) is marked "more than twice the average" and last month (1) "more than the average".
  // One Kuwait day for the whole run. The pages read the live clock (Operations names today, the hit map's columns end
  // at this month), so the fixture's day must still be today when the last case runs. A run that starts within
  // NEAR_MIDNIGHT_MS of Kuwait midnight waits for the new day first (a run takes about a minute), and the day is read
  // again after the cases: if it changed anyway, the run fails with a blocker that says so, never a misleading case.
  const NEAR_MIDNIGHT_MS = 10 * 60_000;
  const untilKuwaitMidnight = () => { const now = Date.now(); const day = kuwaitDay(new Date(now)); let t = now; while (kuwaitDay(new Date(t)) === day) t += 60_000; return t - now; };
  // One reading serves both the check and the wait: reading twice could straddle midnight and wait a whole day.
  const toMidnight = untilKuwaitMidnight();
  if (toMidnight <= NEAR_MIDNIGHT_MS) await new Promise((resolve) => setTimeout(resolve, toMidnight + 30_000));
  const today = kuwaitDay(new Date()), thisMonth = today.slice(0, 7), lastMonth = monthsBefore(today, 1);
  const company = { id: `${TAG}-company`, shop: randomUUID() };
  await authz.upsertOrganization(createOrganization({ id: company.id, name: COMPANY, parentOrgId: "root" }));
  await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,'Mall',$3,$3)", [company.shop, company.id, "a".repeat(64)]);
  const placed = await principal("placed");
  const lastDay = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1, 0)).toISOString().slice(0, 10);
  for (const end of [today, today, today, today, today, lastDay]) {
    await pool.query(`INSERT INTO work_assignments(id,person_principal_id,org_id,store_id,contract_resolution,start_date,end_date,source,created_by)
      VALUES($1,$2,$3,$4,'{}','1988-01-01',$5,'staff',$6)`, [randomUUID(), await principal("placed"), company.id, company.shop, end, staff.id]);
  }
  // Revenue: two transfers in a currency of the run's own for last month's pay period, moved through the pay lane's own
  // lifecycle (fixture only: the policy allows every move; who may read the report is the real gateway wiring).
  const currency = Array.from({ length: 3 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join("");
  const lifecycle = new TransferLifecycleService(new PostgresTransferLifecycleStore(pool, { authorize: async () => true, unassignedPersonIds: async () => [] }, new PostgresTransferInvoiceEffects()), () => new Date());
  const transfer = async (lines, ...actions) => {
    const id = randomUUID();
    await pool.query("INSERT INTO pay_transfers(id,company_id,period_start,period_end,currency_code) VALUES($1,$2,$3::date,($3::date + interval '1 month' - interval '1 day')::date,$4)",
      [id, company.id, `${lastMonth}-01`, currency]);
    for (const [candidateTotal, companyTotal] of lines)
      await pool.query(`INSERT INTO pay_transfer_lines(id,transfer_id,person_id,store_id,currency_code,candidate_total,company_total,note,calculation) VALUES($1,$2,$3,$4,$5,$6,$7,'synthetic','{}')`,
        [`line-${randomUUID()}`, id, placed, company.shop, currency, candidateTotal, companyTotal]);
    for (const action of actions) { const moved = await lifecycle.transition({ principalId: finance.id, actingAs: false }, id, action); assert.equal(moved.kind, "changed", `${action}: ${JSON.stringify(moved)}`); }
  };
  await transfer([["10.000", "12.500"]], "lock", "payment_sent");
  await transfer([["2.000", "5.000"], ["1.000", "1.500"]], "lock");

  const executablePath = process.env.COMMS_BROWSER_EXECUTABLE;
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : { channel: "chromium" }) });
  cleanups.push(() => browser.close());
  evidence.chromiumVersion = browser.version();
  evidence.pinnedChromium = !executablePath;
  if (!executablePath) assert.equal(evidence.chromiumVersion, evidence.expectedChromiumVersion, "the installed Chromium is the pinned one");

  const contexts = new Set();
  const open = async (who, width = 1280) => {
    const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: "block" });
    contexts.add(context);
    await context.addCookies([who.cookie]);
    return context;
  };
  const visit = async (context, route) => {
    const page = await context.newPage();
    const response = await page.goto(baseURL + route);
    return { page, status: response.status() };
  };
  /** Follows `trigger` (a click or a key press) and returns the status of the document it lands on. */
  const follow = async (page, trigger) => { const [response] = await Promise.all([page.waitForNavigation(), trigger()]); return response.status(); };
  const pathname = (page) => decodeURIComponent(new URL(page.url()).pathname);
  const noOverflow = async (page) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "no horizontal overflow of the document");
  const shot = async (page, name) => { await page.screenshot({ path: path.join(output, `${name}.png`), fullPage: true, animations: "disabled" }); return `${name}.png`; };
  const subscribed = async (who) => (await pool.query("SELECT count(*)::int n FROM firing_spike_subscriptions WHERE principal_id = $1", [who.id])).rows[0].n;
  const companyRow = (page) => page.locator("tr").filter({ has: page.locator("th", { hasText: COMPANY }) }).first();
  const run = async (name, work) => {
    const entry = evidence.cases.find((c) => c.name === name);
    try { Object.assign(entry, (await work()) ?? {}); entry.status = "PASS"; }
    catch (error) { entry.status = "FAIL"; entry.error = String(error?.message ?? error).split("\n")[0].slice(0, 300); }
    // A context that will not close is a cleanup failure: it makes the whole run invalid, as any other cleanup step does.
    finally {
      for (const context of contexts) await within(() => context.close(), "the close").catch((error) => { evidence.cleanupFailure ??= `closing a browser context in ${name}: ${String(error?.message ?? error).split("\n")[0].slice(0, 200)}`; });
      contexts.clear();
    }
  };
  await mkdir(output, { recursive: true });

  for (const width of [390, 1280]) {
    for (const [label, route, heading] of PAGES) {
      await run(`${label}-layout-${width}`, async () => {
        const { page, status } = await visit(await open(label === "revenue" ? finance : staff, width), route);
        assert.equal(status, 200, "the page loads");
        await page.getByRole("heading", { level: 1, name: heading, exact: true }).waitFor();
        await noOverflow(page);
        // The shared page margin: the heading does not touch the screen's left edge.
        assert.ok(await page.getByRole("heading", { level: 1 }).evaluate((h) => h.getBoundingClientRect().left >= 16), "the page keeps its margin");
        // No word is broken mid-word: every word in a table heading or cell (and in the hiring list) stays on one line,
        // even where the cell wraps between words.
        const broken = await page.evaluate(() => [...document.querySelectorAll("main th, main td, main dt, main dd")].flatMap((cell) => {
          const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT), words = [];
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            for (const match of node.data.matchAll(/\S+/g)) {
              const range = document.createRange(); range.setStart(node, match.index); range.setEnd(node, match.index + match[0].length);
              if (new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size > 1) words.push(match[0]);
            }
          }
          return words;
        }));
        assert.deepEqual(broken, [], `no word in a table breaks across lines (broken: ${broken.slice(0, 5).join(", ")})`);
        return { screenshot: await shot(page, `${label}-layout-${width}`) };
      });
    }
  }

  await run("operations-links", async () => {
    const { page, status } = await visit(await open(staff), OPERATIONS);
    assert.equal(status, 200, "staff get Operations");
    assert.ok((await page.locator("main > p").first().innerText()).includes(`Today, ${today} (Kuwait time).`), "the page names today's Kuwait day");
    const reports = page.locator("h2", { hasText: "Reports" }).locator("xpath=following-sibling::ul[1]");
    assert.equal(await reports.getByRole("link", { name: "Standup", exact: true }).count(), 0, "staff get no Standup link");
    assert.equal(await follow(page, () => reports.getByRole("link", { name: "Statistics", exact: true }).click()), 200, "the Statistics link opens");
    assert.equal(pathname(page), STATISTICS, "on the statistics page");
    const asAdmin = await visit(await open(admin), OPERATIONS);
    const adminReports = asAdmin.page.locator("h2", { hasText: "Reports" }).locator("xpath=following-sibling::ul[1]");
    for (const name of ["Standup", "Staff time"]) assert.equal(await adminReports.getByRole("link", { name, exact: true }).count(), 1, `the operator admin gets ${name}`);
    return { screenshot: await shot(asAdmin.page, "operations-links") };
  });

  await run("statistics-to-company-detail", async () => {
    const { page } = await visit(await open(staff), STATISTICS);
    assert.equal(await follow(page, () => page.getByRole("link", { name: "Placements ended per company, last 12 months" }).click()), 200, "the hit map opens");
    assert.equal(pathname(page), FIRINGS, "on the hit map");
    const row = companyRow(page);
    const cells = await row.locator("td").allInnerTexts();
    assert.equal(cells.length, 14, "twelve months, the total and the average");
    assert.deepEqual([cells[0], cells[1], cells[12], cells[13]], ["5 (more than twice the average)", "1 (more than the average)", "6", "0.5"], `this month is marked danger, last month warning (${thisMonth}, ${lastMonth})`);
    assert.deepEqual(await row.locator("td.danger, td.warning").evaluateAll((tds) => tds.map((td) => td.className)), ["danger", "warning"], "the marks are on the cells");
    assert.equal(await follow(page, () => page.getByRole("link", { name: `View ${COMPANY} ended placements` }).click()), 200, "the company's detail opens");
    assert.equal(pathname(page), `${FIRINGS}/${company.id}`, "on the company's detail");
    await page.getByRole("heading", { level: 1, name: COMPANY }).waitFor();
    const shotName = await shot(page, "statistics-to-company-detail");
    assert.equal(await follow(page, () => page.getByRole("link", { name: "Back to placements ended per company" }).click()), 200, "back to the hit map");
    assert.equal(pathname(page), FIRINGS, "back on the hit map");
    return { screenshot: shotName };
  });

  await run("statistics-spike-email-on-off", async () => {
    const { page } = await visit(await open(staff), FIRINGS);
    assert.equal(await subscribed(staff), 0, "not subscribed at first");
    assert.equal(await follow(page, () => page.getByRole("button", { name: "Email me when a company spikes" }).click()), 200, "turning it on lands back on the hit map");
    assert.equal(pathname(page), FIRINGS, "back on the hit map after the redirect");
    assert.equal(await subscribed(staff), 1, "the subscription is stored");
    await page.getByText("You get an email when a company's month is marked", { exact: false }).waitFor();
    const onShot = await shot(page, "statistics-spike-email-on-off");
    assert.equal(await follow(page, () => page.getByRole("button", { name: "Stop the spike emails" }).click()), 200, "turning it off lands back on the hit map");
    assert.equal(await subscribed(staff), 0, "the subscription is removed");
    assert.equal(await page.getByRole("button", { name: "Email me when a company spikes" }).count(), 1, "the switch offers to turn it on again");
    return { screenshot: onShot };
  });

  await run("statistics-keyboard", async () => {
    const { page } = await visit(await open(staff), STATISTICS);
    // Keyboard only: Tab from the top of the page until the hit map link has focus, then Enter opens it.
    let reached = false;
    for (let i = 0; i < 60 && !reached; i += 1) {
      await page.keyboard.press("Tab");
      reached = await page.evaluate(() => document.activeElement?.textContent === "Placements ended per company, last 12 months");
    }
    assert.ok(reached, "Tab reaches the hit map link");
    assert.equal(await follow(page, () => page.keyboard.press("Enter")), 200, "Enter opens the hit map");
    assert.equal(pathname(page), FIRINGS, "on the hit map");
    await page.getByRole("button", { name: "Email me when a company spikes" }).focus();
    assert.equal(await follow(page, () => page.keyboard.press("Enter")), 200, "Enter on the switch submits it");
    assert.equal(await subscribed(staff), 1, "the keyboard switch is stored");
    await page.getByRole("button", { name: "Stop the spike emails" }).focus();
    assert.equal(await follow(page, () => page.keyboard.press("Space")), 200, "Space on the switch submits it");
    assert.equal(await subscribed(staff), 0, "and turns it off again");
  });

  await run("revenue-month-page", async () => {
    const { page, status } = await visit(await open(finance), REVENUE);
    assert.equal(status, 200, "finance get Revenue");
    const monthRow = page.locator("h3", { hasText: currency }).locator("xpath=following-sibling::div[1]").locator("tr").filter({ has: page.locator("th", { hasText: monthName(lastMonth) }) });
    assert.deepEqual(await monthRow.locator("td").allInnerTexts(), ["2", "19.000", "13.000", "6.000", "12.500"], "last month's row: two transfers, billed, belonging to candidates, gross profit, received");
    assert.equal(await page.getByRole("link", { name: "Back to operations" }).count(), 0, "finance alone get no link to Operations");
    assert.equal(await follow(page, () => page.getByRole("link", { name: `Open ${monthName(lastMonth)} ${currency}` }).click()), 200, "the month page opens");
    assert.equal(pathname(page), `${REVENUE}/${currency}/${lastMonth}`, "on the month page");
    await page.getByRole("heading", { level: 1, name: `${monthName(lastMonth)} — ${currency}` }).waitFor();
    await noOverflow(page);
    const shotName = await shot(page, "revenue-month-page");
    assert.equal(await follow(page, () => page.getByRole("link", { name: "Back to revenue" }).click()), 200, "back to revenue");
    return { screenshot: shotName };
  });

  await run("refused-not-found", async () => {
    const outsider = await open(candidate);
    for (const route of [OPERATIONS, STATISTICS, FIRINGS, REVENUE]) {
      const { page, status } = await visit(outsider, route);
      assert.equal(status, 404, `a candidate gets not found for ${route}`);
      await page.getByRole("heading", { level: 1, name: "Not found" }).waitFor();
      assert.equal(await page.locator("form").count(), 0, `no form on ${route}`);
    }
    const revenue = await visit(await open(staff), REVENUE);
    assert.equal(revenue.status, 404, "operator staff get not found for revenue");
    await revenue.page.getByRole("heading", { level: 1, name: "Not found" }).waitFor();
    return { screenshot: await shot(revenue.page, "refused-not-found") };
  });
  const dayAfter = kuwaitDay(new Date());
  if (dayAfter !== today) throw new Error(`the run crossed Kuwait midnight (${today} to ${dayAfter}), so its cases are not evidence; run it again`);
} catch (error) {
  evidence.blocker = String(error?.message ?? error).split("\n")[0].slice(0, 300);
} finally {
  for (const [index, step] of cleanups.reverse().entries()) {
    try { await within(step, `cleanup step ${index + 1}`); } catch (error) { evidence.cleanupFailure ??= String(error?.message ?? error).slice(0, 300); }
  }
  // The run never reports its database gone without proof: the drop proved, or the exact name checked absent. Otherwise
  // the record hands it over by exact name, and that is this run's cleanup failure.
  if (settleRunDatabase) {
    try {
      const settled = await settleRunDatabase();
      evidence.runDatabase = settled.state;
      if (settled.state === "handed-over") evidence.cleanupFailure = `the run database ${settled.database} is not proved dropped (${settled.reason}); its record hands it over by exact name${evidence.cleanupFailure ? `; first: ${evidence.cleanupFailure}` : ""}`.slice(0, 600);
      if (settled.state === "unresolved") evidence.cleanupFailure = `the run database ${settled.database} may exist and is not proved this run's (${settled.reason})${evidence.cleanupFailure ? `; first: ${evidence.cleanupFailure}` : ""}`.slice(0, 600);
    } catch (error) { evidence.runDatabase = "unknown"; evidence.cleanupFailure ??= `settling the run database: ${String(error?.message ?? error).split("\n")[0].slice(0, 200)}`; }
  }
  await report();
}
const failed = evidence.cases.filter((c) => c.status !== "PASS");
process.stdout.write(evidence.cases.map((c) => `${c.status} ${c.name}${c.error ? `: ${c.error}` : ""}`).join("\n") + "\n");
if (evidence.blocker || evidence.cleanupFailure || failed.length) {
  process.stdout.write(`reports browser acceptance: ${failed.length} of ${evidence.cases.length} not passed${evidence.blocker ? `; blocker: ${evidence.blocker}` : ""}${evidence.cleanupFailure ? `; cleanup: ${evidence.cleanupFailure}` : ""}\n`);
  process.exit(1);
}
process.stdout.write(`reports browser acceptance: ${evidence.cases.length}/${evidence.cases.length} passed\n`);
