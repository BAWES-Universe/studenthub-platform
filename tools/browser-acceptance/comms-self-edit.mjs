/**
 * A person's own profile edits in a real browser: C-02 /profile, its Edit links, the field forms at /profile/edit/<field>
 * and their Save buttons (POST /profile/edit/<field>/save, carrying the form's own signed token), and the confirmation
 * back on /profile. Every save is checked against the person's person_profiles row and profile.safe_write audit rows;
 * every refusal, a cancel and a stale second tab are checked to write nothing.
 *
 * Real Chromium (the Playwright pin) drives the real gateway (createRuntimeLoginFromEnv -> createGatewayServer) over
 * HTTPS with a disposable CA (prepare-tls.mjs), backed by a database of its own on a loopback PostgreSQL server
 * (helpers/isolated-import-database: created fresh, migrated, dropped afterwards; assertLoopbackDatabase before the
 * first connection). The signing key is random for each run. Screenshots and evidence.json are written; no cookies, session values, HTML, traces or HAR are recorded.
 * TLS verification stays on. This is synthetic evidence for the pages in a browser, not release verification.
 *
 * Env: COMMS_BROWSER_DATABASE_URL (or DATABASE_URL), BROWSER_ACCEPTANCE_TLS_CERT and _KEY (and HOME with the CA trusted,
 * as prepare-tls.mjs sets), COMMS_SELF_EDIT_BROWSER_ARTIFACTS (default artifacts/comms-self-edit-browser-acceptance).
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
const output = path.resolve(process.env.COMMS_SELF_EDIT_BROWSER_ARTIFACTS || "artifacts/comms-self-edit-browser-acceptance");
const TAG = `se${randomUUID().slice(0, 8)}`;
// Names take letters only, so the run's word is the tag spelled in letters.
const WORD = `W${TAG.slice(2).replace(/[0-9]/g, (d) => "ghijklmnop"[Number(d)])}`;
const names = [
  "save-name-390", "refused-name-keeps-draft-1280", "choice-and-date-keyboard-1280", "second-tab-stale-390", "cancel-writes-nothing-1280", "phone-save-and-taken-390",
  "nationality-and-mother-1280", "university-choose-clear-390", "retired-choice-1280", "signed-out-401",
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
  await writeFile(path.join(output, "evidence.md"), `# Profile self edits browser acceptance\n\n${verdict}Candidate ${evidence.candidateSha}, Chromium ${evidence.chromiumVersion} (pinned: ${evidence.pinnedChromium}).\n\n${lines.join("\n")}\n`);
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
  if (!record.given) { const honoured = await honourHandedOverDatabases(output, base, "comms_selfedit_browser_"); if (honoured.length) evidence.honouredHandoffs = honoured; }
  settleRunDatabase = () => record.settle(DROP_SETTLE_MS, (name, server) => databaseAbsent(base, name, server));
  cleanups.push(() => record.finish());
  try { db = await isolatedImportDatabase(base, "run", (drop) => cleanups.push(record.dropStep(drop, (name, server) => databaseAbsent(base, name, server))), "comms_selfedit_browser_", record.given, record.onCreated, undefined, record.hooks); } finally { console.log = log; }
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
    DATABASE_URL: db.own(db.url), OIDC_ISSUER: "https://synthetic-provider.invalid", OIDC_CLIENT_ID: "synthetic-self-edit-browser",
    OIDC_CLIENT_SECRET: "synthetic-unused-not-a-provider-credential", OIDC_CALLBACK_URL: `${baseURL}/login/callback`,
    OIDC_AUTHORIZATION_URL: "https://synthetic-provider.invalid/authorize", OIDC_TOKEN_URL: "https://synthetic-provider.invalid/token",
    OIDC_JWKS_URL: "https://synthetic-provider.invalid/jwks", LOGIN_ALLOWED_RETURN_URLS: `${baseURL}/profile`, SAFE_WRITE_SIGNING_KEY: randomBytes(32).toString("base64"),
  });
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
  // People: one per journey, so each journey starts from its own fresh person whether it runs alone or after the others.
  // None has a profile row yet.
  const persona = async (prefix) => {
    const id = `${TAG}-${prefix}-${randomUUID()}`;
    await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid` }));
    const session = (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
    await logins.sessions.put({ id: session, personId: id });
    return { id, cookie: { name: "__Host-studenthub_session", value: session, domain: "localhost", path: "/", secure: true, httpOnly: true, sameSite: "Lax" } };
  };
  const noor = await persona("noor"), sara = await persona("sara"), lina = await persona("lina"), dana = await persona("dana"), maha = await persona("maha");
  // Every column of person_profiles, read from the database, so a column added later is compared too.
  const COLUMNS = (await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'person_profiles' AND column_name <> 'principal_id' ORDER BY ordinal_position")).rows.map((r) => r.column_name);
  assert.ok(COLUMNS.includes("display_name_written_at") && COLUMNS.includes("birth_date"), "the profile columns are read");
  /** A person's whole profile row, every column as stored (dates as text), or null when there is none. */
  const wholeRow = async (who) => (await pool.query("SELECT to_jsonb(p) - 'principal_id' AS row FROM person_profiles p WHERE principal_id = $1", [who.id])).rows[0]?.row ?? null;
  /**
   * What a person's profile and safe-write audit hold now: every column's value, with each `*_written_at` column as
   * whether it is set (its time is the server's), and the audit count.
   */
  const stored = async (who) => {
    const raw = await wholeRow(who);
    const row = raw && Object.fromEntries(COLUMNS.map((c) => [c, c.endsWith("_written_at") ? raw[c] !== null : raw[c]]));
    const audits = (await pool.query("SELECT count(*)::int AS n FROM authorization_mutation_audit WHERE target_principal_ref = $1 AND operation = 'profile.safe_write'", [safeWritePrincipalRef(who.id)])).rows[0].n;
    return { row, audits };
  };
  /** The whole row expected after saving exactly `values`: those columns and their write times set, everything else empty. */
  const only = (values) => Object.fromEntries(COLUMNS.map((c) => c.endsWith("_written_at") ? [c, Object.hasOwn(values, c.slice(0, -"_written_at".length))] : [c, values[c] ?? null]));
  const NOTICE = "A profile change was saved. Your current profile is shown below.";
  /** The value shown in a field's row on /profile. */
  const shown = (page, field) => page.locator(`#field-${field} .p-value`).innerText();
  /** Opens a field's form from the Edit link on /profile, as a person would. */
  const editFrom = async (page, label, field) => {
    assert.equal(await follow(page, () => page.getByRole("link", { name: `Edit ${label}`, exact: true }).click()), 200, `the ${field} form opens`);
    assert.equal(where(page), `/profile/edit/${field}`, "on the field's form");
    await page.getByRole("heading", { level: 1, name: `Edit ${label}`, exact: true }).waitFor();
  };

  await run("save-name-390", async () => {
    const name = `Noor ${WORD}`;
    const { page, status } = await visit(await open(noor, 390), "/profile");
    assert.equal(status, 200, "the profile loads");
    await editFrom(page, "Display name", "displayName");
    const form = await layout(page, "Edit Display name", "save-name-form-390");
    // The browser fills the real input and presses the real Save button; it sends the form's own token, Origin and
    // Sec-Fetch-Site, and follows the 303 to the field on the profile.
    await page.getByLabel("Display name", { exact: true }).fill(name);
    assert.equal(await follow(page, () => page.getByRole("button", { name: "Save", exact: true }).click()), 200, "the save lands on the profile");
    assert.equal(new URL(page.url()).pathname + new URL(page.url()).hash, "/profile#field-displayName", "back on the profile, at the saved field");
    assert.equal(await page.evaluate(() => document.querySelector(":target")?.id), "field-displayName", "the saved field is the page's target");
    assert.equal(await page.locator("#profile-notice-heading").innerText(), "Save confirmed", "the confirmation");
    assert.equal(await page.locator("#profile-notice .p-value").innerText(), NOTICE, "the confirmation's words");
    assert.equal(await shown(page, "displayName"), name, "the profile shows the new name");
    // The field is in view, at either width, where the browser put it.
    assert.ok(await page.locator("#field-displayName").evaluate((el) => { const r = el.getBoundingClientRect(); return r.top >= 0 && r.top < innerHeight; }), "the saved field is in view");
    await noOverflow(page);
    const profile = { screenshot: await shot(page, "save-name-profile-390") };
    // The confirmation is shown once: the cookie was cleared, so a reload shows the profile without it.
    await page.reload();
    assert.equal(await page.locator("#profile-notice").count(), 0, "a reload shows no confirmation");
    assert.equal(await shown(page, "displayName"), name, "the name stays");
    assert.deepEqual(await page.context().cookies(), [noor.cookie].map((c) => ({ ...c, expires: -1 })), "only the session cookie is left");
    assert.deepEqual(await stored(noor), { row: only({ display_name: name }), audits: 1 }, "one saved name, one audit row");
    return { screenshot: `${form.screenshot}, ${profile.screenshot}` };
  });

  await run("refused-name-keeps-draft-1280", async () => {
    const { page } = await visit(await open(sara, 1280), "/profile/edit/displayName");
    // Submitted by keyboard: type a one-word name and press Enter in the field.
    await page.getByLabel("Display name", { exact: true }).focus();
    await page.keyboard.type("Sara");
    assert.equal(await follow(page, () => page.keyboard.press("Enter")), 400, "a one-word name is refused");
    assert.equal(where(page), "/profile/edit/displayName/save", "the refusal is the form, offered again");
    // The browser moves focus to the error summary (autofocus), which links to the field; the field keeps the draft and
    // is marked invalid.
    // The summary takes focus through `autofocus`, which Chromium applies at its next rendering update: that can come
    // after the load event the navigation waited for, so wait (up to 5 s) for focus to arrive, then check where it is.
    await page.waitForFunction(() => document.activeElement?.id === "profile-error-summary", null, { timeout: 5_000 }).catch(() => undefined);
    assert.equal(await page.evaluate(() => document.activeElement?.id), "profile-error-summary", "focus is on the error summary");
    const link = page.locator("#profile-error-summary a");
    assert.equal(await link.getAttribute("href"), "#field-displayName", "the summary links to the field");
    const reason = await link.innerText();
    assert.match(reason, /\S/, "the summary gives the reason");
    const input = page.getByLabel("Display name", { exact: true });
    assert.equal(await input.inputValue(), "Sara", "the draft is kept");
    assert.equal(await input.getAttribute("aria-invalid"), "true", "the field is marked invalid");
    const saved = await layout(page, "Edit Display name", "refused-name-1280");
    // Following the summary's link puts focus in the field, to fix the draft.
    await link.click();
    assert.equal(await page.evaluate(() => document.activeElement?.id), "field-displayName", "the summary's link reaches the field");
    assert.deepEqual(await stored(sara), { row: null, audits: 0 }, "nothing is written");
    return { ...saved, reason };
  });

  await run("choice-and-date-keyboard-1280", async () => {
    const context = await open(lina, 1280);
    // Gender, by keyboard: Tab to the first choice, arrow to Female, Enter saves.
    const { page } = await visit(context, "/profile/edit/gender");
    const genderForm = await layout(page, "Edit Gender", "gender-form-1280");
    for (let i = 0; i < 30 && !(await page.evaluate(() => document.activeElement?.getAttribute("name") === "value")); i += 1) await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "field-gender", "Tab reaches the first choice");
    await page.keyboard.press("ArrowDown");
    assert.equal(await page.getByRole("radio", { name: "Female", exact: true }).isChecked(), true, "the arrow chooses Female");
    assert.equal(await follow(page, () => page.keyboard.press("Enter")), 200, "Enter saves the choice");
    assert.equal(where(page), "/profile", "back on the profile");
    assert.equal(await shown(page, "gender"), "Female", "the profile shows the choice");
    assert.deepEqual(await stored(lina), { row: only({ gender: "female" }), audits: 1 }, "the choice alone is saved, with one audit row");
    // Birth date, through the browser's own date control.
    await editFrom(page, "Birth date", "birthDate");
    const dateForm = await layout(page, "Edit Birth date", "birth-date-form-1280");
    await page.getByLabel("Birth date", { exact: true }).fill("1999-04-30");
    assert.equal(await follow(page, () => page.getByRole("button", { name: "Save", exact: true }).click()), 200, "the date saves");
    assert.equal(await page.locator("#profile-notice-heading").innerText(), "Save confirmed", "the confirmation");
    const saved = { screenshot: `${genderForm.screenshot}, ${dateForm.screenshot}, ${await shot(page, "choice-and-date-profile-1280")}` };
    assert.deepEqual(await stored(lina), { row: only({ gender: "female", birth_date: "1999-04-30" }), audits: 2 }, "both saved, two audit rows");
    return saved;
  });

  await run("second-tab-stale-390", async () => {
    // Two tabs open the same form; the first saves, then the second's save meets the changed value.
    const context = await open(dana, 390);
    const first = (await visit(context, "/profile/edit/displayName")).page, second = (await visit(context, "/profile/edit/displayName")).page;
    const name = `Dana ${WORD}`, draft = `Dana Other${WORD.toLowerCase()}`;
    await first.getByLabel("Display name", { exact: true }).fill(name);
    assert.equal(await follow(first, () => first.getByRole("button", { name: "Save", exact: true }).click()), 200, "the first tab saves");
    const afterFirst = await wholeRow(dana);
    await second.getByLabel("Display name", { exact: true }).fill(draft);
    assert.equal(await follow(second, () => second.getByRole("button", { name: "Save", exact: true }).click()), 409, "the second tab's save is stopped");
    assert.equal(await second.locator("main p").filter({ hasText: "changed since you opened the form" }).innerText(), "This value changed since you opened the form. Review the current value and your draft before saving.", "the reason");
    assert.ok((await second.locator("main p").allInnerTexts()).some((t) => t.includes(name)), "the current value is shown");
    assert.equal(await second.getByLabel("Display name", { exact: true }).inputValue(), draft, "the draft is kept on a new form");
    const saved = await layout(second, "Edit Display name", "second-tab-stale-390");
    assert.deepEqual(await wholeRow(dana), afterFirst, "the stopped save leaves the whole row as the first save left it, write times included");
    assert.deepEqual(await stored(dana), { row: only({ display_name: name }), audits: 1 }, "only the first save is written");
    return saved;
  });

  await run("cancel-writes-nothing-1280", async () => {
    const { page } = await visit(await open(maha, 1280), "/profile");
    await editFrom(page, "Display name", "displayName");
    const form = await layout(page, "Edit Display name", "cancel-form-1280");
    await page.getByLabel("Display name", { exact: true }).fill(`Maha ${WORD}`);
    assert.equal(await follow(page, () => page.getByRole("link", { name: "Cancel", exact: true }).click()), 200, "Cancel goes back");
    assert.equal(where(page), "/profile", "back on the profile");
    assert.equal(await page.locator("#profile-notice").count(), 0, "no confirmation");
    assert.notEqual(await shown(page, "displayName"), `Maha ${WORD}`, "the draft is not shown");
    assert.deepEqual(await stored(maha), { row: null, audits: 0 }, "nothing is written");
    return { screenshot: `${form.screenshot}, ${await shot(page, "cancel-writes-nothing-1280")}` };
  });

  // The phone and the catalogue choices. The run's database starts with no catalogue, so the run adds its own active
  // countries and universities, plus one university that is already deleted and must never be offered.
  const CATALOGUE_REF = "c".repeat(64);
  const catalogue = async (type, name, code = null, status = "active") => (await pool.query(
    "INSERT INTO catalogue_items (id, catalogue_type, name, normalized_name, code, status, created_by_ref, updated_by_ref, created_at, updated_at, deleted_at) VALUES ($1, $2, $3, lower($3), $4, $5, $6, $6, now(), now(), CASE WHEN $5 = 'deleted' THEN now() END) RETURNING id::text",
    [randomUUID(), type, name, code, status, CATALOGUE_REF])).rows[0].id;
  const BH = await catalogue("country", "Bahrain", "BH"), EG = await catalogue("country", "Egypt", "EG"), KW = await catalogue("country", "Kuwait", "KW");
  const GULF = await catalogue("university", "Gulf University"), KU = await catalogue("university", "Kuwait University");
  const RETIRING = await catalogue("university", "Retiring College");
  await catalogue("university", "Closed Institute", null, "deleted");
  const [rana, huda, amal, reem, noura] = [await persona("rana"), await persona("huda"), await persona("amal"), await persona("reem"), await persona("noura")];
  /** The text of a select's options, in order. */
  const optionTexts = (page, field) => page.locator(`#field-${field} option`).allInnerTexts();
  const saveButton = (page) => follow(page, () => page.getByRole("button", { name: "Save", exact: true }).click());
  /**
   * The error summary is the shared one for every field: a styled notice with its heading and the reason as a list
   * item, whose bullet sits on the reason's first line (the link is top-aligned).
   */
  const sharedSummary = async (page) => assert.deepEqual(await page.locator("#profile-error-summary").evaluate((el) => ({
    notice: el.classList.contains("p-notice-error"), labelledBy: el.getAttribute("aria-labelledby"), heading: el.querySelector("h2")?.id,
    item: el.querySelector("li > a") !== null, align: getComputedStyle(el.querySelector("a")).verticalAlign,
  })), { notice: true, labelledBy: "profile-error-heading", heading: "profile-error-heading", item: true, align: "top" }, "the shared error summary");

  await run("phone-save-and-taken-390", async () => {
    const phone = `+9655${String(Math.floor(Math.random() * 1e7)).padStart(7, "0")}`;
    const { page } = await visit(await open(rana, 390), "/profile");
    await editFrom(page, "Phone number", "phone");
    const form = await layout(page, "Edit Phone number", "phone-form-390");
    const input = page.getByLabel("Phone number", { exact: true });
    assert.equal(await input.getAttribute("type"), "tel", "the phone keyboard is offered");
    await input.fill(phone);
    assert.equal(await saveButton(page), 200, "the phone saves");
    assert.equal(await shown(page, "phone"), `${phone.slice(0, 4)} ${phone.slice(4, 8)} ${phone.slice(8)}`, "the profile shows the number, grouped as a Kuwaiti number");
    assert.equal(await page.locator("#field-phone .p-value").getAttribute("dir"), "ltr", "the number reads left to right");
    assert.deepEqual(await stored(rana), { row: only({ phone }), audits: 1 }, "the number alone is saved, with one audit row");
    // A second person typing the same number is told only that it is not available, and the number is not echoed back.
    const other = (await visit(await open(huda, 390), "/profile/edit/phone")).page;
    await other.getByLabel("Phone number", { exact: true }).fill(phone);
    assert.equal(await saveButton(other), 400, "the taken number is refused");
    assert.ok((await other.locator("main").innerText()).includes("This contact value is not available."), "the reason");
    assert.equal(await other.getByLabel("Phone number", { exact: true }).inputValue(), "", "the refused number is not shown again");
    assert.equal(await other.getByLabel("Phone number", { exact: true }).getAttribute("aria-invalid"), "true", "the field is marked invalid");
    await sharedSummary(other);
    const refused = await layout(other, "Edit Phone number", "phone-taken-390");
    assert.deepEqual(await stored(huda), { row: null, audits: 0 }, "nothing is written for the second person");
    return { screenshot: `${form.screenshot}, ${refused.screenshot}` };
  });

  await run("nationality-and-mother-1280", async () => {
    const context = await open(amal, 1280);
    // With no nationality, the Kuwaiti-mother question is not offered.
    let visited = await visit(context, "/profile/edit/kuwaitiMother");
    assert.equal(visited.status, 403, "the question needs a nationality first");
    assert.ok((await visited.page.locator("main").innerText()).includes("This question applies only when your nationality is not Kuwaiti."), "the reason");
    // Nationality, picked in the browser's own select: the run's active countries, by name.
    const { page } = await visit(context, "/profile/edit/nationality");
    assert.deepEqual(await optionTexts(page, "nationality"), ["Choose nationality", "Bahrain", "Egypt", "Kuwait"], "the active countries, in order");
    const form = await layout(page, "Edit Nationality", "nationality-form-1280");
    await page.getByLabel("Nationality", { exact: true }).selectOption({ label: "Bahrain" });
    assert.equal(await saveButton(page), 200, "the nationality saves");
    assert.equal(await shown(page, "nationality"), "Bahrain", "the profile shows the country's name");
    // Kuwaiti mother, by keyboard: Tab to the choices, arrow to Yes, Enter saves.
    visited = await visit(context, "/profile/edit/kuwaitiMother");
    assert.equal(visited.status, 200, "now the question is offered");
    const mother = visited.page;
    assert.deepEqual(await mother.locator("#field-kuwaitiMother label.p-choice").allInnerTexts(), ["Not recorded", "Yes", "No"], "the three answers");
    const motherForm = await layout(mother, "Edit Kuwaiti mother", "kuwaiti-mother-form-1280");
    for (let i = 0; i < 30 && !(await mother.evaluate(() => document.activeElement?.getAttribute("name") === "value")); i += 1) await mother.keyboard.press("Tab");
    await mother.keyboard.press("ArrowDown");
    assert.equal(await mother.getByRole("radio", { name: "Yes", exact: true }).isChecked(), true, "the arrow chooses Yes");
    assert.equal(await follow(mother, () => mother.keyboard.press("Enter")), 200, "Enter saves the answer");
    assert.equal(await shown(mother, "kuwaitiMother"), "Yes", "the profile shows the answer");
    assert.deepEqual(await stored(amal), { row: only({ nationality_id: BH, kuwaiti_mother: true }), audits: 2 }, "the country's id and the answer, two audit rows");
    // Kuwaiti nationality: the question is no longer offered.
    const again = (await visit(context, "/profile/edit/nationality")).page;
    await again.getByLabel("Nationality", { exact: true }).selectOption({ label: "Kuwait" });
    assert.equal(await saveButton(again), 200, "the nationality changes");
    assert.equal((await visit(context, "/profile/edit/kuwaitiMother")).status, 403, "a Kuwaiti national is not asked");
    const after = await stored(amal);
    assert.equal(after.row.nationality_id, KW, "the new country's id");
    assert.equal(after.audits, 3, "three audit rows");
    return { screenshot: `${form.screenshot}, ${motherForm.screenshot}` };
  });

  await run("university-choose-clear-390", async () => {
    const context = await open(reem, 390);
    let page = (await visit(context, "/profile/edit/university")).page;
    assert.deepEqual(await optionTexts(page, "university"), ["Not recorded", "Gulf University", "Kuwait University", "Retiring College"], "active universities only; the deleted one is not offered");
    const form = await layout(page, "Edit University", "university-form-390");
    await page.getByLabel("University", { exact: true }).selectOption({ label: "Kuwait University" });
    assert.equal(await saveButton(page), 200, "the university saves");
    assert.equal(await shown(page, "university"), "Kuwait University", "the profile shows the name");
    assert.deepEqual(await stored(reem), { row: only({ university_id: KU }), audits: 1 }, "the university's id, one audit row");
    // Reopened, the saved university is the selected one; choosing "Not recorded" clears it.
    page = (await visit(context, "/profile/edit/university")).page;
    assert.equal(await page.getByLabel("University", { exact: true }).inputValue(), KU, "the saved choice is selected");
    await page.getByLabel("University", { exact: true }).selectOption({ label: "Not recorded" });
    assert.equal(await saveButton(page), 200, "clearing saves");
    assert.equal(await shown(page, "university"), "Not recorded", "the profile shows no university");
    const cleared = await stored(reem);
    assert.equal(cleared.row.university_id, null, "the university is cleared");
    assert.equal(cleared.audits, 2, "two audit rows");
    return form;
  });

  await run("retired-choice-1280", async () => {
    // The form is opened while a university is listed; it is deleted before the save, so the save is refused.
    const page = (await visit(await open(noura, 1280), "/profile/edit/university")).page;
    await page.getByLabel("University", { exact: true }).selectOption({ label: "Retiring College" });
    await pool.query("UPDATE catalogue_items SET status = 'deleted', deleted_at = now(), updated_at = now() WHERE id = $1", [RETIRING]);
    assert.equal(await saveButton(page), 400, "a choice no longer listed is refused");
    // The summary takes focus through `autofocus`, which Chromium applies at its next rendering update: that can come
    // after the load event the navigation waited for, so wait (up to 5 s) for focus to arrive, then check where it is.
    await page.waitForFunction(() => document.activeElement?.id === "profile-error-summary", null, { timeout: 5_000 }).catch(() => undefined);
    assert.equal(await page.evaluate(() => document.activeElement?.id), "profile-error-summary", "focus is on the error summary");
    assert.equal(await page.locator("#profile-error-summary a").getAttribute("href"), "#field-university", "the summary links to the field");
    assert.ok((await page.locator("main").innerText()).includes("Choose one of the available options."), "the reason");
    assert.ok(!(await optionTexts(page, "university")).includes("Retiring College"), "the deleted university is no longer offered");
    await sharedSummary(page);
    const refused = await layout(page, "Edit University", "retired-choice-1280");
    assert.deepEqual(await stored(noura), { row: null, audits: 0 }, "nothing is written");
    return refused;
  });

  await run("signed-out-401", async () => {
    // Signed out, the form is not offered: the same sign-in page as the gateway's other self pages.
    const { page, status } = await visit(await open(null, 390), "/profile/edit/displayName");
    assert.equal(status, 401, "signed out gets 401");
    assert.ok((await page.locator("body").innerText()).includes("Sign in again to continue safely."), "the sign-in page");
    assert.equal(await page.locator("#profile-edit-form").count(), 0, "no form");
    return { screenshot: await shot(page, "signed-out-401") };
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
  process.stdout.write(`Profile self edits browser acceptance: ${failed.length} of ${evidence.cases.length} not passed${evidence.blocker ? `; blocker: ${evidence.blocker}` : ""}${evidence.cleanupFailure ? `; cleanup: ${evidence.cleanupFailure}` : ""}\n`);
  process.exit(1);
}
process.stdout.write(`Profile self edits browser acceptance: ${evidence.cases.length}/${evidence.cases.length} passed\n`);
