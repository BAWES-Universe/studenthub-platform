/**
 * U-04 in a real browser: staff send at /workspace/people/<person>/message, and the person's feed at /notifications.
 *
 * Real Chromium (the Playwright pin) drives the real gateway (createRuntimeLoginFromEnv -> createGatewayServer) over
 * HTTPS with a disposable CA (prepare-tls.mjs), backed by a database of its own on a loopback PostgreSQL server
 * (helpers/isolated-import-database: created fresh, migrated, dropped afterwards). Synthetic data only. Screenshots and
 * evidence.json are written; no cookies, session values, HTML, traces or HAR are recorded. TLS verification stays on.
 * Each case uses a person of its own. This is synthetic evidence for the pages in a browser, not release verification.
 *
 * Env: COMMS_BROWSER_DATABASE_URL (or DATABASE_URL), BROWSER_ACCEPTANCE_TLS_CERT and _KEY (and HOME with the CA trusted,
 * as prepare-tls.mjs prints), COMMS_FEED_BROWSER_ARTIFACTS (default artifacts/comms-feed-browser-acceptance). The pinned
 * Chromium is required; only COMMS_BROWSER_EXECUTABLE (a local run with another Chromium build) lifts the pin.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import path from "node:path";

const root = process.cwd();
const output = path.resolve(process.env.COMMS_FEED_BROWSER_ARTIFACTS || "artifacts/comms-feed-browser-acceptance");
const FEED = "/notifications";
const TAG = `cf${randomUUID().slice(0, 8)}`;
const TEXT = {
  photo: "StudentHub asked you to add a profile photo.",
  civilId: "StudentHub asked you to add your civil ID.",
  message: (body) => `Message from StudentHub: ${body}`,
  bodyRule: "A message needs 1 to 1000 characters; a request has no message.",
};
const names = [
  "staff-send-three-kinds", "staff-send-same-form-twice", "staff-send-refusals", "staff-send-keyboard",
  "feed-lines-newest-first", "feed-mark-one-read", "feed-mark-all-read", "feed-other-person-apart",
  ...[390, 1280].flatMap((width) => [`send-layout-${width}`, `feed-layout-${width}`]),
  "non-staff-not-found",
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
  await writeFile(path.join(output, "evidence.md"), `# Comms feed browser acceptance\n\n${verdict}Candidate ${evidence.candidateSha}, Chromium ${evidence.chromiumVersion} (pinned: ${evidence.pinnedChromium}).\n\n${lines.join("\n")}\n`);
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
  if (!record.given) { const honoured = await honourHandedOverDatabases(output, base, "comms_feed_browser_"); if (honoured.length) evidence.honouredHandoffs = honoured; }
  settleRunDatabase = () => record.settle(DROP_SETTLE_MS, (name, server) => databaseAbsent(base, name, server));
  cleanups.push(() => record.finish());
  try { db = await isolatedImportDatabase(base, "run", (drop) => cleanups.push(record.dropStep(drop, (name, server) => databaseAbsent(base, name, server))), "comms_feed_browser_", record.given, record.onCreated, undefined, record.hooks); } finally { console.log = log; }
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
    DATABASE_URL: db.own(db.url), OIDC_ISSUER: "https://synthetic-provider.invalid", OIDC_CLIENT_ID: "synthetic-comms-feed-browser",
    OIDC_CLIENT_SECRET: "synthetic-unused-not-a-provider-credential", OIDC_CALLBACK_URL: `${baseURL}/login/callback`,
    OIDC_AUTHORIZATION_URL: "https://synthetic-provider.invalid/authorize", OIDC_TOKEN_URL: "https://synthetic-provider.invalid/token",
    OIDC_JWKS_URL: "https://synthetic-provider.invalid/jwks", LOGIN_ALLOWED_RETURN_URLS: `${baseURL}/workspace`,
  });
  assert.ok(runtime, "the complete runtime is constructed");
  cleanups.push(() => runtime.close());
  gateway = createGatewayServer(undefined, undefined, undefined, runtime.application);

  // People: operator staff, and a person of their own for each case (so each case stands alone), each with a session.
  const persona = async (prefix, grants) => {
    const id = `${TAG}-${prefix}-${randomUUID()}`;
    await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `Person ${prefix} ${TAG}`, email: `${id}@example.invalid` }));
    await authz.grantMany(id, grants);
    const session = (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
    await logins.sessions.put({ id: session, personId: id });
    return { id, cookie: { name: "__Host-studenthub_session", value: session, domain: "localhost", path: "/", secure: true, httpOnly: true, sameSite: "Lax" } };
  };
  const staff = await persona("staff", [{ orgId: "root", role: "staff", scope: "subtree" }]);
  const person = (label) => persona(label, [{ orgId: "root", role: "candidate", scope: "self" }]);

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
  const shot = async (page, name) => { await page.screenshot({ path: path.join(output, `${name}.png`), fullPage: true, animations: "disabled" }); return `${name}.png`; };
  const count = async (sql, args = []) => (await pool.query(sql, args)).rows[0].n;
  const messagePath = (who) => `/workspace/people/${encodeURIComponent(who.id)}/message`;
  const choices = { profile_photo_request: "Ask for a profile photo", civil_id_request: "Ask for their civil ID", message: "Send a message" };
  /** Staff fill the send form on `page` (already open) and click Send; returns the answer's status. */
  const fillAndSend = async (page, kind, body) => {
    await page.getByRole("radio", { name: choices[kind], exact: true }).check();
    if (body !== undefined) await page.locator('textarea[name="body"]').fill(body);
    return submit(page, page.getByRole("button", { name: "Send" }));
  };
  /** Staff send one thing to `who` through the page in a fresh tab of their own; asserts it was sent. */
  const send = async (who, kind, body) => {
    const { page } = await visit(await open(staff), messagePath(who));
    assert.equal(await fillAndSend(page, kind, body), 201, `fixture: ${kind} sent`);
  };
  const feedItems = (page) => page.locator("main ol > li");
  const feedTexts = async (page) => (await feedItems(page).locator("a").allInnerTexts()).map((t) => t.trim());
  const bell = (page) => page.locator("header a.nav-item", { hasText: "Notifications" });
  const unreadOf = (who) => count("SELECT count(*)::int n FROM notifications WHERE recipient_principal_id = $1 AND read_at IS NULL", [who.id]);
  const run = async (name, work) => {
    const entry = evidence.cases.find((c) => c.name === name);
    try { Object.assign(entry, (await work()) ?? {}); entry.status = "PASS"; }
    catch (error) { entry.status = "FAIL"; entry.error = String(error?.message ?? error).split("\n")[0].slice(0, 300); }
    finally {
      // A context that will not close is a cleanup failure: record it (the run then fails) and close the rest.
      for (const context of contexts) await within(() => context.close(), "the close").catch((error) => { evidence.cleanupFailure ??= `closing a browser context after ${name}: ${String(error?.message ?? error).split("\n")[0].slice(0, 200)}`; });
      contexts.clear();
    }
  };
  await mkdir(output, { recursive: true });

  await run("staff-send-three-kinds", async () => {
    const to = await person("three");
    const context = await open(staff);
    const body = `Tea & <cake> at 4 ${TAG}`;
    let last;
    for (const [kind, text] of [["profile_photo_request"], ["civil_id_request"], ["message", body]]) {
      const { page, status } = await visit(context, messagePath(to));
      assert.equal(status, 200, "staff get the send form");
      await page.getByRole("heading", { level: 1, name: "Message this person" }).waitFor();
      assert.equal(await fillAndSend(page, kind, text), 201, `${kind}: sent`);
      await page.getByRole("heading", { level: 1, name: "Sent" }).waitFor();
      assert.equal(await page.getByRole("link", { name: "Send another" }).getAttribute("href"), messagePath(to), `${kind}: the page links back to the form`);
      last = page;
    }
    assert.deepEqual((await pool.query("SELECT kind, body FROM staff_messages WHERE recipient_principal_id = $1 ORDER BY created_at", [to.id])).rows,
      [{ kind: "profile_photo_request", body: null }, { kind: "civil_id_request", body: null }, { kind: "message", body }], "the three are stored as sent, the message as typed");
    assert.equal(await count("SELECT count(*)::int n FROM notifications WHERE recipient_principal_id = $1 AND kind = 'staff.message' AND read_at IS NULL", [to.id]), 3, "three unread feed rows");
    return { screenshot: await shot(last, "staff-send-three-kinds") };
  });

  await run("staff-send-same-form-twice", async () => {
    const to = await person("twice");
    const context = await open(staff);
    const { page: first } = await visit(context, messagePath(to));
    const { page: second } = await visit(context, messagePath(to));
    // The second tab holds the very same form (the same send key), as a double submit or a resent form would.
    const key = await first.locator('input[name="send_key"]').inputValue();
    assert.match(key, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, "the form carries a lower-case UUID send key");
    await second.locator('input[name="send_key"]').evaluate((input, value) => { input.value = value; }, key);
    assert.equal(await fillAndSend(first, "message", `Once ${TAG}`), 201, "the first submit is sent");
    assert.equal(await fillAndSend(second, "message", `Once ${TAG}`), 200, "the same form again is answered, not sent again");
    await second.getByRole("heading", { level: 1, name: "Already sent" }).waitFor();
    assert.equal(await count("SELECT count(*)::int n FROM staff_messages WHERE send_key = $1", [key]), 1, "one message is stored for the key");
    assert.equal(await unreadOf(to), 1, "one feed row");
    return { screenshot: await shot(second, "staff-send-same-form-twice") };
  });

  await run("staff-send-refusals", async () => {
    const to = await person("refused");
    const context = await open(staff);
    let last;
    for (const [label, kind, body] of [["an empty message", "message", ""], ["a request with a message", "civil_id_request", "Please"]]) {
      const { page } = await visit(context, messagePath(to));
      assert.equal(await fillAndSend(page, kind, body), 400, `${label}: refused with 400`);
      await page.getByRole("heading", { level: 1, name: "Not sent" }).waitFor();
      assert.ok((await page.locator("main").innerText()).includes(TEXT.bodyRule), `${label}: the page says why`);
      last = page;
    }
    assert.equal(await count("SELECT count(*)::int n FROM staff_messages WHERE recipient_principal_id = $1", [to.id]), 0, "nothing is stored");
    assert.equal(await count("SELECT count(*)::int n FROM notifications WHERE recipient_principal_id = $1", [to.id]), 0, "nothing reaches the feed");
    return { screenshot: await shot(last, "staff-send-refusals") };
  });

  await run("staff-send-keyboard", async () => {
    const to = await person("keys");
    const { page } = await visit(await open(staff), messagePath(to));
    // Keyboard only: arrows move within the radio group, Tab goes to the message, Tab to Send, Enter sends.
    await page.getByRole("radio", { name: choices.profile_photo_request, exact: true }).focus();
    await page.keyboard.press("Space");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    assert.equal(await page.evaluate(() => document.querySelector('input[name="kind"]:checked')?.value), "message", "the arrow keys pick Send a message");
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("name")), "body", "Tab moves to the message");
    await page.keyboard.type(`By keyboard ${TAG}`);
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Send", "Tab moves to Send");
    const [response] = await Promise.all([page.waitForNavigation(), page.keyboard.press("Enter")]);
    assert.equal(response.status(), 201, "Enter sends");
    assert.equal(await count("SELECT count(*)::int n FROM staff_messages WHERE recipient_principal_id = $1 AND body = $2", [to.id, `By keyboard ${TAG}`]), 1, "the message is stored");
  });

  await run("feed-lines-newest-first", async () => {
    const to = await person("feed");
    const body = `Bring <b>this</b> & that ${TAG}`;
    await send(to, "profile_photo_request");
    await send(to, "civil_id_request");
    await send(to, "message", body);
    const { page, status } = await visit(await open(to), FEED);
    assert.equal(status, 200, "the person gets their feed");
    assert.equal((await bell(page).innerText()).replace(/\s+/g, " ").trim(), "Notifications 3", "the bell shows 3 unread");
    assert.deepEqual(await feedTexts(page), [TEXT.message(body), TEXT.civilId, TEXT.photo], "the three lines, newest first, the message shown as typed");
    assert.deepEqual(await feedItems(page).locator("a").evaluateAll((links) => links.map((a) => a.getAttribute("href"))), ["/notifications", "/profile/civil-id", "/profile/documents"], "each line links to where to act");
    assert.equal(await feedItems(page).getByRole("button", { name: "Mark read" }).count(), 3, "each unread line can be marked read");
    assert.equal(await page.locator("main b").count(), 0, "the message's markup is text, not HTML");
    return { screenshot: await shot(page, "feed-lines-newest-first") };
  });

  await run("feed-mark-one-read", async () => {
    const to = await person("one");
    await send(to, "profile_photo_request");
    await send(to, "civil_id_request");
    const { page } = await visit(await open(to), FEED);
    const civil = feedItems(page).filter({ hasText: TEXT.civilId });
    assert.equal(await submit(page, civil.getByRole("button", { name: "Mark read" })), 200, "mark read lands back on the feed");
    assert.equal(new URL(page.url()).pathname, FEED, "back on /notifications");
    assert.equal((await bell(page).innerText()).replace(/\s+/g, " ").trim(), "Notifications 1", "the bell drops to 1");
    assert.equal(await feedItems(page).filter({ hasText: TEXT.civilId }).count(), 1, "the read line is still listed");
    assert.equal(await feedItems(page).filter({ hasText: TEXT.civilId }).getByRole("button").count(), 0, "the read line has no Mark read");
    assert.deepEqual((await pool.query("SELECT m.kind, n.read_at IS NOT NULL AS read FROM notifications n JOIN staff_messages m ON n.subject_reference = 'staff_message:' || m.id::text WHERE n.recipient_principal_id = $1 ORDER BY m.kind", [to.id])).rows,
      [{ kind: "civil_id_request", read: true }, { kind: "profile_photo_request", read: false }], "the civil ID row is stored as read, the photo row is not");
    assert.equal(await feedItems(page).filter({ hasText: TEXT.photo }).getByRole("button", { name: "Mark read" }).count(), 1, "the other line is still unread");
    assert.equal(await unreadOf(to), 1, "one row is still unread");
    return { screenshot: await shot(page, "feed-mark-one-read") };
  });

  await run("feed-mark-all-read", async () => {
    const to = await person("all");
    await send(to, "profile_photo_request");
    await send(to, "message", `All of it ${TAG}`);
    const { page } = await visit(await open(to), FEED);
    assert.equal(await submit(page, page.getByRole("button", { name: "Mark all read" })), 200, "mark all read lands back on the feed");
    assert.equal((await bell(page).innerText()).trim(), "Notifications", "the bell has no count");
    assert.equal(await page.getByRole("button", { name: "Mark read" }).count(), 0, "no line is left to mark");
    assert.equal(await feedItems(page).count(), 2, "both lines are still listed");
    assert.equal(await unreadOf(to), 0, "nothing is unread");
    return { screenshot: await shot(page, "feed-mark-all-read") };
  });

  await run("feed-other-person-apart", async () => {
    const to = await person("mine"), other = await person("theirs");
    await send(to, "message", `For you ${TAG}`);
    await send(other, "message", `For them ${TAG}`);
    const { page } = await visit(await open(other), FEED);
    assert.deepEqual(await feedTexts(page), [TEXT.message(`For them ${TAG}`)], "the other person sees only their own line");
    assert.equal((await bell(page).innerText()).replace(/\s+/g, " ").trim(), "Notifications 1", "and only their own count");
    assert.equal(await unreadOf(to), 1, "the first person's line is untouched");
  });

  for (const width of [390, 1280]) {
    await run(`send-layout-${width}`, async () => {
      const to = await person(`lay${width}`);
      const { page, status } = await visit(await open(staff, width), messagePath(to));
      assert.equal(status, 200, "the page loads");
      await noOverflow(page);
      for (const label of Object.values(choices)) assert.ok(await page.getByRole("radio", { name: label, exact: true }).isVisible(), `"${label}" is visible`);
      // Each choice is a line of its own, kept whole: the choices do not run together or break across lines.
      const lines = await page.locator("fieldset label").evaluateAll((labels) => labels.map((label) => {
        const range = document.createRange(); range.selectNodeContents(label);
        const rects = [...range.getClientRects()].filter((r) => r.width && r.height).sort((a, b) => a.top - b.top);
        return { text: label.textContent.trim(), top: rects[0].top, bottom: rects[0].bottom, wraps: rects.some((r) => r.top >= rects[0].bottom - 1) };
      }));
      assert.deepEqual(lines.map((l) => l.text), Object.values(choices), "the three choices, in order");
      assert.deepEqual(lines.filter((l) => l.wraps).map((l) => l.text), [], "no choice breaks across lines");
      assert.ok(lines.every((l, i) => i === 0 || l.top >= lines[i - 1].bottom - 1), "each choice starts below the one before");
      const box = await page.locator('textarea[name="body"]').boundingBox();
      const label = await page.locator('label[for="staff-message-body"]').boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= width + 1, "the message box fits the width");
      assert.ok(label && label.y + label.height <= box.y + 1, "the message label sits above its box");
      assert.ok(await page.evaluate(() => { const main = document.querySelector("main"); return main && main.getBoundingClientRect().left + parseFloat(getComputedStyle(main).paddingLeft) >= 16; }), "the page has a margin, so text does not start at the window's edge");
      return { screenshot: await shot(page, `send-layout-${width}`) };
    });
    await run(`feed-layout-${width}`, async () => {
      const to = await person(`feedlay${width}`);
      await send(to, "civil_id_request");
      await send(to, "message", `A longer message so the line has to wrap on a phone screen, which is fine for text ${TAG}`);
      const { page, status } = await visit(await open(to, width), FEED);
      assert.equal(status, 200, "the person gets their feed");
      assert.equal(new URL(page.url()).pathname, FEED, "on /notifications, not a sign-in or error page");
      assert.equal(await feedItems(page).count(), 2, "both lines are listed");
      await noOverflow(page);
      // Buttons and the bell keep their words whole: each sits on one line.
      const wrapped = await page.evaluate(() => [...document.querySelectorAll("main button, header a.nav-item, header button")]
        // A badge sits higher or lower than the text beside it, so a second line is a box that starts below the first ends.
        .filter((el) => { const range = document.createRange(); range.selectNodeContents(el); const rects = [...range.getClientRects()].filter((r) => r.width && r.height).sort((a, b) => a.top - b.top); return rects.some((r) => r.top >= rects[0].bottom - 1); })
        .map((el) => el.textContent.trim()));
      assert.deepEqual(wrapped, [], `no button or bell wraps onto a second line (wrapped: ${wrapped.join(", ")})`);
      return { screenshot: await shot(page, `feed-layout-${width}`) };
    });
  }

  await run("non-staff-not-found", async () => {
    const to = await person("target"), outsider = await person("outsider");
    const { page, status } = await visit(await open(outsider), messagePath(to));
    assert.equal(status, 404, "a person who is not staff gets not found for the send page");
    await page.getByRole("heading", { level: 1, name: "Not found" }).waitFor();
    assert.equal(await page.locator("form").count(), 0, "and no form");
    const signedOut = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    contexts.add(signedOut);
    const feed = await visit(signedOut, FEED);
    assert.equal(feed.status, 401, "signed out, the feed asks for sign-in");
    assert.equal(await count("SELECT count(*)::int n FROM staff_messages WHERE recipient_principal_id = $1", [to.id]), 0, "nothing is sent");
    return { screenshot: await shot(page, "non-staff-not-found") };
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
  process.stdout.write(`comms feed browser acceptance: ${failed.length} of ${evidence.cases.length} not passed${evidence.blocker ? `; blocker: ${evidence.blocker}` : ""}${evidence.cleanupFailure ? `; cleanup: ${evidence.cleanupFailure}` : ""}\n`);
  process.exit(1);
}
process.stdout.write(`comms feed browser acceptance: ${evidence.cases.length}/${evidence.cases.length} passed\n`);
