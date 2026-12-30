/**
 * The profile in Arabic, in a real browser: a person switches /profile to Arabic through its own language form
 * (POST /profile/language/preview, then the review page's Confirm), reads the profile right to left, edits a field in
 * Arabic, has an Arabic refusal, and switches back. Every change is checked against person_preferences, the person's
 * person_profiles name and their profile.safe_write audit count.
 *
 * Real Chromium (the Playwright pin) drives the real gateway (createRuntimeLoginFromEnv -> createGatewayServer) over
 * HTTPS with a disposable CA (prepare-tls.mjs), backed by a database of its own on a loopback PostgreSQL server
 * (helpers/isolated-import-database: created fresh, migrated, dropped afterwards; assertLoopbackDatabase before the
 * first connection). A random SAFE_WRITE_SIGNING_KEY is set for the run, so the language form and the profile edits are wired as in the gateway. Screenshots and evidence.json are written; no cookies, session values, HTML, traces or HAR are recorded.
 * TLS verification stays on. This is synthetic evidence for the pages in a browser, not release verification.
 *
 * Env: COMMS_BROWSER_DATABASE_URL (or DATABASE_URL), BROWSER_ACCEPTANCE_TLS_CERT and _KEY (and HOME with the CA trusted,
 * as prepare-tls.mjs sets), COMMS_ARABIC_PROFILE_BROWSER_ARTIFACTS (default artifacts/comms-arabic-profile-browser-acceptance).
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

const root = process.cwd();
const output = path.resolve(process.env.COMMS_ARABIC_PROFILE_BROWSER_ARTIFACTS || "artifacts/comms-arabic-profile-browser-acceptance");
const TAG = `ar${randomUUID().slice(0, 8)}`;
// Names take letters only, so the run's word is the tag spelled in letters.
const WORD = `W${TAG.slice(2).replace(/[0-9]/g, (d) => "ghijklmnop"[Number(d)])}`;
const names = [
  "switch-to-arabic-390", "arabic-profile-1280", "edit-name-arabic-390", "back-to-english-1280",
  "arabic-feed-390", "arabic-feed-1280", "arabic-area-390", "arabic-area-1280",
  "arabic-background-390", "arabic-background-1280",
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
  await writeFile(path.join(output, "evidence.md"), `# Arabic profile browser acceptance\n\n${verdict}Candidate ${evidence.candidateSha}, Chromium ${evidence.chromiumVersion} (pinned: ${evidence.pinnedChromium}).\n\n${lines.join("\n")}\n`);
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
  const { PostgresAuthzStore, PostgresLoginStore, safeWritePrincipalRef } = await import("@studenthub/db");
  const { createRuntimeLoginFromEnv } = await import("../../dist/apps/gateway/src/login-runtime.js");
  const { createGatewayServer } = await import("../../dist/apps/gateway/src/index.js");
  const { createRuntimeProfileRecordsFromEnv } = await import("../../dist/apps/gateway/src/profile-records-runtime.js");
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
  if (!record.given) { const honoured = await honourHandedOverDatabases(output, base, "comms_arabic_browser_"); if (honoured.length) evidence.honouredHandoffs = honoured; }
  settleRunDatabase = () => record.settle(DROP_SETTLE_MS, (name, server) => databaseAbsent(base, name, server));
  cleanups.push(() => record.finish());
  try { db = await isolatedImportDatabase(base, "run", (drop) => cleanups.push(record.dropStep(drop, (name, server) => databaseAbsent(base, name, server))), "comms_arabic_browser_", record.given, record.onCreated, undefined, record.hooks); } finally { console.log = log; }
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
    DATABASE_URL: db.own(db.url), OIDC_ISSUER: "https://synthetic-provider.invalid", OIDC_CLIENT_ID: "synthetic-arabic-profile-browser",
    OIDC_CLIENT_SECRET: "synthetic-unused-not-a-provider-credential", OIDC_CALLBACK_URL: `${baseURL}/login/callback`,
    OIDC_AUTHORIZATION_URL: "https://synthetic-provider.invalid/authorize", OIDC_TOKEN_URL: "https://synthetic-provider.invalid/token",
    OIDC_JWKS_URL: "https://synthetic-provider.invalid/jwks", LOGIN_ALLOWED_RETURN_URLS: `${baseURL}/profile`, SAFE_WRITE_SIGNING_KEY: randomBytes(32).toString("base64"),
  };
  const runtime = createRuntimeLoginFromEnv(env);
  assert.ok(runtime, "the complete runtime is constructed");
  cleanups.push(() => runtime.close());
  // The production profile records runtime, wired as in the gateway, for the education and experience page.
  const records = createRuntimeProfileRecordsFromEnv(env);
  assert.ok(records, "the profile records runtime is constructed");
  cleanups.push(() => records.close());
  gateway = createGatewayServer(undefined, undefined, undefined, runtime.application, undefined, undefined, undefined, undefined, records);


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
  // People: one per journey, so each journey starts from an English-speaking person with no profile row, whether it runs
  // alone or after the others.
  const persona = async (prefix) => {
    const id = `${TAG}-${prefix}-${randomUUID()}`;
    await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid` }));
    const session = (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
    await logins.sessions.put({ id: session, personId: id });
    return { id, cookie: { name: "__Host-studenthub_session", value: session, domain: "localhost", path: "/", secure: true, httpOnly: true, sameSite: "Lax" } };
  };
  const [noor, sara, lina, dana, rana, huda, maha, reem, aya, jana] = [await persona("noor"), await persona("sara"), await persona("lina"), await persona("dana"), await persona("rana"), await persona("huda"), await persona("maha"), await persona("reem"), await persona("aya"), await persona("jana")];
  // Two areas in the run's own catalogue: Bayan with its Arabic names and coordinates, and one with no details.
  const BAYAN = randomUUID(), PLAIN = randomUUID();
  for (const [id, name] of [[BAYAN, "Bayan"], [PLAIN, `Plain ${WORD}`]]) await pool.query("INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,status,created_by_ref,updated_by_ref,created_at,updated_at) VALUES($1,'area',$2,lower($2),'active',$3,$3,now(),now())", [id, name, "a".repeat(64)]);
  await pool.query("INSERT INTO catalogue_area_details(area_id,name_ar,governorate_en,governorate_ar,latitude,longitude,created_at,updated_at) VALUES($1,'بيان','Hawalli','حولي',29.303,48.048,now(),now())", [BAYAN]);
  /** The area a person has saved: its id and coordinates as stored. */
  const savedArea = async (who) => (await pool.query("SELECT area_id::text AS area, latitude::text AS lat, longitude::text AS lon FROM person_locations WHERE principal_id = $1", [who.id])).rows[0] ?? null;
  /** Two hours decisions in the person's feed (kinds that read no other table), newest last. */
  const feedFor = async (who) => {
    for (const [kind, workDate] of [["work.session_approved", "2026-11-10"], ["work.session_rejected", "2026-11-11"]]) {
      await pool.query("INSERT INTO notifications(recipient_principal_id,kind,subject_reference,parameters,dedupe_key) VALUES ($1,$2,$3,$4,$5)", [who.id, kind, `work_session:${TAG}-${workDate}`, JSON.stringify({ workDate }), `${TAG}-${who.id}-${kind}`]);
    }
  };
  const unread = async (who) => (await pool.query("SELECT count(*)::int AS n FROM notifications WHERE recipient_principal_id = $1 AND read_at IS NULL", [who.id])).rows[0].n;
  const FEED_AR = ["تم رفض ساعاتك المسجلة في \u20662026-11-11\u2069.", "تمت الموافقة على ساعاتك المسجلة في \u20662026-11-10\u2069."];
  /** A person's stored language, display name and count of profile.safe_write audit rows. */
  const stored = async (who) => ({
    language: (await pool.query("SELECT language FROM person_preferences WHERE principal_id = $1", [who.id])).rows[0]?.language ?? null,
    name: (await pool.query("SELECT display_name FROM person_profiles WHERE principal_id = $1", [who.id])).rows[0]?.display_name ?? null,
    audits: (await pool.query("SELECT count(*)::int AS n FROM authorization_mutation_audit WHERE target_principal_ref = $1 AND operation = 'profile.safe_write'", [safeWritePrincipalRef(who.id)])).rows[0].n,
  });
  const direction = (page) => page.locator("html").evaluate((el) => ({ lang: el.lang, dir: el.dir, computed: getComputedStyle(document.body).direction }));
  const RTL = { lang: "ar", dir: "rtl", computed: "rtl" }, LTR = { lang: "en", dir: "ltr", computed: "ltr" };
  /** The shared layout checks, plus, on an Arabic page, the right-hand margin and the heading starting at the right. */
  const layoutRtl = async (page, heading, label) => {
    const saved = await layout(page, heading, label);
    assert.deepEqual(await direction(page), RTL, "the page reads right to left");
    const edges = await page.getByRole("heading", { level: 1 }).evaluate((h) => {
      const range = document.createRange(); range.selectNodeContents(h);
      const text = range.getBoundingClientRect(), box = h.getBoundingClientRect();
      return { margin: innerWidth - box.right, startsRight: Math.abs(box.right - text.right) <= 2 };
    });
    assert.ok(edges.margin >= 16, "the page keeps its right-hand margin");
    assert.equal(edges.startsRight, true, "the heading starts at the right");
    return saved;
  };
  /** The bell's name and label in the page's header. */
  const bell = (page) => page.locator('a[href="/notifications"]').evaluate((a) => ({ text: a.textContent.trim(), label: a.getAttribute("aria-label") }));
  /** Switches language with the profile's own form: pick it, press the review button, then Confirm change. */
  const switchTo = async (page, value, reviewButton, confirmButton) => {
    await page.locator("#profile-language").selectOption(value);
    assert.equal(await follow(page, () => page.getByRole("button", { name: reviewButton, exact: true }).click()), 200, "the review page opens");
    assert.equal(new URL(page.url()).pathname, "/profile/language/review", "on the review page");
    const review = await page.locator("main").innerText();
    assert.equal(await follow(page, () => page.getByRole("button", { name: confirmButton, exact: true }).click()), 200, "the change is confirmed");
    assert.equal(new URL(page.url()).pathname, "/profile", "back on the profile");
    return review;
  };
  const toArabic = (page) => switchTo(page, "ar", "Review change", "Confirm change");

  await run("switch-to-arabic-390", async () => {
    const { page } = await visit(await open(noor, 390), "/profile");
    assert.deepEqual(await direction(page), LTR, "the profile starts in English");
    assert.deepEqual(await bell(page), { text: "Notifications", label: "Notifications" }, "the English bell");
    assert.deepEqual(await page.locator("#profile-language option").allInnerTexts(), ["English", "العربية"], "the two languages, each in its own script");
    const review = await toArabic(page);
    assert.ok(review.includes("Review language change") && review.includes("Arabic"), "the review page names the change");
    assert.deepEqual(await direction(page), RTL, "the profile is now Arabic, right to left");
    assert.equal(await page.getByRole("heading", { level: 1 }).innerText(), "ملفي الشخصي", "the Arabic heading");
    assert.deepEqual(await bell(page), { text: "الإشعارات", label: "الإشعارات" }, "the bell is in Arabic too");
    assert.equal(await page.locator("#profile-language").inputValue(), "ar", "the form shows Arabic chosen");
    const saved = await layoutRtl(page, "ملفي الشخصي", "switch-to-arabic-390");
    assert.deepEqual(await stored(noor), { language: "ar", name: null, audits: 1 }, "the language alone is saved, with one audit row");
    return saved;
  });

  await run("arabic-profile-1280", async () => {
    const context = await open(sara, 1280);
    const { page } = await visit(context, "/profile");
    await toArabic(page);
    const saved = await layoutRtl(page, "ملفي الشخصي", "arabic-profile-1280");
    // Every Edit link on the profile reads in Arabic.
    const edits = await page.locator("main a.p-edit").evaluateAll((links) => links.map((a) => a.textContent.trim()));
    assert.ok(edits.length > 0 && edits.every((t) => /[\u0600-\u06ff]/.test(t) && !/[A-Za-z]/.test(t)), `every Edit link is Arabic (${[...new Set(edits)].join(", ")})`);
    // A reload keeps Arabic: it is the stored preference, not a page state.
    await page.reload();
    assert.deepEqual(await direction(page), RTL, "a reload stays Arabic");
    // Another page of the person's opens in Arabic too.
    // The form itself must open: an Arabic 503 page would also read right to left.
    const { page: other, status: otherStatus } = await visit(context, "/profile/edit/objective");
    assert.equal(otherStatus, 200, "the edit form opens");
    assert.equal(await other.locator("#profile-edit-form").isVisible(), true, "the form is shown");
    assert.equal(await other.locator('#profile-edit-form [name="value"]').isVisible(), true, "the objective field is shown");
    assert.equal(await other.getByLabel("الهدف المهني", { exact: true }).isVisible(), true, "the field has its Arabic label");
    assert.deepEqual(await direction(other), RTL, "the edit form is Arabic");
    assert.deepEqual(await stored(sara), { language: "ar", name: null, audits: 1 }, "one saved language");
    return saved;
  });

  await run("edit-name-arabic-390", async () => {
    const context = await open(lina, 390);
    await toArabic((await visit(context, "/profile")).page);
    const page = (await visit(context, "/profile/edit/displayName")).page;
    const form = await layoutRtl(page, "تعديل الاسم المعروض", "edit-name-form-390");
    const input = page.getByLabel("الاسم المعروض", { exact: true });
    // A one-word Arabic name, by keyboard: refused with the Arabic reason, the draft kept.
    await input.focus();
    await page.keyboard.type("نور");
    assert.equal(await follow(page, () => page.keyboard.press("Enter")), 400, "a one-word name is refused");
    // The summary takes focus through `autofocus`, which Chromium applies at its next rendering update: that can come
    // after the load event the navigation waited for, so wait (up to 5 s) for focus to arrive, then check where it is.
    await page.waitForFunction(() => document.activeElement?.id === "profile-error-summary", null, { timeout: 5_000 }).catch(() => undefined);
    assert.equal(await page.evaluate(() => document.activeElement?.id), "profile-error-summary", "focus is on the error summary");
    assert.equal(await page.locator("#profile-error-heading").innerText(), "صحّح هذا الحقل", "the Arabic summary heading");
    assert.equal(await page.locator("#profile-error-summary a").innerText(), "استخدم جزأين على الأقل من الاسم مكوّنين من أحرف، مع مسافة واحدة بينهما، وتحقق من علامات الترقيم.", "the Arabic reason");
    assert.equal(await page.getByLabel("الاسم المعروض", { exact: true }).inputValue(), "نور", "the draft is kept");
    assert.equal(await page.getByLabel("الاسم المعروض", { exact: true }).getAttribute("aria-invalid"), "true", "the field is marked invalid");
    const refused = await layoutRtl(page, "تعديل الاسم المعروض", "edit-name-refused-390");
    assert.deepEqual(await stored(lina), { language: "ar", name: null, audits: 1 }, "the refusal writes nothing");
    // A two-part Arabic name saves, with the Arabic confirmation.
    await page.getByLabel("الاسم المعروض", { exact: true }).fill("نور الهدى");
    assert.equal(await follow(page, () => page.getByRole("button", { name: "حفظ", exact: true }).click()), 200, "the name saves");
    assert.equal(new URL(page.url()).pathname + new URL(page.url()).hash, "/profile#field-displayName", "back on the profile, at the name");
    assert.equal(await page.locator("#profile-notice-heading").innerText(), "تم تأكيد الحفظ", "the Arabic confirmation");
    assert.equal(await page.locator("#field-displayName .p-value").innerText(), "نور الهدى", "the profile shows the name");
    assert.deepEqual(await stored(lina), { language: "ar", name: "نور الهدى", audits: 2 }, "the language and the name, two audit rows");
    return { screenshot: `${form.screenshot}, ${refused.screenshot}` };
  });

  await run("back-to-english-1280", async () => {
    const context = await open(dana, 1280);
    const { page } = await visit(context, "/profile");
    await toArabic(page);
    // The review page for going back is itself Arabic.
    const review = await switchTo(page, "en", "مراجعة التغيير", "تأكيد التغيير");
    assert.ok(review.includes("مراجعة تغيير اللغة") && review.includes("العربية") && review.includes("الإنجليزية"), "the Arabic review page names both languages");
    assert.deepEqual(await direction(page), LTR, "the profile is English again, left to right");
    assert.deepEqual(await bell(page), { text: "Notifications", label: "Notifications" }, "the English bell");
    const saved = await layout(page, "My profile", "back-to-english-1280");
    assert.deepEqual(await stored(dana), { language: "en", name: null, audits: 2 }, "the last language is English, two audit rows");
    return saved;
  });

  await run("arabic-feed-390", async () => {
    await feedFor(rana);
    const context = await open(rana, 390);
    await toArabic((await visit(context, "/profile")).page);
    const { page, status } = await visit(context, "/notifications");
    assert.equal(status, 200, "the feed opens");
    const saved = await layoutRtl(page, "الإشعارات.", "arabic-feed-390");
    assert.equal(await page.title(), "الإشعارات · StudentHub", "the Arabic title");
    assert.deepEqual(await page.locator("main ol li a").allInnerTexts(), FEED_AR, "each line in Arabic, newest first");
    assert.deepEqual(await bell(page), { text: "الإشعارات 2", label: "الإشعارات (2 غير مقروءة)" }, "the Arabic bell with the unread count");
    assert.equal(await page.getByRole("button", { name: "تحديد كمقروء", exact: true }).count(), 2, "an Arabic mark read button per unread line");
    assert.equal(await page.locator("main").getByText(/Mark read|Mark all read|Notifications/).count(), 0, "no English chrome is left");
    // Marking one read, by keyboard: the page comes back in Arabic with one unread left.
    await page.getByRole("button", { name: "تحديد كمقروء", exact: true }).first().focus();
    assert.equal(await follow(page, () => page.keyboard.press("Enter")), 200, "the line is marked read");
    assert.equal(new URL(page.url()).pathname, "/notifications", "back on the feed");
    assert.deepEqual(await direction(page), RTL, "still Arabic");
    assert.equal(await page.getByRole("button", { name: "تحديد كمقروء", exact: true }).count(), 1, "one unread line is left");
    assert.equal(await unread(rana), 1, "one row is stored read");
    return saved;
  });

  await run("arabic-feed-1280", async () => {
    await feedFor(huda);
    const context = await open(huda, 1280);
    await toArabic((await visit(context, "/profile")).page);
    const { page } = await visit(context, "/notifications");
    const saved = await layoutRtl(page, "الإشعارات.", "arabic-feed-1280");
    assert.deepEqual(await page.locator("main ol li a").allInnerTexts(), FEED_AR, "each line in Arabic");
    assert.deepEqual(await page.locator("main ol li a").evaluateAll((links) => links.map((a) => a.getAttribute("href"))), ["/work/history/2026-11-11", "/work/history/2026-11-10"], "the same links as in English");
    assert.equal(await follow(page, () => page.getByRole("button", { name: "تحديد الكل كمقروء", exact: true }).click()), 200, "mark all read");
    assert.deepEqual(await direction(page), RTL, "still Arabic");
    assert.equal(await page.getByRole("button", { name: "تحديد كمقروء", exact: true }).count(), 0, "nothing unread is left");
    assert.equal(await unread(huda), 0, "every row is stored read");
    assert.deepEqual(await bell(page), { text: "الإشعارات", label: "الإشعارات" }, "the bell has no count");
    // The JSON feed follows the same language, with the same shape.
    // (Read with the context's own cookies: the page's CSP rightly allows no fetch.)
    const reply = await context.request.get(baseURL + "/notifications", { headers: { accept: "application/json" } });
    const api = { status: reply.status(), body: await reply.json() };
    assert.equal(api.status, 200);
    assert.deepEqual(api.body.items.map((i) => i.text), FEED_AR, "the API's text is Arabic too");
    assert.deepEqual(Object.keys(api.body).sort(), ["items", "page", "unreadCount"], "the API's shape is unchanged");
    return saved;
  });
  await run("arabic-area-390", async () => {
    const context = await open(maha, 390);
    await toArabic((await visit(context, "/profile")).page);
    const { page, status } = await visit(context, "/profile/area");
    assert.equal(status, 200, "the area page opens");
    const saved = await layoutRtl(page, "تغيير المنطقة", "arabic-area-390");
    assert.equal(await page.title(), "تغيير المنطقة", "the Arabic title");
    assert.deepEqual(await page.locator("select[name=area_id] optgroup").evaluateAll((groups) => groups.map((g) => [g.label, [...g.querySelectorAll("option")].map((o) => o.textContent)])), [["حولي", ["بيان"]], ["مناطق أخرى", [`Plain ${WORD}`]]], "Arabic governorate and area names, and an Arabic heading for areas without details");
    assert.equal(await page.locator("select[name=area_id] option[value='']").textContent(), "غير مسجّلة", "the empty choice in Arabic");
    assert.equal(await page.locator("main").getByText(/Change area|Not recorded|Use my location|Save/).count(), 0, "no English chrome is left");
    // Choosing Bayan by keyboard and saving returns to the profile, still in Arabic, with the area stored.
    await page.getByLabel("المنطقة").selectOption(BAYAN);
    await page.getByRole("button", { name: "حفظ", exact: true }).focus();
    assert.equal(await follow(page, () => page.keyboard.press("Enter")), 200, "the area is saved");
    assert.equal(new URL(page.url()).pathname, "/profile", "back on the profile");
    assert.deepEqual(await direction(page), RTL, "the profile is still Arabic");
    assert.deepEqual(await savedArea(maha), { area: BAYAN, lat: null, lon: null }, "the area is stored, with no coordinates");
    // The location page is Arabic too, and asks for nothing until its button is pressed.
    const location = await visit(context, "/profile/area/location");
    assert.equal(location.status, 200, "the location page opens");
    await layoutRtl(location.page, "استخدام موقعي", "arabic-area-location-390");
    assert.equal(await location.page.locator("main p").first().textContent(), "لن يطلب المتصفح الإذن إلا بعد أن تضغط على الزر.", "the Arabic note");
    return saved;
  });

  await run("arabic-area-1280", async () => {
    const context = await open(reem, 1280);
    await context.grantPermissions(["geolocation"], { origin: baseURL });
    await context.setGeolocation({ latitude: 29.3031, longitude: 48.0479 });
    await toArabic((await visit(context, "/profile")).page);
    const { page } = await visit(context, "/profile/area/location");
    await layoutRtl(page, "استخدام موقعي", "arabic-area-location-1280");
    // Pressing the button shares the location; the confirm page suggests Bayan, in Arabic.
    assert.equal(await follow(page, () => page.getByRole("button", { name: "استخدام موقعي", exact: true }).click()), 200, "the location is sent");
    const saved = await layoutRtl(page, "تأكيد المنطقة", "arabic-area-confirm-1280");
    assert.equal(await page.locator("main p").first().textContent(), "وجدنا منطقة قريبة. يُرجى تأكيدها.", "the Arabic suggestion");
    assert.equal(await page.locator("select[name=area_id] option:checked").textContent(), "بيان", "Bayan is chosen, by its Arabic name");
    assert.equal(await follow(page, () => page.getByRole("button", { name: "حفظ", exact: true }).click()), 200, "the area is saved");
    assert.deepEqual(await savedArea(reem), { area: BAYAN, lat: "29.303100", lon: "48.047900" }, "the area and coordinates are stored together");
    // Back on the area page, the saved coordinates read left to right inside the Arabic sentence.
    const again = await visit(context, "/profile/area");
    await layoutRtl(again.page, "تغيير المنطقة", "arabic-area-saved-1280");
    assert.equal(await again.page.locator("main form p").textContent(), "إحداثياتك المحفوظة: 29.303100, 48.047900", "the saved coordinates sentence");
    assert.equal(await again.page.locator("main form p bdi").evaluate((b) => getComputedStyle(b).direction), "ltr", "the coordinates read left to right");
    // A stale form is refused in Arabic, with a way back.
    await pool.query("UPDATE person_locations SET revision = revision + 1 WHERE principal_id = $1", [reem.id]);
    assert.equal(await follow(again.page, () => again.page.getByRole("button", { name: "حفظ", exact: true }).click()), 409, "the stale save is refused");
    await layoutRtl(again.page, "تغيّرت المنطقة", "arabic-area-stale-1280");
    assert.equal(await again.page.getByRole("link", { name: "العودة إلى المنطقة", exact: true }).count(), 1, "the Arabic way back");
    return saved;
  });
  /** A person's stored background records: kind, fields and whether removed, oldest first. */
  const storedRecords = async (who) => (await pool.query("SELECT kind, fields, deleted_at IS NOT NULL AS removed FROM candidate_profile_records WHERE owner_principal_id = $1 ORDER BY created_at, id", [who.id])).rows;
  /** Opens a section's add form, fills its fields by label and saves by keyboard. Returns the response status. */
  const addRecord = async (page, summary, fields) => {
    await page.getByText(summary, { exact: true }).click();
    for (const [label, value] of fields) await page.getByLabel(label, { exact: true }).fill(value);
    await page.getByLabel(fields[fields.length - 1][0], { exact: true }).press("Enter");
    await page.waitForLoadState("load");
    return page;
  };

  await run("arabic-background-390", async () => {
    const context = await open(aya, 390);
    await toArabic((await visit(context, "/profile")).page);
    const { page, status } = await visit(context, "/profile/background");
    assert.equal(status, 200, "the page opens");
    await layoutRtl(page, "التعليم والخبرة.", "arabic-background-390");
    assert.equal(await page.title(), "التعليم والخبرة · StudentHub", "the Arabic title");
    assert.deepEqual(await page.locator("main section h2").allInnerTexts(), ["التعليم", "الخبرة", "المهارات", "الروابط"], "the Arabic sections");
    assert.equal(await page.locator("main").getByText(/Education|Experience|Skills|Links|Save|Add /).count(), 0, "no English chrome is left");
    // Adding experience by keyboard: the line reads in Arabic, with the names and years isolated.
    await addRecord(page, "إضافة خبرة", [["المسمى الوظيفي", "Cashier"], ["جهة العمل", `Shop ${WORD}`], ["سنة البدء", "2020"]]);
    assert.equal(new URL(page.url()).pathname, "/profile/background", "back on the page");
    const saved = await layoutRtl(page, "التعليم والخبرة.", "arabic-background-saved-390");
    assert.equal(await page.locator("#experience [role=status]").textContent(), "تم الحفظ.", "the Arabic saved message");
    assert.deepEqual(await page.locator("#experience .record-list li div").allInnerTexts(), [`\u2068Cashier\u2069 لدى \u2068Shop ${WORD}\u2069\n\u20662020\u2069 – حتى الآن`], "the Arabic line");
    assert.deepEqual((await storedRecords(aya)).map((row) => [row.kind, row.fields.title, row.fields.startYear, row.removed]), [["experience", "Cashier", 2020, false]], "one experience is stored");
    // A refused save keeps the draft and explains in Arabic.
    await addRecord(page, "إضافة خبرة", [["المسمى الوظيفي", "Lead"], ["جهة العمل", "Store"], ["سنة البدء", "2025"], ["سنة الانتهاء (اتركها فارغة إن كنت لا تزال تعمل هناك)", "2024"]]);
    await layoutRtl(page, "التعليم والخبرة.", "arabic-background-refused-390");
    assert.equal(await page.locator("#experience [role=alert]").textContent(), "لا يمكن أن تكون سنة الانتهاء قبل سنة البدء.", "the Arabic refusal");
    assert.equal(await page.getByLabel("المسمى الوظيفي", { exact: true }).inputValue(), "Lead", "the draft is kept");
    assert.equal((await storedRecords(aya)).length, 1, "nothing more is stored");
    return saved;
  });

  await run("arabic-background-1280", async () => {
    const context = await open(jana, 1280);
    await toArabic((await visit(context, "/profile")).page);
    const { page } = await visit(context, "/profile/background");
    await addRecord(page, "إضافة مهارة", [["المهارة", `Excel ${WORD}`]]);
    assert.equal(await page.locator("#skill [role=status]").textContent(), "تم الحفظ.", "saved");
    // Remove, then restore, in Arabic.
    assert.equal(await follow(page, () => page.locator("#skill").getByRole("button", { name: "إزالة", exact: true }).click()), 200, "removed");
    const saved = await layoutRtl(page, "التعليم والخبرة.", "arabic-background-removed-1280");
    assert.equal(await page.locator("#skill [role=status]").textContent(), "أُزيل. يمكنك استعادته أدناه.", "the Arabic removed message");
    assert.equal(await page.locator("#removed h2").textContent(), "أُزيلت مؤخرًا", "the Arabic removed section");
    assert.deepEqual((await storedRecords(jana)).map((row) => row.removed), [true], "the skill is stored removed");
    assert.equal(await follow(page, () => page.locator("#removed").getByRole("button", { name: "استعادة", exact: true }).click()), 200, "restored");
    assert.equal(await page.locator("#skill [role=status]").textContent(), "تمت الاستعادة.", "the Arabic restored message");
    assert.deepEqual((await storedRecords(jana)).map((row) => row.removed), [false], "the skill is stored again");
    // The record's own page, and an unknown record, are Arabic too.
    const id = (await pool.query("SELECT id::text FROM candidate_profile_records WHERE owner_principal_id = $1", [jana.id])).rows[0].id;
    const detail = await visit(context, `/profile/background/skill/${id}`);
    assert.equal(detail.status, 200, "the record page opens");
    await layoutRtl(detail.page, "سجل المهارات.", "arabic-background-record-1280");
    assert.equal(await detail.page.getByRole("link", { name: "العودة إلى المهارات", exact: true }).count(), 1, "the Arabic way back");
    const missing = await visit(context, "/profile/background/skill/44444444-4444-4444-8444-444444444444");
    assert.equal(missing.status, 404, "an unknown record is refused");
    await layoutRtl(missing.page, "تعذّر إكمال هذا الطلب.", "arabic-background-denied-1280");
    return saved;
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
  process.stdout.write(`Arabic profile browser acceptance: ${failed.length} of ${evidence.cases.length} not passed${evidence.blocker ? `; blocker: ${evidence.blocker}` : ""}${evidence.cleanupFailure ? `; cleanup: ${evidence.cleanupFailure}` : ""}\n`);
  process.exit(1);
}
process.stdout.write(`Arabic profile browser acceptance: ${evidence.cases.length}/${evidence.cases.length} passed\n`);
