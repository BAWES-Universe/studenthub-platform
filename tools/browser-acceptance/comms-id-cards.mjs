/**
 * ID cards and certificates in a real browser: A-04 /workspace/id-cards (needs a card, batch issue, issued cards) with the
 * person's own /profile/id-card, and C-16 /profile/certificates (the list and one certificate) with the staff view
 * /workspace/certificates?person=. PDF bytes are left to the acceptance suites; here a PDF link must answer 200 as a PDF.
 *
 * Real Chromium (the Playwright pin) drives the real gateway (createRuntimeLoginFromEnv -> createGatewayServer) over
 * HTTPS with a disposable CA (prepare-tls.mjs), backed by a database of its own on a loopback PostgreSQL server
 * (helpers/isolated-import-database: created fresh, migrated, dropped afterwards). Synthetic data only; the run stays on
 * fixed dates. Screenshots and evidence.json are written; no cookies, session values, HTML, traces or HAR are
 * recorded. TLS verification stays on. This is synthetic evidence for the pages in a browser, not release verification.
 *
 * Env: COMMS_BROWSER_DATABASE_URL (or DATABASE_URL), BROWSER_ACCEPTANCE_TLS_CERT and _KEY (and HOME with the CA trusted,
 * as prepare-tls.mjs sets), COMMS_ID_CARDS_BROWSER_ARTIFACTS (default artifacts/comms-id-cards-browser-acceptance). The
 * pinned Chromium is required; only COMMS_BROWSER_EXECUTABLE (a local run with another Chromium build) lifts the pin,
 * and the evidence says so.
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import path from "node:path";

const root = process.cwd();
const output = path.resolve(process.env.COMMS_ID_CARDS_BROWSER_ARTIFACTS || "artifacts/comms-id-cards-browser-acceptance");
const TAG = `ic${randomUUID().slice(0, 8)}`;
// Display names take letters only, so the names carry the tag spelled in letters.
const WORD = `w${TAG.slice(2).replace(/[0-9]/g, (d) => "ghijklmnop"[Number(d)])}`;
const ID_CARDS = "/workspace/id-cards", OWN_CARD = "/profile/id-card", OWN_CERTS = "/profile/certificates", STAFF_CERTS = "/workspace/certificates";
const COMPANY = "Al Sultan General Trading Company", STORE = "The Avenues, Phase Four", OLD_STORE = "Marina Mall, Salmiya";
const LAYOUTS = ["id-cards-needs", "id-cards-issued", "own-card", "own-certificates", "own-certificate", "staff-certificates", "staff-certificate", "arabic-own-card", "arabic-own-certificates", "arabic-own-certificate", "arabic-own-statistics", "arabic-own-interviews"];
const names = [
  ...[390, 1280].flatMap((width) => LAYOUTS.map((label) => `${label}-layout-${width}`)),
  "issue-batch", "issue-keyboard", "own-card", "own-certificates-to-detail", "staff-certificates-to-detail", "refused-not-found", "arabic-own-certificates-to-detail", "arabic-own-statistics", "arabic-own-interviews",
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
  await writeFile(path.join(output, "evidence.md"), `# ID cards and certificates browser acceptance\n\n${verdict}Candidate ${evidence.candidateSha}, Chromium ${evidence.chromiumVersion} (pinned: ${evidence.pinnedChromium}).\n\n${lines.join("\n")}\n`);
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
  if (!record.given) { const honoured = await honourHandedOverDatabases(output, base, "comms_id_cards_browser_"); if (honoured.length) evidence.honouredHandoffs = honoured; }
  settleRunDatabase = () => record.settle(DROP_SETTLE_MS, (name, server) => databaseAbsent(base, name, server));
  cleanups.push(() => record.finish());
  try { db = await isolatedImportDatabase(base, "run", (drop) => cleanups.push(record.dropStep(drop, (name, server) => databaseAbsent(base, name, server))), "comms_id_cards_browser_", record.given, record.onCreated, undefined, record.hooks); } finally { console.log = log; }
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
    DATABASE_URL: db.own(db.url), OIDC_ISSUER: "https://synthetic-provider.invalid", OIDC_CLIENT_ID: "synthetic-id-cards-browser",
    OIDC_CLIENT_SECRET: "synthetic-unused-not-a-provider-credential", OIDC_CALLBACK_URL: `${baseURL}/login/callback`,
    OIDC_AUTHORIZATION_URL: "https://synthetic-provider.invalid/authorize", OIDC_TOKEN_URL: "https://synthetic-provider.invalid/token",
    OIDC_JWKS_URL: "https://synthetic-provider.invalid/jwks", LOGIN_ALLOWED_RETURN_URLS: `${baseURL}/workspace`,
    // A random signing key for the run wires the profile reader, so the own pages follow the person's language choice.
    SAFE_WRITE_SIGNING_KEY: randomBytes(32).toString("base64"),
  });
  assert.ok(runtime, "the complete runtime is constructed");
  cleanups.push(() => runtime.close());
  gateway = createGatewayServer(undefined, undefined, undefined, runtime.application);

  // People: operator staff, three people working at the fixture store (Alia also worked at another store before), and
  // Zed, a candidate never placed.
  const principal = async (prefix, name) => {
    const id = `${TAG}-${prefix}-${randomUUID()}`;
    await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid` }));
    if (name) await pool.query("INSERT INTO person_profiles(principal_id,display_name,display_name_written_at) VALUES($1,$2,now())", [id, name]);
    return id;
  };
  const persona = async (prefix, name, grants = []) => {
    const id = await principal(prefix, name);
    if (grants.length) await authz.grantMany(id, grants);
    const session = (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
    await logins.sessions.put({ id: session, personId: id });
    return { id, name, cookie: { name: "__Host-studenthub_session", value: session, domain: "localhost", path: "/", secure: true, httpOnly: true, sameSite: "Lax" } };
  };
  const staff = await persona("staff", undefined, [{ orgId: "root", role: "staff", scope: "subtree" }]);
  const alia = await persona("alia", `Alia ${WORD}`), faris = await persona("faris", `Faris ${WORD}`), omar = await persona("omar", `Omar ${WORD}`);
  const zed = await persona("zed", `Zed ${WORD}`, [{ orgId: "root", role: "candidate", scope: "self" }]);
  const org = `${TAG}-org-${randomUUID()}`, store = randomUUID(), oldStore = randomUUID();
  await authz.upsertOrganization(createOrganization({ id: org, name: "Sultan Legal Name", parentOrgId: "root" }));
  await pool.query("INSERT INTO organization_profiles(org_id,name_en) VALUES($1,$2)", [org, COMPANY]);
  for (const [id, name] of [[store, STORE], [oldStore, OLD_STORE]]) await pool.query("INSERT INTO organization_stores(id,org_id,name,created_by_ref,updated_by_ref) VALUES($1,$2,$3,$4,$4)", [id, org, name, "a".repeat(64)]);
  // Fixed dates, so nothing depends on the day of the run: the current assignments started in 2025 and are open.
  const assign = async (person, storeId, start, end) => {
    const id = randomUUID();
    await pool.query(`INSERT INTO work_assignments(id,person_principal_id,org_id,store_id,contract_resolution,start_date,end_date,source,created_by)
      VALUES($1,$2,$3,$4,'{}',$5,$6,'staff',$7)`, [id, person.id, org, storeId, start, end, staff.id]);
    return id;
  };
  const aliaOld = await assign(alia, oldStore, "2025-01-05", "2025-03-20");
  const aliaNow = await assign(alia, store, "2025-06-01", null);
  await assign(faris, store, "2025-07-01", null);
  await assign(omar, store, "2025-08-01", null);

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

  const pdfAnswer = async (page, href) => { const r = await page.request.get(new URL(href, page.url()).href); return [r.status(), r.headers()["content-type"]]; };
  const layout = async (page, heading, label) => {
    await page.getByRole("heading", { level: 1, name: heading, exact: true }).waitFor();
    await noOverflow(page);
    // The shared page margin: the heading does not touch the screen's left edge.
    assert.ok(await page.getByRole("heading", { level: 1 }).evaluate((h) => h.getBoundingClientRect().left >= 16), "the page keeps its margin");
    // A right-to-left page keeps the margin on its starting (right) side as well.
    if (await page.evaluate(() => document.documentElement.dir === "rtl")) assert.ok(await page.getByRole("heading", { level: 1 }).evaluate((h) => innerWidth - h.getBoundingClientRect().right >= 16), "the right-to-left page keeps its right margin");
    // No word is broken mid-word: every word in a table heading or cell, or a field list, stays on one line, even
    // where the cell wraps between words. A break after a hyphen is a normal break.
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
    return { screenshot: await shot(page, label) };
  };
  /** One page at both widths. */
  const layouts = async (label, who, route, heading) => {
    for (const width of [390, 1280]) await run(`${label}-layout-${width}`, async () => {
      const { page, status } = await visit(await open(who, width), typeof route === "function" ? route() : route);
      assert.equal(status, 200, "the page loads");
      return layout(page, heading, `${label}-layout-${width}`);
    });
  };
  const listRows = (page) => page.locator("main table tbody tr").evaluateAll((rows) => rows.map((r) => [...r.cells].map((c) => c.innerText.trim())));
  const needs = `${ID_CARDS}?name=${WORD}`;

  // Before any card exists: the needs-a-card list.
  await layouts("id-cards-needs", staff, needs, "ID cards");

  await run("issue-batch", async () => {
    // At phone width: the Saved page that answers the form is checked for layout like the other pages.
    const { page } = await visit(await open(staff, 390), ID_CARDS);
    // The search form narrows the list to the run's own people.
    await page.getByRole("searchbox", { name: "Name" }).fill(WORD);
    assert.equal(await follow(page, () => page.getByRole("button", { name: "Search" }).click()), 200, "the search answers");
    assert.equal(where(page), `${ID_CARDS}?view=needs&name=${WORD}`, "on the searched list");
    assert.deepEqual((await listRows(page)).map((r) => r.slice(1)), [
      [alia.name, "", `${COMPANY}, ${STORE}`, "No card", ""], [faris.name, "", `${COMPANY}, ${STORE}`, "No card", ""], [omar.name, "", `${COMPANY}, ${STORE}`, "No card", ""],
    ], "three people need a card");
    await page.getByRole("checkbox", { name: `Select ${alia.name}` }).check();
    await page.getByRole("checkbox", { name: `Select ${faris.name}` }).check();
    assert.equal(await follow(page, () => page.getByRole("button", { name: "Issue cards" }).click()), 200, "the batch is issued");
    await page.getByRole("heading", { level: 1, name: "Saved" }).waitFor();
    assert.match(await page.locator("main p").first().innerText(), /^2 cards issued, valid until \d{4}-\d{2}-\d{2}\.$/, "two cards issued");
    await layout(page, "Saved", "issue-batch-saved-390");
    const print = page.getByRole("link", { name: "Download these cards to print (PDF)" });
    assert.deepEqual(await pdfAnswer(page, await print.getAttribute("href")), [200, "application/pdf"], "the print link answers a PDF");
    const shotName = await shot(page, "issue-batch");
    assert.equal(await follow(page, () => page.getByRole("link", { name: "See all cards" }).click()), 200, "on to the issued cards");
    assert.equal(where(page), `${ID_CARDS}?view=issued`, "on the issued view");
    const issued = (await listRows(page)).filter((r) => r[1]?.endsWith(WORD)).map((r) => [r[1], /^\d+ PDF$/.test(r[4])]);
    assert.deepEqual(issued, [[alia.name, true], [faris.name, true]], "both have a card number and a PDF link");
    return { screenshot: shotName };
  });

  await run("issue-keyboard", async () => {
    const { page } = await visit(await open(staff, 1280), needs);
    // Keyboard only: Tab to Omar's checkbox and tick it with Space, then Tab to "Issue cards" and press Enter.
    let reached = false;
    for (let i = 0; i < 80 && !reached; i += 1) { await page.keyboard.press("Tab"); reached = await page.evaluate((label) => document.activeElement?.getAttribute("aria-label") === label, `Select ${omar.name}`); }
    assert.ok(reached, "Tab reaches Omar's checkbox");
    await page.keyboard.press("Space");
    reached = false;
    for (let i = 0; i < 10 && !reached; i += 1) { await page.keyboard.press("Tab"); reached = await page.evaluate(() => document.activeElement?.textContent === "Issue cards"); }
    assert.ok(reached, "Tab reaches Issue cards");
    assert.equal(await follow(page, () => page.keyboard.press("Enter")), 200, "Enter issues the card");
    assert.match(await page.locator("main p").first().innerText(), /^1 card issued, valid until \d{4}-\d{2}-\d{2}\.$/, "one card issued");
    await layout(page, "Saved", "issue-keyboard-saved-1280");
    const card = (await pool.query("SELECT count(*)::int AS n FROM id_card_events WHERE person_principal_id = $1", [omar.id])).rows[0].n;
    assert.equal(card, 1, "the card is recorded for Omar alone");
  });

  await layouts("id-cards-issued", staff, `${ID_CARDS}?view=issued&name=${WORD}`, "ID cards");
  await layouts("own-card", alia, OWN_CARD, "Your ID card");

  await run("own-card", async () => {
    const { page } = await visit(await open(alia), OWN_CARD);
    assert.equal(await page.locator("main p").first().innerText(), "This card is valid.", "Alia's card is valid");
    const fields = await page.locator("main dl").evaluate((dl) => [...dl.querySelectorAll("dt")].map((dt) => [dt.innerText, dt.nextElementSibling.innerText]));
    assert.deepEqual(fields.filter(([k]) => ["Name", "Company", "Store"].includes(k)), [["Name", alia.name], ["Company", COMPANY], ["Store", STORE]], "the card's details");
    assert.deepEqual(await pdfAnswer(page, await page.getByRole("link", { name: "Download to print (PDF)" }).getAttribute("href")), [200, "application/pdf"], "the card downloads as a PDF");
    const shotName = await shot(page, "own-card");
    const none = (await visit(await open(zed), OWN_CARD)).page;
    assert.equal(await none.locator("main p").first().innerText(), "You do not have a StudentHub ID card yet. StudentHub staff issue one when you are assigned to a store.", "Zed has no card");
    return { screenshot: shotName };
  });

  await layouts("own-certificates", alia, OWN_CERTS, "Your experience certificates");
  await layouts("own-certificate", alia, `${OWN_CERTS}/${aliaOld}`, "Experience certificate");
  await layouts("staff-certificates", staff, `${STAFF_CERTS}?person=${encodeURIComponent(alia.id)}`, "Experience certificates");
  await layouts("staff-certificate", staff, `${STAFF_CERTS}/${aliaNow}?person=${encodeURIComponent(alia.id)}`, "Experience certificate");

  await run("own-certificates-to-detail", async () => {
    const { page } = await visit(await open(alia), OWN_CERTS);
    assert.deepEqual((await listRows(page)).map((r) => r.slice(0, 4)).sort(), [[COMPANY, OLD_STORE, "5 January 2025", "20 March 2025"], [COMPANY, STORE, "1 June 2025", "Still working"]].sort(), "one certificate per store");
    const row = page.locator("main table tbody tr", { hasText: OLD_STORE });
    assert.deepEqual(await pdfAnswer(page, await row.getByRole("link", { name: "Certificate (PDF)" }).getAttribute("href")), [200, "application/pdf"], "the list's PDF link");
    assert.equal(await follow(page, () => row.getByRole("link", { name: "View certificate" }).click()), 200, "the certificate opens");
    assert.equal(where(page), `${OWN_CERTS}/${aliaOld}`, "on the certificate");
    const fields = await page.locator("main dl").evaluate((dl) => [...dl.querySelectorAll("dt")].map((dt) => [dt.innerText, dt.nextElementSibling.innerText]));
    assert.deepEqual(fields, [["Company", COMPANY], ["Store", OLD_STORE], ["From", "5 January 2025"], ["To", "20 March 2025"]], "the certificate's details");
    const shotName = await shot(page, "own-certificates-to-detail");
    assert.equal(await follow(page, () => page.getByRole("link", { name: "Back to your experience certificates" }).click()), 200, "back to the list");
    assert.equal(where(page), OWN_CERTS, "on the list");
    return { screenshot: shotName };
  });

  await run("staff-certificates-to-detail", async () => {
    const { page } = await visit(await open(staff), `${STAFF_CERTS}?person=${encodeURIComponent(alia.id)}`);
    assert.ok((await page.locator("main p").first().innerText()).startsWith(`Certificates of appreciation for ${alia.name}`), "the list names the person");
    const row = page.locator("main table tbody tr", { hasText: STORE });
    assert.equal(await follow(page, () => row.getByRole("link", { name: "View certificate" }).click()), 200, "the certificate opens");
    assert.equal(where(page), `${STAFF_CERTS}/${aliaNow}?person=${alia.id}`, "on the staff certificate");
    assert.deepEqual(await pdfAnswer(page, await page.getByRole("link", { name: "Certificate (PDF)" }).getAttribute("href")), [200, "application/pdf"], "the certificate downloads");
    const shotName = await shot(page, "staff-certificates-to-detail");
    assert.equal(await follow(page, () => page.getByRole("link", { name: "Back to this person's experience certificates" }).click()), 200, "back to the list");
    return { screenshot: shotName };
  });

  await run("refused-not-found", async () => {
    // A candidate gets "Not found" for every staff page, and for another person's certificate.
    const context = await open(zed);
    for (const route of [needs, `${ID_CARDS}?view=issued`, `${STAFF_CERTS}?person=${encodeURIComponent(alia.id)}`, `${STAFF_CERTS}/${aliaNow}?person=${encodeURIComponent(alia.id)}`, `${OWN_CERTS}/${aliaOld}`]) {
      const { page, status } = await visit(context, route);
      assert.equal(status, 404, `a candidate gets not found for ${route}`);
      assert.deepEqual(await page.locator("h1").allTextContents(), ["Not found"], `the not-found page for ${route}`);
      assert.equal(await page.locator("main form, main input").count(), 0, `nothing to submit on ${route}`);
    }
    const { page } = await visit(context, needs);
    return { screenshot: await shot(page, "refused-not-found") };
  });

  // Alia chooses Arabic: her own card and certificates are then Arabic, right to left, with Arabic month names and the
  // company and store names as she sees them in English. Staff pages and every other person stay English.
  await pool.query("INSERT INTO person_preferences(principal_id,language) VALUES($1,'ar')", [alia.id]);
  const ltr = (v) => `\u2066${v}\u2069`;
  await layouts("arabic-own-card", alia, OWN_CARD, "بطاقتك التعريفية");
  await layouts("arabic-own-certificates", alia, OWN_CERTS, "شهادات الخبرة");
  await layouts("arabic-own-certificate", alia, `${OWN_CERTS}/${aliaOld}`, "شهادة خبرة");
  await layouts("arabic-own-statistics", alia, "/profile/statistics", "إحصاءاتك");

  await run("arabic-own-certificates-to-detail", async () => {
    const { page } = await visit(await open(alia, 390), OWN_CERTS);
    assert.deepEqual(await page.evaluate(() => [document.documentElement.lang, document.documentElement.dir]), ["ar", "rtl"], "the list is an Arabic, right-to-left page");
    assert.deepEqual((await listRows(page)).map((r) => r.slice(0, 4)).sort(), [
      [COMPANY, OLD_STORE, `${ltr(5)} يناير ${ltr(2025)}`, `${ltr(20)} مارس ${ltr(2025)}`], [COMPANY, STORE, `${ltr(1)} يونيو ${ltr(2025)}`, "لا يزال يعمل"],
    ].sort(), "one certificate per store, dated in Arabic");
    const row = page.locator("main table tbody tr", { hasText: OLD_STORE });
    assert.deepEqual(await pdfAnswer(page, await row.getByRole("link", { name: "الشهادة (PDF)" }).getAttribute("href")), [200, "application/pdf"], "the list's PDF link");
    assert.equal(await follow(page, () => row.getByRole("link", { name: "عرض الشهادة" }).click()), 200, "the certificate opens");
    assert.equal(where(page), `${OWN_CERTS}/${aliaOld}`, "on the certificate");
    const fields = await page.locator("main dl").evaluate((dl) => [...dl.querySelectorAll("dt")].map((dt) => [dt.innerText, dt.nextElementSibling.innerText]));
    assert.deepEqual(fields, [["الشركة", COMPANY], ["المتجر", OLD_STORE], ["من", `${ltr(5)} يناير ${ltr(2025)}`], ["إلى", `${ltr(20)} مارس ${ltr(2025)}`]], "the certificate's details");
    const shotName = await shot(page, "arabic-own-certificates-to-detail");
    assert.equal(await follow(page, () => page.getByRole("link", { name: "العودة إلى شهادات الخبرة" }).click()), 200, "back to the list");
    assert.equal(where(page), OWN_CERTS, "on the list");
    // The card is Arabic too, and still valid; staff still read the English staff view of Alia's certificates.
    const card = (await visit(await open(alia, 390), OWN_CARD)).page;
    assert.equal(await card.locator("main p").first().innerText(), "هذه البطاقة صالحة.", "Alia's card is valid, in Arabic");
    assert.deepEqual(await pdfAnswer(card, await card.getByRole("link", { name: "تنزيل للطباعة (PDF)" }).getAttribute("href")), [200, "application/pdf"], "the card still downloads as a PDF");
    const staffView = (await visit(await open(staff), `${STAFF_CERTS}?person=${encodeURIComponent(alia.id)}`)).page;
    assert.equal(await staffView.evaluate(() => document.documentElement.lang), "en", "the staff view stays English");
    return { screenshot: shotName };
  });

  await run("arabic-own-statistics", async () => {
    // Alia's own statistics in Arabic: counts as "label: number", nothing paid out yet, and links on to her pay,
    // work history and interviews. Nothing in the fixture is locked or paid, so every count is 0.
    const { page, status } = await visit(await open(alia, 390), "/profile/statistics");
    assert.equal(status, 200, "the page loads");
    assert.deepEqual(await page.evaluate(() => [document.documentElement.lang, document.documentElement.dir]), ["ar", "rtl"], "an Arabic, right-to-left page");
    assert.deepEqual(await page.locator("main h2").allInnerTexts(), ["وقت العمل", "الأجر", "المقابلات"], "the sections");
    const lines = await page.locator("main p").allInnerTexts();
    assert.equal(lines[0], `الساعات: ${ltr(0)}، الدقائق: ${ltr(0)}، الثواني: ${ltr(0)}`, "time worked");
    assert.ok(lines.some((l) => l.startsWith("لم يُدفع لك أي مبلغ بعد.")), "nothing paid out yet");
    assert.ok(lines.some((l) => l.startsWith(`المقابلات القادمة: ${ltr(0)}.`)), "no upcoming interviews");
    for (const [name, href] of [["سجل أجرك", "/pay"], ["سجل عملك", "/work/history"], ["مقابلاتك", "/recruit/my-interviews"]]) {
      assert.equal(await page.getByRole("link", { name, exact: true }).getAttribute("href"), href, `the ${href} link`);
    }
    return { screenshot: await shot(page, "arabic-own-statistics") };
  });

  // After the statistics case (which counts no interviews): one finished interview for Alia at the Avenues, on a fixed
  // past date, seeded as the recruit store keeps it (request, pipeline card, interview).
  const interviewRequest = randomUUID(), interviewCard = randomUUID(), interview = randomUUID();
  await pool.query(`INSERT INTO recruit_requests(id,org_id,store_id,created_by_principal_id,position_title,description,compensation_text,position_type,headcount,status)
    VALUES($1,$2,$3,$4,'Cashier','Front till','3 KWD an hour','part_time',1,'open')`, [interviewRequest, org, store, staff.id]);
  await pool.query("INSERT INTO recruit_pipeline_cards(id,request_id,person_principal_id,stage) VALUES($1,$2,$3,'interviewing')", [interviewCard, interviewRequest, alia.id]);
  await pool.query("INSERT INTO recruit_interviews(id,card_id,scheduled_at,duration_minutes,mode,location,status,closed_at) VALUES($1,$2,'2025-06-10T07:30:00Z',45,'in_person','Gate 3','completed','2025-06-10T08:30:00Z')", [interview, interviewCard]);
  await layouts("arabic-own-interviews", alia, "/recruit/my-interviews", "المقابلات");

  await run("arabic-own-interviews", async () => {
    // Alia's own interviews in Arabic: the list, the interview's own page and back. Typed names keep their own direction
    // (first-strong isolates); the time and the minutes are left-to-right isolates.
    const fsi = (v) => `\u2068${v}\u2069`;
    const { page } = await visit(await open(alia, 390), "/recruit/my-interviews");
    assert.deepEqual(await page.evaluate(() => [document.documentElement.lang, document.documentElement.dir]), ["ar", "rtl"], "an Arabic, right-to-left page");
    const item = page.locator("main ol li").first();
    assert.equal(await item.locator("p").first().innerText(), `${fsi("Sultan Legal Name")} · ${fsi(STORE)} · مكتملة`, "company (the recruit store's organization name), store and status");
    assert.equal(await item.locator("p").nth(1).innerText(), `${ltr("2025-06-10 10:30")} (بتوقيت الكويت) · المدة بالدقائق: ${ltr(45)} · حضوريًا · ${fsi("Gate 3")}`, "time, minutes, how and where");
    assert.equal(await follow(page, () => item.getByRole("link").click()), 200, "the interview opens");
    assert.equal(where(page), `/recruit/interviews/${interview}`, "on the interview");
    assert.equal(await page.locator("h1").innerText(), fsi("Cashier"), "the position is the heading");
    const back = page.getByRole("link", { name: "العودة إلى مقابلاتي" });
    assert.ok((await back.boundingBox()).height >= 24, "the back link is a full-size control");
    const shotName = await shot(page, "arabic-own-interviews");
    assert.equal(await follow(page, () => back.click()), 200, "back to the list");
    assert.equal(where(page), "/recruit/my-interviews", "on the list");
    return { screenshot: shotName };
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
  process.stdout.write(`ID cards and certificates browser acceptance: ${failed.length} of ${evidence.cases.length} not passed${evidence.blocker ? `; blocker: ${evidence.blocker}` : ""}${evidence.cleanupFailure ? `; cleanup: ${evidence.cleanupFailure}` : ""}\n`);
  process.exit(1);
}
process.stdout.write(`ID cards and certificates browser acceptance: ${evidence.cases.length}/${evidence.cases.length} passed\n`);
