/**
 * The shared failure pages in a real browser: U-07 /error/<kind> (not found, server, app error, offline), the gateway's
 * not-found wildcard, a refusal hidden as a missing page, and the page the gateway shows when it cannot reach its
 * database. A signed-in person sees nothing about their account on any of them, and nothing they have is changed.
 *
 * Real Chromium (the Playwright pin) drives the real gateway (createRuntimeLoginFromEnv -> createGatewayServer) over
 * HTTPS with a disposable CA (prepare-tls.mjs), backed by a database of its own on a loopback PostgreSQL server
 * (helpers/isolated-import-database: created fresh, migrated, dropped afterwards; assertLoopbackDatabase before the
 * first connection). A second gateway over the same database name on 127.0.0.1 port 1, where no
 * PostgreSQL listens, gives the unhandled failure. Screenshots and evidence.json are written; no cookies, session values,
 * HTML, traces or HAR are recorded.
 * TLS verification stays on. This is synthetic evidence for the pages in a browser, not release verification.
 *
 * Env: COMMS_BROWSER_DATABASE_URL (or DATABASE_URL), BROWSER_ACCEPTANCE_TLS_CERT and _KEY (and HOME with the CA trusted,
 * as prepare-tls.mjs sets), COMMS_ERROR_PAGES_BROWSER_ARTIFACTS (default artifacts/comms-error-pages-browser-acceptance).
 * The pinned Chromium is required; only COMMS_BROWSER_EXECUTABLE (a local run with another Chromium build) lifts the
 * pin, and the evidence says so.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

const root = process.cwd();
const output = path.resolve(process.env.COMMS_ERROR_PAGES_BROWSER_ARTIFACTS || "artifacts/comms-error-pages-browser-acceptance");
const TAG = `ep${randomUUID().slice(0, 8)}`;
// Names take letters only, so the run's word is the tag spelled in letters.
const WORD = `W${TAG.slice(2).replace(/[0-9]/g, (d) => "ghijklmnop"[Number(d)])}`;
const names = [
  "each-kind-390", "each-kind-1280", "start-again-keyboard-1280", "app-sends-to-offline-390", "wildcard-not-echoed-390",
  "hidden-refusal-1280", "unhandled-failure-390",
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
  await writeFile(path.join(output, "evidence.md"), `# Shared failure pages browser acceptance\n\n${verdict}Candidate ${evidence.candidateSha}, Chromium ${evidence.chromiumVersion} (pinned: ${evidence.pinnedChromium}).\n\n${lines.join("\n")}\n`);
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
  // A supervisor (the close control) may hand over the exact database name, and asks for evidence once this run created it.
  const { recordedRunDatabase, databaseAbsent, honourHandedOverDatabases } = await import("../../dist/tools/browser-acceptance/src/run-database.js");
  // The run records its database's exact name in a new file of its own in the output folder the moment its CREATE
  // commits, and marks it dropped once its own drop succeeds (tools/browser-acceptance/src/run-database.ts).
  const record = recordedRunDatabase(output, TAG);
  // A direct run (no supervisor) first honours what earlier direct runs handed over in this output folder: each record
  // there with handoff: true, made on this same server, names one database of this runner's, dropped by that exact name
  // and checked gone.
  if (!record.given) { const honoured = await honourHandedOverDatabases(output, base, "comms_errpages_browser_"); if (honoured.length) evidence.honouredHandoffs = honoured; }
  settleRunDatabase = () => record.settle(DROP_SETTLE_MS, (name, server) => databaseAbsent(base, name, server));
  cleanups.push(() => record.finish());
  try { db = await isolatedImportDatabase(base, "run", (drop) => cleanups.push(record.dropStep(drop, (name, server) => databaseAbsent(base, name, server))), "comms_errpages_browser_", record.given, record.onCreated, undefined, record.hooks); } finally { console.log = log; }
  const pool = db.pool, authz = new PostgresAuthzStore(pool);
  const logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  cleanups.push(() => logins.close?.());
  await authz.upsertOrganization(createOrganization({ id: "root", name: "StudentHub" }));

  // The gateway over HTTPS on localhost, with the disposable certificate.
  const certPath = process.env.BROWSER_ACCEPTANCE_TLS_CERT, keyPath = process.env.BROWSER_ACCEPTANCE_TLS_KEY;
  assert.ok(certPath && keyPath, "BROWSER_ACCEPTANCE_TLS_CERT and BROWSER_ACCEPTANCE_TLS_KEY are required (prepare-tls.mjs)");
  const tls = { cert: await readFile(certPath), key: await readFile(keyPath) };
  /** A gateway over `databaseUrl`, served over HTTPS on localhost; returns its origin. */
  const serve = async (databaseUrl, label) => {
    let gateway;
    const server = createServer(tls, (req, res) => gateway.emit("request", req, res));
    cleanups.push(async () => { server.closeAllConnections(); if (server.listening) await new Promise((resolve) => server.close(resolve)); });
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "localhost", resolve); });
    const origin = `https://localhost:${server.address().port}`;
    const runtime = createRuntimeLoginFromEnv({
      DATABASE_URL: databaseUrl, OIDC_ISSUER: "https://synthetic-provider.invalid", OIDC_CLIENT_ID: `synthetic-error-pages-browser-${label}`,
      OIDC_CLIENT_SECRET: "synthetic-unused-not-a-provider-credential", OIDC_CALLBACK_URL: `${origin}/login/callback`,
      OIDC_AUTHORIZATION_URL: "https://synthetic-provider.invalid/authorize", OIDC_TOKEN_URL: "https://synthetic-provider.invalid/token",
      OIDC_JWKS_URL: "https://synthetic-provider.invalid/jwks", LOGIN_ALLOWED_RETURN_URLS: `${origin}/profile`,
    });
    assert.ok(runtime, `the complete ${label} runtime is constructed`);
    cleanups.push(() => runtime.close());
    gateway = createGatewayServer(undefined, undefined, undefined, runtime.application);
    return origin;
  };
  const baseURL = await serve(db.own(db.url), "live");
  // The unreachable gateway: the same database name on 127.0.0.1 port 1, where no PostgreSQL listens, so every query
  // fails and nothing anywhere can be read or written. A host, hostaddr or port query parameter would override that
  // address and could reach a live database, so the URL drops them, and the run checks that none is left.
  const dead = new URL(db.own(db.url));
  dead.hostname = "127.0.0.1"; dead.port = "1";
  for (const key of ["host", "hostaddr", "port"]) dead.searchParams.delete(key);
  assert.deepEqual(["host", "hostaddr", "port"].filter((key) => dead.searchParams.has(key)), [], "the unreachable URL carries no address override");
  const deadURL = await serve(dead.toString(), "unreachable");


  const executablePath = process.env.COMMS_BROWSER_EXECUTABLE;
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : { channel: "chromium" }) });
  cleanups.push(() => browser.close());
  evidence.chromiumVersion = browser.version();
  evidence.pinnedChromium = !executablePath;
  if (!executablePath) assert.equal(evidence.chromiumVersion, evidence.expectedChromiumVersion, "the installed Chromium is the pinned one");

  const contexts = new Set();
  const open = async (who, width = 1280, options = {}) => {
    const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: "block", ...options });
    contexts.add(context);
    if (who) await context.addCookies([who.cookie]);
    return context;
  };
  const visit = async (context, route) => {
    const page = await context.newPage();
    const response = await page.goto(baseURL + route);
    return { page, status: response.status(), response };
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
  // People: Noor, signed in, with a display name that must never show on a failure page, and an unknown session.
  const noorId = `${TAG}-noor-${randomUUID()}`, name = `Noor ${WORD}`;
  await authz.registerPrincipal(createPrincipal({ id: noorId, pbuuids: [], email: `${noorId}@example.invalid` }));
  await pool.query("INSERT INTO person_profiles (principal_id, display_name, display_name_written_at) VALUES ($1, $2, now())", [noorId, name]);
  const cookie = (value) => ({ name: "__Host-studenthub_session", value, domain: "localhost", path: "/", secure: true, httpOnly: true, sameSite: "Lax" });
  const noorSession = (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
  await logins.sessions.put({ id: noorSession, personId: noorId });
  const noor = { cookie: cookie(noorSession) }, unknown = { cookie: cookie((randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43)) };
  /** What is stored about Noor and the run: it must survive every failure page untouched. */
  const stored = async () => ({
    sessions: (await pool.query("SELECT count(*)::int AS n FROM login_sessions WHERE person_id = $1", [noorId])).rows[0].n,
    profile: (await pool.query("SELECT to_jsonb(p) AS row FROM person_profiles p WHERE principal_id = $1", [noorId])).rows[0]?.row ?? null,
    audits: (await pool.query("SELECT count(*)::int AS n FROM authorization_mutation_audit")).rows[0].n,
  });
  const before = await stored();
  assert.equal(before.sessions, 1, "Noor has one session");
  const unchanged = async () => assert.deepEqual(await stored(), before, "Noor's session and profile, and the audit, are unchanged");

  // The pages' words, pinned here so a change to the shared pages is noticed.
  const TITLE = { "not-found": "We can’t find that page.", server: "StudentHub isn’t responding right now.", "app-error": "Something went wrong on this page.", offline: "You seem to be offline." };
  const STATUS = { "not-found": 404, server: 200, "app-error": 200, offline: 200 };
  const CHECK = "check whether it went through before you try it again";
  // The link's name; its arrow is hidden from assistive technology, so it is only in the text.
  const START = "Start again from StudentHub", START_TEXT = `${START} →`;
  /** What a person sees of the page's main content. */
  const seen = (page) => page.locator("main").innerText();
  /** Nothing about the account: no name, no sign-out, no session value. */
  const anonymous = async (page) => {
    const text = await page.locator("body").innerText();
    for (const secret of [name, WORD, "Sign out", noorSession, noorId]) assert.ok(!text.includes(secret), "nothing about the account is shown");
    assert.equal(await page.locator("form").count(), 0, "no form");
  };
  /** The browser's cookies are only what the context started with: a failure page sets none. */
  /**
   * A failure response sets no cookie: not a new one, and not the session cookie again under its own name, even with the
   * same value. The header is checked on the response itself, so a later page cannot hide an earlier one; no value is
   * recorded.
   */
  const noSetCookie = async (response, what) => assert.equal(await response.headerValue("set-cookie"), null, `${what} sends no Set-Cookie`);
  /** Opens a failure page and checks its response sets no cookie. */
  const failure = async (context, route) => { const visited = await visit(context, route); await noSetCookie(visited.response, route); return visited; };
  /**
   * The browser's cookies at the end are exactly those it started with, compared whole (value, expiry and flags) in
   * memory. The message names no value.
   */
  const sameCookies = async (context, start) => assert.ok(isDeepStrictEqual(await context.cookies(), start), "the browser's cookies are exactly those it started with");

  for (const width of [390, 1280]) await run(`each-kind-${width}`, async () => {
    const shots = [];
    // Every kind, for Noor, a signed-out visitor and an unknown session: the same page, with nothing about the account.
    for (const who of [noor, null, unknown]) {
      const context = await open(who, width);
      const start = await context.cookies();
      for (const kind of Object.keys(TITLE)) {
        const { page, status } = await failure(context, `/error/${kind}`);
        assert.equal(status, STATUS[kind], `${kind} answers ${STATUS[kind]}`);
        assert.equal(await page.title(), `${TITLE[kind]} · StudentHub`, `${kind} has its own title`);
        assert.deepEqual(await page.locator("h1").allInnerTexts(), [TITLE[kind]], `${kind} has one heading`);
        assert.equal(await page.getByRole("link", { name: START, exact: true }).getAttribute("href"), "/", "it links back to the start");
        if (kind !== "not-found") assert.ok((await seen(page)).includes(CHECK), `${kind} says to check the last save`);
        await anonymous(page);
        if (who === noor) shots.push((await layout(page, TITLE[kind], `${kind}-${width}`)).screenshot);
        else assert.equal(await seen(page), await seen((await failure(await open(noor, width), `/error/${kind}`)).page), "the same page for everyone");
      }
      await sameCookies(context, start);
    }
    await unchanged();
    return { screenshot: shots.join(", ") };
  });

  await run("start-again-keyboard-1280", async () => {
    // Keyboard only: from the server page, Tab reaches "Start again from StudentHub" and Enter goes to the start, where
    // Noor is still signed in.
    const context = await open(noor, 1280);
    const start = await context.cookies();
    const { page } = await failure(context, "/error/server");
    let reached = false;
    for (let i = 0; i < 10 && !reached; i += 1) { await page.keyboard.press("Tab"); reached = await page.evaluate((t) => document.activeElement?.textContent?.trim() === t, START_TEXT); }
    assert.ok(reached, "Tab reaches the start link");
    const focus = await page.evaluate(() => { const el = document.activeElement; const style = getComputedStyle(el); return style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0; });
    assert.ok(focus, "the focused link shows a focus outline");
    const saved = { screenshot: await shot(page, "start-again-focus-1280") };
    assert.equal(await follow(page, () => page.keyboard.press("Enter")), 200, "Enter starts again");
    assert.equal(where(page), "/", "at the start");
    const profile = (await visit(context, "/profile")).page;
    assert.ok((await profile.locator("body").innerText()).includes("Sign out"), "Noor is still signed in");
    await sameCookies(context, start);
    await unchanged();
    return saved;
  });

  await run("app-sends-to-offline-390", async () => {
    // An app sends the person to the offline page once it is back online, as a script navigation from one of its pages.
    const context = await open(noor, 390);
    const { page } = await visit(context, "/profile");
    const failed = [], foreign = [];
    page.on("requestfailed", (request) => failed.push(request.url()));
    page.on("request", (request) => { if (new URL(request.url()).origin !== baseURL) foreign.push(request.url()); });
    const start = await context.cookies();
    const [offline] = await Promise.all([page.waitForNavigation(), page.evaluate(() => { location.assign("/error/offline"); })]);
    assert.equal(offline.status(), 200, "the offline page answers");
    await noSetCookie(offline, "/error/offline");
    assert.equal(where(page), "/error/offline", "on the offline page");
    assert.deepEqual(await page.locator("h1").allInnerTexts(), [TITLE.offline], "the offline heading");
    await page.waitForLoadState("load");
    // The page needs nothing from anywhere else, and every part of it loads.
    assert.deepEqual(foreign, [], "nothing is fetched from another origin");
    assert.deepEqual(failed, [], "every part of the page loads");
    await anonymous(page);
    const saved = await layout(page, TITLE.offline, "app-sends-to-offline-390");
    // With JavaScript off, the page is the same and its link still works: it needs no script.
    const noScript = await open(noor, 390, { javaScriptEnabled: false });
    const plain = (await failure(noScript, "/error/offline")).page;
    assert.equal(await seen(plain), await seen(page), "the same page without JavaScript");
    assert.equal(await follow(plain, () => plain.getByRole("link", { name: START, exact: true }).click()), 200, "the link works without JavaScript");
    assert.equal(where(plain), "/", "at the start");
    await sameCookies(context, start);
    await unchanged();
    return saved;
  });

  await run("wildcard-not-echoed-390", async () => {
    // An address that does not exist, with markup in its path and query: the not-found page, nothing echoed.
    const marker = `zz${WORD}`;
    const context = await open(noor, 390);
    const start = await context.cookies();
    const { page, status } = await failure(context, `/no/such/${marker}?q=%3Cb%3E${marker}%3C%2Fb%3E`);
    assert.equal(status, 404, "not found");
    assert.deepEqual(await page.locator("h1").allInnerTexts(), [TITLE["not-found"]], "the not-found page");
    assert.ok(!(await page.content()).includes(marker), "neither the path nor the query is echoed");
    assert.equal(await page.locator("main b").count(), 0, "no markup from the address");
    assert.equal(await seen(page), await seen((await failure(context, "/error/not-found")).page), "the same page as /error/not-found");
    await anonymous(page);
    const saved = await layout(page, TITLE["not-found"], "wildcard-not-echoed-390");
    await sameCookies(context, start);
    await unchanged();
    return saved;
  });

  await run("hidden-refusal-1280", async () => {
    // Pages Noor may not open look exactly like an address that does not exist.
    const context = await open(noor, 1280);
    const start = await context.cookies();
    const missing = await seen((await failure(context, "/no/such/page")).page);
    for (const route of ["/workspace/people", "/profile/edit/salary"]) {
      const { page, status } = await failure(context, route);
      assert.equal(status, 404, `${route} is not found`);
      assert.equal(await seen(page), missing, `${route} looks like a missing page`);
      await anonymous(page);
    }
    const page = (await failure(context, "/workspace/people")).page;
    await sameCookies(context, start);
    await unchanged();
    return { screenshot: await shot(page, "hidden-refusal-1280") };
  });

  await run("unhandled-failure-390", async () => {
    // The gateway cannot reach its database: the browser gets the server page with 503 and no error detail.
    const context = await open(noor, 390);
    const start = await context.cookies();
    const page = await context.newPage();
    const response = await page.goto(deadURL + "/workspace/people");
    assert.equal(response.status(), 503, "the unhandled failure answers 503");
    await noSetCookie(response, "the unhandled failure");
    assert.deepEqual(await page.locator("h1").allInnerTexts(), [TITLE.server], "the server page");
    assert.ok((await seen(page)).includes(CHECK), "it says to check the last save");
    const text = await page.locator("body").innerText();
    for (const detail of ["ECONNREFUSED", "127.0.0.1", "Error:", "postgres", "stack", " at "]) assert.ok(!text.includes(detail), `no error detail (${detail.trim()})`);
    await anonymous(page);
    const saved = await layout(page, TITLE.server, "unhandled-failure-390");
    assert.equal(await page.getByRole("link", { name: START, exact: true }).getAttribute("href"), "/", "it links back to the start");
    await sameCookies(context, start);
    await unchanged();
    return saved;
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
  process.stdout.write(`Shared failure pages browser acceptance: ${failed.length} of ${evidence.cases.length} not passed${evidence.blocker ? `; blocker: ${evidence.blocker}` : ""}${evidence.cleanupFailure ? `; cleanup: ${evidence.cleanupFailure}` : ""}\n`);
  process.exit(1);
}
process.stdout.write(`Shared failure pages browser acceptance: ${evidence.cases.length}/${evidence.cases.length} passed\n`);
