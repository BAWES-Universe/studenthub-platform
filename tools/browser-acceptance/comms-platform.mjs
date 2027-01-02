/**
 * Platform pages in a real browser: A-27 /platform/integrations (the register and an entry), A-28 /platform/operations
 * (the jobs and a job's page) and A-29 /platform/events (the dormant event bus, with a preview).
 *
 * Real Chromium (the Playwright pin) drives the real gateway (createRuntimeLoginFromEnv -> createGatewayServer) over
 * HTTPS with a disposable CA (prepare-tls.mjs), backed by a database of its own on a loopback PostgreSQL server
 * (helpers/isolated-import-database: created fresh, migrated, dropped afterwards). Synthetic data only; the run stays on
 * one Kuwait day. Screenshots and evidence.json are written; no cookies, session values, HTML, traces or HAR are
 * recorded. TLS verification stays on. This is synthetic evidence for the pages in a browser, not release verification.
 *
 * Env: COMMS_BROWSER_DATABASE_URL (or DATABASE_URL), BROWSER_ACCEPTANCE_TLS_CERT and _KEY (and HOME with the CA trusted,
 * as prepare-tls.mjs sets), COMMS_PLATFORM_BROWSER_ARTIFACTS (default artifacts/comms-platform-browser-acceptance). The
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
const output = path.resolve(process.env.COMMS_PLATFORM_BROWSER_ARTIFACTS || "artifacts/comms-platform-browser-acceptance");
const INTEGRATIONS = "/platform/integrations", OPERATIONS = "/platform/operations", EVENTS = "/platform/events";
const PREVIEW = `${EVENTS}?preview=${encodeURIComponent("Candidate Profile Created")}`;
const TAG = `pb${randomUUID().slice(0, 8)}`;
const PAGES = [
  ["integrations", INTEGRATIONS, "Integrations"], ["integration-entry", `${INTEGRATIONS}/INT-18`, "Segment"],
  ["operations", OPERATIONS, "Operations"], ["operations-job", `${OPERATIONS}/jobs/heartbeat`, "Worker heartbeat"],
  ["events", EVENTS, "Events"], ["events-preview", PREVIEW, "Events"],
];
const names = [
  ...[390, 1280].flatMap((width) => PAGES.map(([label]) => `${label}-layout-${width}`)),
  "integrations-to-entry", "operations-to-job", "events-preview-to-integration", "events-keyboard", "refused-not-found",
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
  await writeFile(path.join(output, "evidence.md"), `# Platform browser acceptance\n\n${verdict}Candidate ${evidence.candidateSha}, Chromium ${evidence.chromiumVersion} (pinned: ${evidence.pinnedChromium}).\n\n${lines.join("\n")}\n`);
};

/** The Kuwait day (YYYY-MM-DD) of `date`. */
const kuwaitDay = (date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kuwait" }).format(date);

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
  if (!record.given) { const honoured = await honourHandedOverDatabases(output, base, "comms_platform_browser_"); if (honoured.length) evidence.honouredHandoffs = honoured; }
  settleRunDatabase = () => record.settle(DROP_SETTLE_MS, (name, server) => databaseAbsent(base, name, server));
  cleanups.push(() => record.finish());
  try { db = await isolatedImportDatabase(base, "run", (drop) => cleanups.push(record.dropStep(drop, (name, server) => databaseAbsent(base, name, server))), "comms_platform_browser_", record.given, record.onCreated, undefined, record.hooks); } finally { console.log = log; }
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
    DATABASE_URL: db.own(db.url), OIDC_ISSUER: "https://synthetic-provider.invalid", OIDC_CLIENT_ID: "synthetic-platform-browser",
    OIDC_CLIENT_SECRET: "synthetic-unused-not-a-provider-credential", OIDC_CALLBACK_URL: `${baseURL}/login/callback`,
    OIDC_AUTHORIZATION_URL: "https://synthetic-provider.invalid/authorize", OIDC_TOKEN_URL: "https://synthetic-provider.invalid/token",
    OIDC_JWKS_URL: "https://synthetic-provider.invalid/jwks", LOGIN_ALLOWED_RETURN_URLS: `${baseURL}/workspace`,
  });
  assert.ok(runtime, "the complete runtime is constructed");
  cleanups.push(() => runtime.close());
  gateway = createGatewayServer(undefined, undefined, undefined, runtime.application);

  // People: the one operator admin, operator staff and a candidate, each with a session of their own.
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
  const candidate = await persona("candidate", [{ orgId: "root", role: "candidate", scope: "self" }]);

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
  const where = (page) => { const url = new URL(page.url()); return decodeURIComponent(url.pathname + url.search); };
  const noOverflow = async (page) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "no horizontal overflow of the document");
  const shot = async (page, name) => { await page.screenshot({ path: path.join(output, `${name}.png`), fullPage: true, animations: "disabled" }); return `${name}.png`; };
  const tableRows = (page, caption) => page.locator("table", { has: page.locator("caption", { hasText: caption }) }).locator("tbody tr");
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
        const { page, status } = await visit(await open(admin, width), route);
        assert.equal(status, 200, "the page loads");
        await page.getByRole("heading", { level: 1, name: heading, exact: true }).waitFor();
        await noOverflow(page);
        // The shared page margin: the heading does not touch the screen's left edge.
        assert.ok(await page.getByRole("heading", { level: 1 }).evaluate((h) => h.getBoundingClientRect().left >= 16), "the page keeps its margin");
        // No word is broken mid-word: every word in a table heading or cell, or a field list, stays on one line, even
        // where the cell wraps between words. A break after a hyphen is a normal break, so each part of a hyphenated
        // word is measured on its own ("headless-" then "browser").
        const broken = await page.evaluate(() => [...document.querySelectorAll("main th, main td, main dt, main dd, main caption")].flatMap((cell) => {
          const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT), words = [];
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            for (const match of node.data.matchAll(/[^\s-]+-?/g)) {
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

  await run("integrations-to-entry", async () => {
    const { page } = await visit(await open(admin), INTEGRATIONS);
    const plan = async (name) => (await tableRows(page, "Integration register").filter({ has: page.locator("th", { hasText: name }) }).first().locator("td").allInnerTexts())[0];
    // Mixpanel and Segment are replaced by PostHog (the owner's choice); MediaConvert still waits for a decision.
    assert.deepEqual([await plan("Mixpanel"), await plan("Segment"), await plan("AWS MediaConvert")], ["Replace", "Replace", "Waiting for a decision"], "each entry's plan");
    assert.equal(await follow(page, () => page.getByRole("link", { name: "View AWS MediaConvert", exact: true }).click()), 200, "the entry opens");
    assert.equal(where(page), `${INTEGRATIONS}/INT-03`, "on MediaConvert's entry");
    assert.ok((await page.getByRole("status").innerText()).includes("waiting for a decision"), "the entry says it is waiting");
    const shotName = await shot(page, "integrations-to-entry");
    assert.equal(await follow(page, () => page.getByRole("link", { name: "Back to integrations" }).click()), 200, "back to the register");
    assert.equal(where(page), INTEGRATIONS, "on the register");
    assert.equal(await follow(page, () => page.locator("main").getByRole("link", { name: "Operations", exact: true }).click()), 200, "on to Operations");
    assert.equal(where(page), OPERATIONS, "on Operations");
    return { screenshot: shotName };
  });

  await run("operations-to-job", async () => {
    const { page } = await visit(await open(admin), OPERATIONS);
    const heartbeat = tableRows(page, "Each job's last run").filter({ has: page.locator("th", { hasText: "Worker heartbeat" }) }).first();
    assert.deepEqual((await heartbeat.locator("td").allInnerTexts()).slice(0, 2), ["Never run", "None"], "the fresh database's heartbeat has never run");
    assert.equal(await follow(page, () => heartbeat.getByRole("link", { name: "View job" }).click()), 200, "the job's page opens");
    assert.equal(where(page), `${OPERATIONS}/jobs/heartbeat`, "on the job's page");
    await page.getByRole("heading", { level: 1, name: "Worker heartbeat" }).waitFor();
    const shotName = await shot(page, "operations-to-job");
    assert.equal(await follow(page, () => page.getByRole("link", { name: "Back to operations" }).click()), 200, "back to Operations");
    assert.equal(await follow(page, () => page.locator("main").getByRole("link", { name: "Integrations", exact: true }).click()), 200, "on to Integrations");
    assert.equal(where(page), INTEGRATIONS, "on Integrations");
    return { screenshot: shotName };
  });

  const previewChecks = async (page) => {
    await page.getByRole("heading", { level: 2, name: "Preview: Candidate Profile Created" }).waitFor();
    const carried = await tableRows(page, "What the event would carry").evaluateAll((rows) => rows.map((r) => [...r.cells].map((c) => c.innerText)));
    assert.deepEqual(carried, [["event", "Candidate Profile Created"], ["occurredAt", "2026-01-01T00:00:00.000Z"], ["subjectId", "example-subject-id"]], "the preview carries identifiers only");
    const results = await tableRows(page, "What each service did with it").evaluateAll((rows) => rows.map((r) => [...r.cells].map((c) => c.innerText)));
    assert.deepEqual(results, [["PostHog", "Not sent: this service is off"]], "PostHog was not handed it");
  };

  await run("events-preview-to-integration", async () => {
    const { page } = await visit(await open(admin), EVENTS);
    assert.ok((await page.getByRole("status").innerText()).startsWith("Analytics is off."), "the page says analytics is off");
    assert.equal(await page.locator("form").count(), 0, "the page has no form");
    assert.equal(await follow(page, () => page.getByRole("link", { name: "Candidate Profile Created", exact: true }).click()), 200, "the preview opens");
    assert.equal(where(page), `${EVENTS}?preview=Candidate Profile Created`, "on the preview");
    await previewChecks(page);
    const shotName = await shot(page, "events-preview-to-integration");
    const services = tableRows(page, "Analytics services");
    assert.equal(await follow(page, () => services.filter({ has: page.locator("th", { hasText: "PostHog" }) }).getByRole("link", { name: "INT-17" }).click()), 200, "Mixpanel's integration, which PostHog replaces, opens");
    assert.equal(where(page), `${INTEGRATIONS}/INT-17`, "on Mixpanel's entry");
    await page.getByRole("heading", { level: 1, name: "Mixpanel" }).waitFor();
    return { screenshot: shotName };
  });

  await run("events-keyboard", async () => {
    const { page } = await visit(await open(admin), EVENTS);
    // Keyboard only: Tab from the top of the page until the event's preview link has focus, then Enter opens it.
    let reached = false;
    for (let i = 0; i < 120 && !reached; i += 1) {
      await page.keyboard.press("Tab");
      reached = await page.evaluate(() => document.activeElement?.textContent === "Candidate Profile Created");
    }
    assert.ok(reached, "Tab reaches the preview link");
    assert.equal(await follow(page, () => page.keyboard.press("Enter")), 200, "Enter opens the preview");
    await previewChecks(page);
  });

  await run("refused-not-found", async () => {
    for (const who of [staff, candidate]) {
      const context = await open(who);
      for (const route of [INTEGRATIONS, `${INTEGRATIONS}/INT-18`, OPERATIONS, EVENTS, PREVIEW]) {
        const { page, status } = await visit(context, route);
        assert.equal(status, 404, `${who === staff ? "operator staff" : "a candidate"} get not found for ${route}`);
        // A refused platform page falls through to the gateway's shared not-found page: nothing says the page exists.
        const headings = await page.locator("h1").allTextContents();
        assert.deepEqual(headings, ["We can’t find that page."], `the shared not-found page for ${route} (got ${JSON.stringify(headings)})`);
        assert.equal(await page.locator("form").count(), 0, `no form on ${route}`);
      }
    }
    const { page } = await visit(await open(staff), EVENTS);
    return { screenshot: await shot(page, "refused-not-found") };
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
  process.stdout.write(`platform browser acceptance: ${failed.length} of ${evidence.cases.length} not passed${evidence.blocker ? `; blocker: ${evidence.blocker}` : ""}${evidence.cleanupFailure ? `; cleanup: ${evidence.cleanupFailure}` : ""}\n`);
  process.exit(1);
}
process.stdout.write(`platform browser acceptance: ${evidence.cases.length}/${evidence.cases.length} passed\n`);
