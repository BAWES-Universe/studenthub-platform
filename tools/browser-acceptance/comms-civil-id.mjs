/**
 * A person's own civil ID in a real browser: /profile/civil-id, its form (POST /profile/civil-id) and the civil ID row on
 * /profile. Every save is checked against the person's person_civil_ids row and their person_civil_id_events rows; every
 * refusal is checked to write nothing. The full number never appears on a page or in the stored row.
 *
 * Real Chromium (the Playwright pin) drives the real gateway (createRuntimeLoginFromEnv -> createGatewayServer) over
 * HTTPS with a disposable CA (prepare-tls.mjs), backed by a database of its own on a loopback PostgreSQL server
 * (helpers/isolated-import-database: created fresh, migrated, dropped afterwards; assertLoopbackDatabase before the
 * first connection). A random CIVIL_ID_ENCRYPTION_KEY is set for the run, so the civil ID service is wired as in the gateway. Screenshots and evidence.json are written; no cookies, session values, HTML, traces or HAR are recorded.
 * TLS verification stays on. This is synthetic evidence for the pages in a browser, not release verification.
 *
 * Env: COMMS_BROWSER_DATABASE_URL (or DATABASE_URL), BROWSER_ACCEPTANCE_TLS_CERT and _KEY (and HOME with the CA trusted,
 * as prepare-tls.mjs sets), COMMS_CIVIL_ID_BROWSER_ARTIFACTS (default artifacts/comms-civil-id-browser-acceptance).
 * The pinned Chromium is required; only COMMS_BROWSER_EXECUTABLE (a local run with another Chromium build) lifts the
 * pin, and the evidence says so.
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

const root = process.cwd();
const output = path.resolve(process.env.COMMS_CIVIL_ID_BROWSER_ARTIFACTS || "artifacts/comms-civil-id-browser-acceptance");
const TAG = `ci${randomUUID().slice(0, 8)}`;
// Names take letters only, so the run's word is the tag spelled in letters.
const WORD = `W${TAG.slice(2).replace(/[0-9]/g, (d) => "ghijklmnop"[Number(d)])}`;
const names = [
  "form-layout-390", "form-layout-1280", "save-masked-390", "refused-keeps-draft-1280", "duplicate-number-390",
  "keep-number-change-expiry-1280", "second-tab-stale-390", "signed-out-401",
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
  await writeFile(path.join(output, "evidence.md"), `# Civil ID browser acceptance\n\n${verdict}Candidate ${evidence.candidateSha}, Chromium ${evidence.chromiumVersion} (pinned: ${evidence.pinnedChromium}).\n\n${lines.join("\n")}\n`);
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
  const { PostgresAuthzStore, PostgresLoginStore, principalAuditRef } = await import("@studenthub/db");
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
  if (!record.given) { const honoured = await honourHandedOverDatabases(output, base, "comms_civilid_browser_"); if (honoured.length) evidence.honouredHandoffs = honoured; }
  settleRunDatabase = () => record.settle(DROP_SETTLE_MS, (name, server) => databaseAbsent(base, name, server));
  cleanups.push(() => record.finish());
  try { db = await isolatedImportDatabase(base, "run", (drop) => cleanups.push(record.dropStep(drop, (name, server) => databaseAbsent(base, name, server))), "comms_civilid_browser_", record.given, record.onCreated, undefined, record.hooks); } finally { console.log = log; }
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
  const env = {
    DATABASE_URL: db.own(db.url), OIDC_ISSUER: "https://synthetic-provider.invalid", OIDC_CLIENT_ID: "synthetic-civil-id-browser",
    OIDC_CLIENT_SECRET: "synthetic-unused-not-a-provider-credential", OIDC_CALLBACK_URL: `${baseURL}/login/callback`,
    OIDC_AUTHORIZATION_URL: "https://synthetic-provider.invalid/authorize", OIDC_TOKEN_URL: "https://synthetic-provider.invalid/token",
    OIDC_JWKS_URL: "https://synthetic-provider.invalid/jwks", LOGIN_ALLOWED_RETURN_URLS: `${baseURL}/profile`,
  };
  // The gateway reads the civil ID key from its own environment, as in production. A random key for each run.
  process.env.CIVIL_ID_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  const runtime = createRuntimeLoginFromEnv(env);
  assert.ok(runtime, "the complete runtime is constructed");
  cleanups.push(() => runtime.close());
  gateway = createGatewayServer(undefined, undefined, undefined, runtime.application);


  const executablePath = process.env.COMMS_BROWSER_EXECUTABLE;
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : { channel: "chromium" }) });
  cleanups.push(() => browser.close());
  evidence.chromiumVersion = browser.version();
  evidence.pinnedChromium = !executablePath;
  if (!executablePath) assert.equal(evidence.chromiumVersion, evidence.expectedChromiumVersion, "the installed Chromium is the pinned one");

  const contexts = new Set();
  const open = async (who, width = 1280) => {
    const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: "block", });
    contexts.add(context);
    if (who) await context.addCookies([who.cookie]);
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

  const layout = async (page, heading, label) => {
    await page.getByRole("heading", { level: 1, name: heading, exact: true }).waitFor();
    await noOverflow(page);
    // The shared page margin: the heading does not touch the screen's left edge.
    assert.ok(await page.getByRole("heading", { level: 1 }).evaluate((h) => h.getBoundingClientRect().left >= 16), "the page keeps its margin");
    // No word is broken mid-word in the page's text. A break after a hyphen is a normal break.
    const broken = await page.evaluate(() => [...document.querySelectorAll("main h1, main h2, main p, main button, main a")].flatMap((el) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), words = [];
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        for (const match of node.data.matchAll(/[^\s-]+-?/g)) {
          const range = document.createRange(); range.setStart(node, match.index); range.setEnd(node, match.index + match[0].length);
          if (new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size > 1) words.push(match[0]);
        }
      }
      return words;
    }));
    assert.deepEqual(broken, [], `no word breaks across lines (broken: ${broken.slice(0, 5).join(", ")})`);
    // Every button and link on the page is at least 24 px square, so it can be tapped.
    const small = await page.evaluate(() => [...document.querySelectorAll("main button, main a")].map((el) => [el.textContent.trim(), el.getBoundingClientRect()]).filter(([, r]) => r.width < 24 || r.height < 24).map(([t, r]) => `${t} ${Math.round(r.width)}x${Math.round(r.height)}`));
    assert.deepEqual(small, [], `every control can be tapped (too small: ${small.join(", ")})`);
    return { screenshot: await shot(page, label) };
  };
  // People: one per journey, so each journey starts from a person with no civil ID whether it runs alone or after the
  // others.
  const persona = async (prefix) => {
    const id = `${TAG}-${prefix}-${randomUUID()}`;
    await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid` }));
    const session = (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
    await logins.sessions.put({ id: session, personId: id });
    return { id, cookie: { name: "__Host-studenthub_session", value: session, domain: "localhost", path: "/", secure: true, httpOnly: true, sameSite: "Lax" } };
  };
  const [empty, noor, sara, lina, dana, maha] = [await persona("empty"), await persona("noor"), await persona("sara"), await persona("lina"), await persona("dana"), await persona("maha")];
  const PAGE = "/profile/civil-id";
  /** A random 12-digit Kuwaiti number, typed with spaces as a person might; the run never reuses one. */
  const kuwaitiNumber = () => { const digits = String(2e11 + Math.floor(Math.random() * 7e11)).padStart(12, "0"); return { digits, typed: `${digits.slice(0, 4)} ${digits.slice(4, 8)} ${digits.slice(8)}` }; };
  /**
   * A person's civil ID row (country, expiry, review flag, revision, whether it is released, whether a number is held,
   * and whether the stored bytes contain the number in plain text) and the fields each change event names, oldest first.
   */
  const stored = async (who, digits) => {
    const [row] = (await pool.query("SELECT country, expiry_date::text AS expiry, needs_review, revision, released_at IS NOT NULL AS released, number_ciphertext IS NOT NULL AS has_number, number_ciphertext, number_hash FROM person_civil_ids WHERE principal_id = $1", [who.id])).rows;
    const events = (await pool.query("SELECT changed FROM person_civil_id_events WHERE principal_id = $1 ORDER BY id", [who.id])).rows.map((r) => r.changed);
    if (!row) return { row: null, events };
    const { number_ciphertext: cipher, number_hash: hash, ...rest } = row;
    const plain = digits === undefined ? false : [cipher, hash].some((bytes) => bytes !== null && bytes.includes(Buffer.from(digits)));
    return { row: { ...rest, plainNumberStored: plain }, events };
  };
  const NOTHING = { row: null, events: [] };
  /**
   * A person's whole civil ID row, every column (bytes as hex), and every change event, kept in memory only. A refused
   * save is checked against the snapshot taken just before it; only whether the two are equal is asserted, so no stored
   * value is ever printed.
   */
  const snapshot = async (who) => ({
    row: (await pool.query("SELECT to_jsonb(c) AS row FROM person_civil_ids c WHERE principal_id = $1", [who.id])).rows[0]?.row ?? null,
    events: (await pool.query("SELECT to_jsonb(e) AS event FROM person_civil_id_events e WHERE principal_id = $1 ORDER BY id", [who.id])).rows.map((r) => r.event),
  });
  const unchangedSince = async (who, before, message) => assert.equal(isDeepStrictEqual(await snapshot(who), before), true, message);
  const EXPIRY = "2030-05-01";
  const save = (page) => follow(page, () => page.getByRole("button", { name: "Save", exact: true }).click());
  /** Fills the form as a person would: the country from the select, the number, and the expiry in the date control. */
  const fill = async (page, { country, number, expiry }) => {
    if (country) await page.locator("select[name=country]").selectOption({ label: country });
    if (number !== undefined) await page.getByLabel("Civil ID number", { exact: true }).fill(number);
    if (expiry !== undefined) await page.getByLabel("Expiry date", { exact: true }).fill(expiry);
  };
  /** The refusal's reason, shown in the page's alert. */
  const alertText = (page) => page.getByRole("alert").locator("p").innerText();
  /** The refusal is a styled notice: the shared notice box, with its heading. */
  const styledAlert = async (page) => assert.deepEqual(await page.getByRole("alert").evaluate((el) => ({ notice: el.classList.contains("p-notice") && el.classList.contains("p-notice-error"), heading: el.querySelector("h2")?.textContent })), { notice: true, heading: "Check your details" }, "the refusal is the shared notice");
  const shownRow = (page) => page.locator("#field-civilId .p-value").innerText();

  for (const width of [390, 1280]) await run(`form-layout-${width}`, async () => {
    const { page, status } = await visit(await open(empty, width), PAGE);
    assert.equal(status, 200, "the page loads");
    assert.deepEqual(await page.locator("main select option").allInnerTexts(), ["Kuwait", "Bahrain"], "the two countries");
    assert.equal(await page.locator("select[name=country]").inputValue(), "KW", "Kuwait is chosen first");
    assert.equal(await page.getByLabel("Civil ID number", { exact: true }).getAttribute("inputmode"), "numeric", "the number keyboard is offered");
    assert.equal(await page.getByLabel("Civil ID number", { exact: true }).getAttribute("autocomplete"), "off", "the browser does not remember the number");
    assert.equal(await page.getByLabel("Expiry date", { exact: true }).getAttribute("type"), "date", "the browser's own date control");
    const saved = await layout(page, "Civil ID", `form-layout-${width}`);
    assert.deepEqual(await stored(empty), NOTHING, "opening the page writes nothing");
    return saved;
  });

  await run("save-masked-390", async () => {
    const { digits, typed } = kuwaitiNumber();
    const context = await open(noor, 390);
    let { page } = await visit(context, PAGE);
    await fill(page, { number: typed, expiry: EXPIRY });
    assert.equal(await save(page), 200, "the civil ID saves");
    assert.equal(new URL(page.url()).pathname + new URL(page.url()).hash, "/profile#field-civilId", "back on the profile, at the civil ID");
    assert.equal(await shownRow(page), `•••• •••• ${digits.slice(-4)}, expires ${EXPIRY}`, "the profile shows only the last four digits");
    assert.equal((await page.content()).includes(digits), false, "the full number is not on the profile");
    const profile = await shot(page, "save-masked-profile-390");
    // Reopened, the form keeps the country and expiry but never shows the number.
    page = (await visit(context, PAGE)).page;
    assert.equal(await page.getByLabel("Civil ID number", { exact: true }).inputValue(), "", "the number is not shown again");
    assert.equal(await page.locator("main p.p-hint").innerText(), "Leave blank to keep the number on file.", "the hint");
    assert.equal(await page.getByLabel("Expiry date", { exact: true }).inputValue(), EXPIRY, "the expiry is kept");
    assert.equal((await page.content()).includes(digits), false, "the full number is not on the form");
    assert.deepEqual(await stored(noor, digits), { row: { country: "KW", expiry: EXPIRY, needs_review: true, revision: 1, released: false, has_number: true, plainNumberStored: false }, events: [["number", "country", "expiry"]] }, "one row, the number sealed and waiting for its document check, one change event");
    return { screenshot: profile };
  });

  await run("refused-keeps-draft-1280", async () => {
    const { page } = await visit(await open(sara, 1280), PAGE);
    // A number that is too short: refused, with the reason, the country and expiry kept and the number not echoed.
    await fill(page, { country: "Bahrain", number: "123", expiry: EXPIRY });
    assert.equal(await save(page), 400, "a short number is refused");
    assert.equal(await alertText(page), "Enter a valid civil ID number", "the reason");
    await styledAlert(page);
    assert.equal(await page.locator("select[name=country]").inputValue(), "BH", "the country is kept");
    assert.equal(await page.getByLabel("Expiry date", { exact: true }).inputValue(), EXPIRY, "the expiry is kept");
    assert.equal(await page.getByLabel("Civil ID number", { exact: true }).inputValue(), "", "the number is not echoed");
    const refused = await layout(page, "Civil ID", "refused-number-1280");
    // An expired card: refused.
    await fill(page, { country: "Bahrain", number: "850101234", expiry: "2020-01-01" });
    assert.equal(await save(page), 400, "an expired card is refused");
    assert.equal(await alertText(page), "This civil ID has expired", "the reason");
    assert.equal((await page.content()).includes("850101234"), false, "the refused number is not echoed");
    assert.deepEqual(await stored(sara), NOTHING, "nothing is written");
    return refused;
  });

  await run("duplicate-number-390", async () => {
    const { digits } = kuwaitiNumber();
    const first = (await visit(await open(lina, 390), PAGE)).page;
    await fill(first, { number: digits, expiry: EXPIRY });
    assert.equal(await save(first), 200, "the first person saves the number");
    const linaBefore = await snapshot(lina);
    assert.notEqual(linaBefore.row, null, "the first person has a row to compare");
    const other = (await visit(await open(dana, 390), PAGE)).page;
    await fill(other, { number: digits, expiry: EXPIRY });
    assert.equal(await save(other), 409, "the same number for a second person is refused");
    assert.equal(await alertText(other), "Civil ID number already in use with other account!", "the reason");
    await styledAlert(other);
    assert.equal((await other.content()).includes(digits), false, "the number is not echoed");
    const refused = await layout(other, "Civil ID", "duplicate-number-390");
    assert.deepEqual(await stored(dana), NOTHING, "nothing is written for the second person");
    await unchangedSince(lina, linaBefore, "the first person's whole row and events are exactly as before, ciphertext and hash included");
    return refused;
  });

  await run("keep-number-change-expiry-1280", async () => {
    const { digits } = kuwaitiNumber();
    const context = await open(maha, 1280);
    let page = (await visit(context, PAGE)).page;
    await fill(page, { number: digits, expiry: EXPIRY });
    assert.equal(await save(page), 200, "the civil ID saves");
    // A blank number keeps the one on file: only the expiry changes.
    page = (await visit(context, PAGE)).page;
    await fill(page, { expiry: "2031-06-30" });
    assert.equal(await save(page), 200, "the new expiry saves");
    assert.equal(await shownRow(page), `•••• •••• ${digits.slice(-4)}, expires 2031-06-30`, "the same number, the new expiry");
    // Changing the country needs the number again.
    page = (await visit(context, PAGE)).page;
    const mahaBefore = await snapshot(maha);
    await fill(page, { country: "Bahrain" });
    assert.equal(await save(page), 400, "a country change without the number is refused");
    assert.equal(await alertText(page), "Enter the civil ID number again when changing country", "the reason");
    const refused = await layout(page, "Civil ID", "country-needs-number-1280");
    await unchangedSince(maha, mahaBefore, "the refused country change leaves the whole row and events exactly as before");
    assert.deepEqual(await stored(maha, digits), { row: { country: "KW", expiry: "2031-06-30", needs_review: true, revision: 2, released: false, has_number: true, plainNumberStored: false }, events: [["number", "country", "expiry"], ["expiry"]] }, "two saves; the second changed only the expiry");
    return refused;
  });

  await run("second-tab-stale-390", async () => {
    const who = await persona("huda");
    const context = await open(who, 390);
    const firstTab = (await visit(context, PAGE)).page, secondTab = (await visit(context, PAGE)).page;
    const one = kuwaitiNumber(), two = kuwaitiNumber();
    await fill(firstTab, { number: one.digits, expiry: EXPIRY });
    assert.equal(await save(firstTab), 200, "the first tab saves");
    const afterFirst = await snapshot(who);
    await fill(secondTab, { number: two.digits, expiry: "2031-01-01" });
    assert.equal(await save(secondTab), 409, "the second tab's save is stopped");
    assert.equal(await alertText(secondTab), "Your civil ID details changed. Review them and try again.", "the reason");
    assert.equal(await secondTab.getByLabel("Expiry date", { exact: true }).inputValue(), EXPIRY, "the form now shows the saved expiry");
    const stale = await layout(secondTab, "Civil ID", "second-tab-stale-390");
    await unchangedSince(who, afterFirst, "the stopped save leaves the whole row and events exactly as the first save left them, ciphertext and hash included");
    const after = await stored(who, two.digits);
    assert.equal(after.row.expiry, EXPIRY, "the first save stands");
    assert.equal(after.row.plainNumberStored, false, "the second number is not stored");
    assert.deepEqual(after.events, [["number", "country", "expiry"]], "only the first save is written");
    return stale;
  });

  await run("signed-out-401", async () => {
    const { page, status } = await visit(await open(null, 390), PAGE);
    assert.equal(status, 401, "signed out gets 401");
    assert.equal(await alertText(page), "Sign in again to continue safely.", "the reason");
    assert.equal(await page.locator("form[action='/profile/civil-id']").count(), 0, "no civil ID form is offered");
    return { screenshot: await shot(page, "signed-out-401") };
  });
} catch (error) {
  evidence.blocker = String(error?.message ?? error).split("\n")[0].slice(0, 300);
} finally {
  // Each cleanup step gets a bounded wait: one that hangs is recorded as a cleanup failure, the rest still run, and the
  // report is still written.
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
  process.stdout.write(`Civil ID browser acceptance: ${failed.length} of ${evidence.cases.length} not passed${evidence.blocker ? `; blocker: ${evidence.blocker}` : ""}${evidence.cleanupFailure ? `; cleanup: ${evidence.cleanupFailure}` : ""}\n`);
  process.exit(1);
}
process.stdout.write(`Civil ID browser acceptance: ${evidence.cases.length}/${evidence.cases.length} passed\n`);
