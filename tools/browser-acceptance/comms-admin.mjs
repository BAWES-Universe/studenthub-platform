/**
 * Comms admin pages in a real browser: A-23 /communications/webhooks and A-22 /communications/campaigns.
 *
 * Real Chromium (the Playwright pin) drives the real gateway (createRuntimeLoginFromEnv -> createGatewayServer) over
 * HTTPS with a disposable CA (prepare-tls.mjs), backed by a database of its own on a loopback PostgreSQL server
 * (helpers/isolated-import-database: created fresh, migrated, dropped afterwards). Synthetic data only. Screenshots and
 * evidence.json are written; no cookies, session values, HTML, traces or HAR are recorded. TLS verification stays on.
 * This is synthetic evidence for the forms in a browser, not release verification.
 *
 * Env: COMMS_BROWSER_DATABASE_URL (or DATABASE_URL), BROWSER_ACCEPTANCE_TLS_CERT and _KEY (and HOME with the CA trusted,
 * as prepare-tls.mjs sets), COMMS_BROWSER_ARTIFACTS (default artifacts/comms-browser-acceptance). The pinned Chromium is
 * required; only COMMS_BROWSER_EXECUTABLE (a local run with another Chromium build) lifts the pin, and the evidence says so.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import path from "node:path";

const root = process.cwd();
const output = path.resolve(process.env.COMMS_BROWSER_ARTIFACTS || "artifacts/comms-browser-acceptance");
const WEBHOOKS = "/communications/webhooks", CAMPAIGNS = "/communications/campaigns";
const KEY = Buffer.alloc(32, 9).toString("base64");
const TAG = `cb${randomUUID().slice(0, 8)}`;
const MESSAGE = {
  invalidEndpoint: "The endpoint must be an https:// address of at most 2048 characters, with no user name, password or # part, on a public host (not localhost or a private address).",
  stale: "Another admin changed this webhook after you opened the form. Nothing was saved; review it and try again.",
  campaignDuplicate: "A live campaign already has those UTM values.",
};
const names = [
  ...[390, 1280].flatMap((width) => [`webhooks-layout-${width}`, `campaigns-layout-${width}`]),
  "webhooks-create-edit-remove", "webhooks-refusal-alert", "webhooks-stale-two-tabs", "webhooks-signing-key-and-test-call",
  "webhooks-keyboard-create", "campaigns-create-retire", "campaigns-duplicate-alert", "campaigns-keyboard-create",
  "non-admin-not-found",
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
  await writeFile(path.join(output, "evidence.md"), `# Comms admin browser acceptance\n\n${verdict}Candidate ${evidence.candidateSha}, Chromium ${evidence.chromiumVersion} (pinned: ${evidence.pinnedChromium}).\n\n${lines.join("\n")}\n`);
};

try {
  evidence.candidateSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  if (process.env.BROWSER_ACCEPTANCE_SHA) assert.equal(evidence.candidateSha, process.env.BROWSER_ACCEPTANCE_SHA, "the checkout is the requested candidate");
  if (process.argv.includes("--initialize-report")) { evidence.blocker = "Browser execution has not started; see the workflow steps."; await report(); process.exit(0); }

  const require = createRequire(import.meta.url);
  evidence.playwrightVersion = JSON.parse(await readFile(require.resolve("playwright/package.json"), "utf8")).version;
  const manifest = JSON.parse(await readFile(path.join(path.dirname(require.resolve("playwright-core/package.json")), "browsers.json"), "utf8"));
  evidence.expectedChromiumVersion = manifest.browsers.find((b) => b.name === "chromium").browserVersion;
  const { chromium } = await import("playwright");
  const pg = (await import("pg")).default;
  const { createOrganization, createPrincipal } = await import("@studenthub/contracts");
  const { PostgresAuthzStore, PostgresLoginStore } = await import("@studenthub/db");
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
  if (!record.given) { const honoured = await honourHandedOverDatabases(output, base, "comms_browser_"); if (honoured.length) evidence.honouredHandoffs = honoured; }
  settleRunDatabase = () => record.settle(DROP_SETTLE_MS, (name, server) => databaseAbsent(base, name, server));
  cleanups.push(() => record.finish());
  try { db = await isolatedImportDatabase(base, "run", (drop) => cleanups.push(record.dropStep(drop, (name, server) => databaseAbsent(base, name, server))), "comms_browser_", record.given, record.onCreated, undefined, record.hooks); } finally { console.log = log; }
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
    DATABASE_URL: db.own(db.url), OIDC_ISSUER: "https://synthetic-provider.invalid", OIDC_CLIENT_ID: "synthetic-comms-browser",
    OIDC_CLIENT_SECRET: "synthetic-unused-not-a-provider-credential", OIDC_CALLBACK_URL: `${baseURL}/login/callback`,
    OIDC_AUTHORIZATION_URL: "https://synthetic-provider.invalid/authorize", OIDC_TOKEN_URL: "https://synthetic-provider.invalid/token",
    OIDC_JWKS_URL: "https://synthetic-provider.invalid/jwks", LOGIN_ALLOWED_RETURN_URLS: `${baseURL}/workspace`, WEBHOOK_SIGNING_KEY: KEY,
  });
  assert.ok(runtime, "the complete runtime is constructed");
  cleanups.push(() => runtime.close());
  gateway = createGatewayServer(undefined, undefined, undefined, runtime.application);

  // People: the one operator admin (one root admin can exist) and operator staff, each with a session of their own.
  const persona = async (prefix, grants) => {
    const id = `${TAG}-${prefix}-${randomUUID()}`;
    await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `Person ${prefix} ${TAG}`, email: `${id}@example.invalid` }));
    await authz.grantMany(id, grants);
    const session = (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
    await logins.sessions.put({ id: session, personId: id });
    return { id, cookie: { name: "__Host-studenthub_session", value: session, domain: "localhost", path: "/", secure: true, httpOnly: true, sameSite: "Lax" } };
  };
  const admin = await persona("admin", [{ orgId: "root", role: "admin", scope: "subtree" }]);
  const staff = await persona("staff", [{ orgId: "root", role: "staff", scope: "subtree" }]);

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
  /** Submits by clicking `button` and returns the status of the POST's final document (after any redirect). */
  const submit = async (page, button) => {
    const [response] = await Promise.all([page.waitForNavigation(), button.click()]);
    return response.status();
  };
  const noOverflow = async (page) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "no horizontal overflow of the document");
  const alertText = (page) => page.locator('p[role="alert"]').innerText();
  const shot = async (page, name) => { await page.screenshot({ path: path.join(output, `${name}.png`), fullPage: true, animations: "disabled" }); return `${name}.png`; };
  const count = async (sql, args = []) => (await pool.query(sql, args)).rows[0].n;
  const webhookRow = (page, endpoint) => page.locator("tr").filter({ has: page.locator("code", { hasText: endpoint }) }).first();
  const newWebhookForm = (page) => page.locator("h2", { hasText: "New webhook" }).locator("xpath=following-sibling::form[1]");
  const newCampaignForm = (page) => page.locator("h2", { hasText: "New campaign" }).locator("xpath=following-sibling::form[1]");
  const createWebhook = async (page, event, endpoint, method = "POST") => {
    const form = newWebhookForm(page);
    await form.locator('select[name="event"]').selectOption(event);
    await form.locator('input[name="endpoint"]').fill(endpoint);
    await form.locator('select[name="method"]').selectOption(method);
    return submit(page, form.getByRole("button", { name: "Create" }));
  };
  const endpointFor = (label) => `https://hooks.example.com/${TAG}/${label}-${randomUUID().slice(0, 8)}`;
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

  await run("webhooks-create-edit-remove", async () => {
    const { page, status } = await visit(await open(admin), WEBHOOKS);
    assert.equal(status, 200, "the admin gets the page");
    const endpoint = endpointFor("edit");
    assert.equal(await createWebhook(page, "Candidate Invited", endpoint), 200, "create: the redirect lands on the page");
    assert.equal(new URL(page.url()).pathname, WEBHOOKS, "create: back on the webhooks page");
    const row = webhookRow(page, endpoint);
    await row.waitFor();
    assert.deepEqual((await row.locator("td").allInnerTexts()).slice(0, 3), ["Candidate Invited", endpoint, "POST"], "create: the row shows the event, endpoint and method");
    await row.locator("summary", { hasText: "Edit" }).click();
    const edit = row.locator("form", { has: page.locator('input[name="action"][value="update"]') });
    await edit.locator('select[name="method"]').selectOption("PUT");
    assert.equal(await submit(page, edit.getByRole("button", { name: "Save" })), 200, "edit: back on the page");
    assert.equal(await count("SELECT count(*)::int n FROM comms_webhooks WHERE endpoint = $1 AND method = 'PUT' AND version = 2 AND removed_at IS NULL", [endpoint]), 1, "edit: stored at version 2");
    await webhookRow(page, endpoint).locator("summary", { hasText: "Edit" }).click();
    assert.equal(await submit(page, webhookRow(page, endpoint).getByRole("button", { name: "Remove" })), 200, "remove: back on the page");
    const removed = page.locator("h2", { hasText: "Removed" }).locator("xpath=following-sibling::*[1]").locator("tr.removed", { has: page.locator("code", { hasText: endpoint }) });
    await removed.waitFor();
    assert.ok((await removed.innerText()).includes("Removed"), "remove: the row is listed under Removed");
    assert.equal(await removed.locator("form").count(), 0, "remove: the removed row has no form");
    assert.equal(await count("SELECT count(*)::int n FROM comms_webhooks WHERE endpoint = $1 AND removed_at IS NOT NULL AND version = 3", [endpoint]), 1, "remove: kept, removed at version 3");
    return { screenshot: await shot(page, "webhooks-create-edit-remove") };
  });

  await run("webhooks-refusal-alert", async () => {
    const { page } = await visit(await open(admin), WEBHOOKS);
    const before = await count("SELECT count(*)::int n FROM comms_webhooks");
    assert.equal(await createWebhook(page, "Candidate Invited", "https://10.1.2.3/hook"), 400, "a private address: refused with 400");
    assert.equal(await alertText(page), MESSAGE.invalidEndpoint, "the alert says why");
    assert.equal(await count("SELECT count(*)::int n FROM comms_webhooks"), before, "nothing is stored");
    return { screenshot: await shot(page, "webhooks-refusal-alert") };
  });

  await run("webhooks-stale-two-tabs", async () => {
    const context = await open(admin);
    const { page: first } = await visit(context, WEBHOOKS);
    const endpoint = endpointFor("stale");
    assert.equal(await createWebhook(first, "Fulltimer Created", endpoint), 200, "fixture: created");
    const { page: second } = await visit(context, WEBHOOKS);
    for (const page of [first, second]) await webhookRow(page, endpoint).locator("summary", { hasText: "Edit" }).click();
    const formOf = (page) => webhookRow(page, endpoint).locator("form", { has: page.locator('input[name="action"][value="update"]') });
    await formOf(first).locator('select[name="method"]').selectOption("PUT");
    assert.equal(await submit(first, formOf(first).getByRole("button", { name: "Save" })), 200, "the first tab saves");
    await formOf(second).locator('select[name="event"]').selectOption("Fulltimer Updated");
    assert.equal(await submit(second, formOf(second).getByRole("button", { name: "Save" })), 409, "the second tab's older form is a conflict");
    assert.equal(await alertText(second), MESSAGE.stale, "the alert says another admin changed it");
    assert.deepEqual((await webhookRow(second, endpoint).locator("td").allInnerTexts()).slice(0, 3), ["Fulltimer Created", endpoint, "PUT"], "the page shows the webhook as it is now");
    assert.equal(await count("SELECT count(*)::int n FROM comms_webhooks WHERE endpoint = $1 AND event = 'Fulltimer Created' AND method = 'PUT' AND version = 2", [endpoint]), 1, "only the first tab's change is stored");
    return { screenshot: await shot(second, "webhooks-stale-two-tabs") };
  });

  await run("webhooks-signing-key-and-test-call", async () => {
    const { page } = await visit(await open(admin), WEBHOOKS);
    const endpoint = endpointFor("test");
    assert.equal(await createWebhook(page, "Expense Added", endpoint), 200, "fixture: created");
    const row = webhookRow(page, endpoint);
    await row.locator("summary", { hasText: "Signing key" }).click();
    assert.match(await row.locator("details", { has: page.locator("summary", { hasText: "Signing key" }) }).locator("code").last().innerText(), /^[A-Za-z0-9_-]{43}$/, "the signing key is shown (base64url, 32 bytes)");
    assert.equal(await submit(page, row.getByRole("button", { name: "Send a test call" })), 200, "test call: back on the page");
    const after = webhookRow(page, endpoint);
    await after.locator("summary", { hasText: "Latest calls (1)" }).click();
    assert.ok((await after.innerText()).includes("Queued"), "the call is listed as queued");
    assert.equal(await count("SELECT count(*)::int n FROM comms_webhook_deliveries d JOIN comms_webhooks w ON w.id = d.webhook_id WHERE w.endpoint = $1 AND d.status = 'pending' AND d.event = 'Test event'", [endpoint]), 1, "one test call is queued");
    return { screenshot: await shot(page, "webhooks-signing-key-and-test-call") };
  });

  await run("webhooks-keyboard-create", async () => {
    const { page } = await visit(await open(admin), WEBHOOKS);
    const form = newWebhookForm(page), endpoint = endpointFor("keys");
    // Keyboard only: type-ahead in the event list, type the endpoint, then Enter submits the form.
    await form.locator('select[name="event"]').focus();
    await page.keyboard.type("Campaign Created");
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("name")), "endpoint", "Tab moves from the event to the endpoint");
    await page.keyboard.type(endpoint);
    const [response] = await Promise.all([page.waitForNavigation(), page.keyboard.press("Enter")]);
    assert.equal(response.status(), 200, "Enter submits and lands on the page");
    assert.deepEqual((await webhookRow(page, endpoint).locator("td").allInnerTexts()).slice(0, 3), ["Campaign Created", endpoint, "POST"], "the keyboard-made webhook is listed");
  });

  const fillCampaign = async (form, values) => { for (const [name, value] of Object.entries(values)) await form.locator(`input[name="${name}"]`).fill(value); };
  const campaignValues = (label) => { const n = randomUUID().slice(0, 8); return { utmSource: `${label}-src-${n}`, utmMedium: `${label}-med-${n}`, utmCampaign: `${label}-camp-${n}` }; };
  const campaignRow = (page, campaign) => page.locator("tr").filter({ has: page.locator("td", { hasText: campaign }) }).first();

  await run("campaigns-create-retire", async () => {
    const { page, status } = await visit(await open(admin), CAMPAIGNS);
    assert.equal(status, 200, "the page loads");
    const values = campaignValues("retire");
    const form = newCampaignForm(page);
    await fillCampaign(form, { ...values, investment: "12.5" });
    assert.equal(await submit(page, form.getByRole("button", { name: "Create" })), 200, "create: back on the page");
    const row = campaignRow(page, values.utmCampaign);
    assert.deepEqual((await row.locator("td").allInnerTexts()).slice(0, 6), [values.utmSource, values.utmMedium, values.utmCampaign, "—", "—", "12.500"], "create: the row shows the values and investment");
    await row.locator("summary", { hasText: "Edit" }).click();
    assert.equal(await submit(page, row.getByRole("button", { name: "Retire" })), 200, "retire: back on the page");
    const retired = page.locator("tr.retired").filter({ has: page.locator("td", { hasText: values.utmCampaign }) });
    assert.ok((await retired.innerText()).includes("Retired"), "retire: the row says Retired");
    assert.equal(await retired.locator("form").count(), 0, "retire: no form is left on the row");
    assert.equal(await count("SELECT count(*)::int n FROM marketing_campaigns WHERE utm_campaign = $1 AND retired_at IS NOT NULL", [values.utmCampaign]), 1, "retire: stored as retired");
    return { screenshot: await shot(page, "campaigns-create-retire") };
  });

  await run("campaigns-duplicate-alert", async () => {
    const { page } = await visit(await open(admin), CAMPAIGNS);
    const values = campaignValues("dup");
    await fillCampaign(newCampaignForm(page), values);
    assert.equal(await submit(page, newCampaignForm(page).getByRole("button", { name: "Create" })), 200, "fixture: created");
    await fillCampaign(newCampaignForm(page), values);
    assert.equal(await submit(page, newCampaignForm(page).getByRole("button", { name: "Create" })), 400, "the same values again: refused with 400");
    assert.equal(await alertText(page), MESSAGE.campaignDuplicate, "the alert says why");
    assert.equal(await count("SELECT count(*)::int n FROM marketing_campaigns WHERE utm_campaign = $1", [values.utmCampaign]), 1, "one campaign is stored");
    return { screenshot: await shot(page, "campaigns-duplicate-alert") };
  });

  await run("campaigns-keyboard-create", async () => {
    const { page } = await visit(await open(admin), CAMPAIGNS);
    const values = campaignValues("keys");
    await newCampaignForm(page).locator('input[name="utmSource"]').focus();
    await page.keyboard.type(values.utmSource);
    await page.keyboard.press("Tab"); await page.keyboard.type(values.utmMedium);
    await page.keyboard.press("Tab"); await page.keyboard.type(values.utmCampaign);
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("name")), "utmCampaign", "Tab follows the form's order");
    const [response] = await Promise.all([page.waitForNavigation(), page.keyboard.press("Enter")]);
    assert.equal(response.status(), 200, "Enter submits and lands on the page");
    assert.equal(await campaignRow(page, values.utmCampaign).count(), 1, "the keyboard-made campaign is listed");
  });

  for (const width of [390, 1280]) {
    for (const [label, route, heading] of [["webhooks", WEBHOOKS, "Webhooks"], ["campaigns", CAMPAIGNS, "Marketing campaigns"]]) {
      await run(`${label}-layout-${width}`, async () => {
        const { page, status } = await visit(await open(admin, width), route);
        assert.equal(status, 200, "the page loads");
        await page.getByRole("heading", { level: 1, name: heading }).waitFor();
        await noOverflow(page);
        // The shared page margin: the heading does not touch the screen's left edge.
        assert.ok(await page.getByRole("heading", { level: 1 }).evaluate((h) => h.getBoundingClientRect().left >= 16), "the page keeps its margin");
        // No word is broken mid-word: each column heading and each event or method cell stays on one line.
        const broken = await page.evaluate(() => [...document.querySelectorAll("main table thead th, main table td")]
          .filter((cell) => cell.children.length === 0 && cell.textContent.trim() && !cell.textContent.trim().includes(" ") && cell.getClientRects().length)
          .filter((cell) => { const range = document.createRange(); range.selectNodeContents(cell); return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size > 1; })
          .map((cell) => cell.textContent.trim()));
        assert.deepEqual(broken, [], `no single-word cell wraps onto a second line (wrapped: ${broken.slice(0, 5).join(", ")})`);
        return { screenshot: await shot(page, `${label}-layout-${width}`) };
      });
    }
  }

  await run("non-admin-not-found", async () => {
    const context = await open(staff);
    const webhooks = await visit(context, WEBHOOKS);
    assert.equal(webhooks.status, 404, "operator staff get not found for webhooks");
    await webhooks.page.getByRole("heading", { level: 1, name: "Not found" }).waitFor();
    assert.equal(await webhooks.page.locator("form").count(), 0, "and no form");
    const outsider = await persona("candidate", [{ orgId: "root", role: "candidate", scope: "self" }]);
    const campaigns = await visit(await open(outsider), CAMPAIGNS);
    assert.equal(campaigns.status, 404, "a candidate gets not found for campaigns");
    return { screenshot: await shot(webhooks.page, "non-admin-not-found") };
  });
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
  process.stdout.write(`comms admin browser acceptance: ${failed.length} of ${evidence.cases.length} not passed${evidence.blocker ? `; blocker: ${evidence.blocker}` : ""}${evidence.cleanupFailure ? `; cleanup: ${evidence.cleanupFailure}` : ""}\n`);
  process.exit(1);
}
process.stdout.write(`comms admin browser acceptance: ${evidence.cases.length}/${evidence.cases.length} passed\n`);
