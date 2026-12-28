/**
 * A person's education, experience, skills and links in a real browser: C-03 /profile/background, its four add forms
 * (POST /profile/background/<kind>), a record's own page, and removing and restoring an entry. Every save is checked
 * against the person's candidate_profile_records rows and their profile_record.* audit rows; every refusal is checked to
 * write nothing.
 *
 * Real Chromium (the Playwright pin) drives the real gateway (createRuntimeLoginFromEnv -> createGatewayServer) over
 * HTTPS with a disposable CA (prepare-tls.mjs), backed by a database of its own on a loopback PostgreSQL server
 * (helpers/isolated-import-database: created fresh, migrated, dropped afterwards; assertLoopbackDatabase before the
 * first connection). The production profile records runtime (createRuntimeProfileRecordsFromEnv) is wired as in the gateway. Screenshots and evidence.json are written; no cookies, session values, HTML, traces or HAR are recorded.
 * TLS verification stays on. This is synthetic evidence for the pages in a browser, not release verification.
 *
 * Env: COMMS_BROWSER_DATABASE_URL (or DATABASE_URL), BROWSER_ACCEPTANCE_TLS_CERT and _KEY (and HOME with the CA trusted,
 * as prepare-tls.mjs sets), COMMS_BACKGROUND_BROWSER_ARTIFACTS (default artifacts/comms-background-browser-acceptance).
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

const root = process.cwd();
const output = path.resolve(process.env.COMMS_BACKGROUND_BROWSER_ARTIFACTS || "artifacts/comms-background-browser-acceptance");
const TAG = `bg${randomUUID().slice(0, 8)}`;
// Names take letters only, so the run's word is the tag spelled in letters.
const WORD = `W${TAG.slice(2).replace(/[0-9]/g, (d) => "ghijklmnop"[Number(d)])}`;
const names = [
  "empty-layout-390", "empty-layout-1280", "add-each-kind-390", "refused-keeps-draft-1280", "browser-required-fields-1280",
  "record-page-390", "remove-restore-keyboard-1280", "signed-out-401",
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
  await writeFile(path.join(output, "evidence.md"), `# Profile background browser acceptance\n\n${verdict}Candidate ${evidence.candidateSha}, Chromium ${evidence.chromiumVersion} (pinned: ${evidence.pinnedChromium}).\n\n${lines.join("\n")}\n`);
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
  if (!record.given) { const honoured = await honourHandedOverDatabases(output, base, "comms_bg_browser_"); if (honoured.length) evidence.honouredHandoffs = honoured; }
  settleRunDatabase = () => record.settle(DROP_SETTLE_MS, (name, server) => databaseAbsent(base, name, server));
  cleanups.push(() => record.finish());
  try { db = await isolatedImportDatabase(base, "run", (drop) => cleanups.push(record.dropStep(drop, (name, server) => databaseAbsent(base, name, server))), "comms_bg_browser_", record.given, record.onCreated, undefined, record.hooks); } finally { console.log = log; }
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
    DATABASE_URL: db.own(db.url), OIDC_ISSUER: "https://synthetic-provider.invalid", OIDC_CLIENT_ID: "synthetic-background-browser",
    OIDC_CLIENT_SECRET: "synthetic-unused-not-a-provider-credential", OIDC_CALLBACK_URL: `${baseURL}/login/callback`,
    OIDC_AUTHORIZATION_URL: "https://synthetic-provider.invalid/authorize", OIDC_TOKEN_URL: "https://synthetic-provider.invalid/token",
    OIDC_JWKS_URL: "https://synthetic-provider.invalid/jwks", LOGIN_ALLOWED_RETURN_URLS: `${baseURL}/profile`,
  };
  const runtime = createRuntimeLoginFromEnv(env);
  assert.ok(runtime, "the complete runtime is constructed");
  cleanups.push(() => runtime.close());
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
  // People: one per journey, so each journey starts from a person with no records whether it runs alone or after the
  // others.
  const persona = async (prefix) => {
    const id = `${TAG}-${prefix}-${randomUUID()}`;
    await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid` }));
    const session = (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
    await logins.sessions.put({ id: session, personId: id });
    return { id, cookie: { name: "__Host-studenthub_session", value: session, domain: "localhost", path: "/", secure: true, httpOnly: true, sameSite: "Lax" } };
  };
  const [empty, noor, sara, lina, dana, maha] = [await persona("empty"), await persona("noor"), await persona("sara"), await persona("lina"), await persona("dana"), await persona("maha")];
  const PAGE = "/profile/background";
  /** A person's records (kind, state and fields, oldest first) and their profile_record.* audit operations. */
  const stored = async (who) => ({
    rows: (await pool.query("SELECT kind, status, fields FROM candidate_profile_records WHERE owner_principal_id = $1 ORDER BY created_at, id", [who.id])).rows.map((r) => ({ kind: r.kind, status: r.status, fields: r.fields })),
    audit: (await pool.query("SELECT operation FROM authorization_mutation_audit WHERE target_principal_ref = $1 AND operation LIKE 'profile_record.%' ORDER BY id", [principalAuditRef(who.id)])).rows.map((r) => r.operation),
  });
  const NOTHING = { rows: [], audit: [] };
  /** Opens a section's add form (its <details>) by its summary. */
  const openForm = async (page, kind, summary) => {
    await page.locator(`#${kind} summary`, { hasText: summary }).click();
    assert.equal(await page.locator(`#${kind} details.record-add`).evaluate((d) => d.open), true, `the ${kind} form opens`);
    return page.locator(`#${kind} form.record-form`);
  };
  const save = (page, form) => follow(page, () => form.getByRole("button", { name: "Save" }).click());
  const EXPERIENCE = `Cashier & <lead> ${TAG}`;

  for (const width of [390, 1280]) await run(`empty-layout-${width}`, async () => {
    const { page, status } = await visit(await open(empty, width), PAGE);
    assert.equal(status, 200, "the page loads");
    assert.deepEqual(await page.locator("main p.empty-records").allInnerTexts(), ["No education added yet.", "No experience added yet.", "No skills added yet.", "No links added yet."], "four empty sections");
    assert.deepEqual(await page.locator("main details.record-add > summary").allInnerTexts(), ["Add education", "Add experience", "Add a skill", "Add a link"], "four add forms");
    assert.equal(await page.locator("main details.record-add[open]").count(), 0, "the forms start closed");
    const saved = await layout(page, "Education and experience.", `empty-layout-${width}`);
    // With every form open, the page still fits and every control can be tapped.
    for (const summary of await page.locator("main details.record-add > summary").all()) await summary.click();
    const opened = await layout(page, "Education and experience.", `empty-forms-open-${width}`);
    assert.deepEqual(await stored(empty), NOTHING, "opening the page writes nothing");
    return { screenshot: `${saved.screenshot}, ${opened.screenshot}` };
  });

  await run("add-each-kind-390", async () => {
    const { page } = await visit(await open(noor, 390), PAGE);
    // Experience: a role with markup in it, no end year.
    let form = await openForm(page, "experience", "Add experience");
    await form.getByLabel("Role").fill(EXPERIENCE);
    await form.getByLabel("Employer").fill("Sultan Center");
    await form.getByLabel("Start year").fill("2019");
    assert.equal(await save(page, form), 200, "the experience saves");
    assert.equal(new URL(page.url()).search + new URL(page.url()).hash, "?saved=experience#experience", "back at the section");
    assert.equal(await page.evaluate(() => document.querySelector(":target")?.id), "experience", "the section is the page's target");
    assert.ok(await page.locator("#experience").evaluate((el) => { const r = el.getBoundingClientRect(); return r.top >= -1 && r.top < innerHeight; }), "the section is in view");
    assert.equal(await page.locator("#experience .form-message").innerText(), "Saved.", "Saved.");
    assert.equal(await page.locator("#experience .record-list strong").first().innerText(), `${EXPERIENCE} at Sultan Center`, "the role is shown as text, not markup");
    assert.equal(await page.locator("#experience lead").count(), 0, "no markup from the entry");
    assert.equal(await page.locator("#experience .record-list small").first().innerText(), "2019 – now");
    // Education: a school that isn't listed, chosen from the browser's own select.
    form = await openForm(page, "education", "Add education");
    await form.getByLabel("Type of study").selectOption({ label: "A school that isn’t listed" });
    await form.getByLabel("School name (if it isn’t listed)").fill("Gulf College");
    await form.getByLabel("Major (if it isn’t listed)").fill("Design");
    await form.getByLabel("Graduation year").fill("2021");
    assert.equal(await save(page, form), 200, "the education saves");
    assert.equal(await page.locator("#education .record-list small").first().innerText(), "Design · Graduated 2021");
    // A skill, then a link.
    form = await openForm(page, "skill", "Add a skill");
    await form.getByLabel("Skill").fill("Excel");
    assert.equal(await save(page, form), 200, "the skill saves");
    form = await openForm(page, "link", "Add a link");
    await form.getByLabel("Title").fill("Portfolio");
    await form.getByLabel("Web address").fill("https://example.invalid/me");
    assert.equal(await save(page, form), 200, "the link saves");
    const link = page.locator("#link .record-list a", { hasText: "Portfolio" });
    assert.equal(await link.getAttribute("href"), "https://example.invalid/me");
    assert.deepEqual((await link.getAttribute("rel")).split(" ").sort(), ["nofollow", "noopener", "noreferrer"], "the link opens safely");
    const saved = await layout(page, "Education and experience.", "add-each-kind-390");
    assert.deepEqual(await stored(noor), {
      rows: [
        { kind: "experience", status: "active", fields: { title: EXPERIENCE, employer: "Sultan Center", startYear: 2019 } },
        { kind: "education", status: "active", fields: { educationType: "custom_university", institutionName: "Gulf College", customMajor: "Design", graduationYear: 2021, currentlyStudying: false } },
        { kind: "skill", status: "active", fields: { name: "Excel" } },
        { kind: "link", status: "active", fields: { title: "Portfolio", url: "https://example.invalid/me" } },
      ],
      audit: ["profile_record.create", "profile_record.create", "profile_record.create", "profile_record.create"],
    }, "four records, exactly as entered, and four audit rows");
    return saved;
  });

  await run("refused-keeps-draft-1280", async () => {
    const { page } = await visit(await open(sara, 1280), PAGE);
    // An end year before the start: refused, with the reason, the draft kept and the form open.
    let form = await openForm(page, "experience", "Add experience");
    await form.getByLabel("Role").fill("Barista");
    await form.getByLabel("Employer").fill("Cafe");
    await form.getByLabel("Start year").fill("2020");
    await form.getByLabel("End year (leave blank if you still work there)").fill("2018");
    assert.equal(await save(page, form), 400, "an end year before the start is refused");
    assert.equal(await page.locator("#experience .form-message.error").innerText(), "The end year can’t be before the start year.", "the reason");
    assert.equal(await page.locator("#experience details.record-add").evaluate((d) => d.open), true, "the form is open");
    form = page.locator("#experience form.record-form");
    assert.deepEqual([await form.getByLabel("Role").inputValue(), await form.getByLabel("Start year").inputValue(), await form.getByLabel("End year (leave blank if you still work there)").inputValue()], ["Barista", "2020", "2018"], "the draft is kept");
    const refused = await layout(page, "Education and experience.", "refused-experience-1280");
    // A javascript: address passes the browser's own URL check, so the server refuses it.
    form = await openForm(page, "link", "Add a link");
    await form.getByLabel("Title").fill("Script");
    await form.getByLabel("Web address").fill("javascript:alert(1)");
    assert.equal(await save(page, form), 400, "a javascript: address is refused");
    assert.equal(await page.locator("#link .form-message.error").innerText(), "Enter a full web address starting with https://", "the reason");
    assert.equal(await page.locator("#link form.record-form").getByLabel("Web address").inputValue(), "javascript:alert(1)", "the draft is kept");
    assert.equal(await page.locator('a[href^="javascript:"]').count(), 0, "the address is never a link");
    assert.deepEqual(await stored(sara), NOTHING, "nothing is written");
    return refused;
  });

  await run("browser-required-fields-1280", async () => {
    // The browser's own checks stop an incomplete form before it is sent: no request, nothing written.
    const { page } = await visit(await open(lina, 1280), PAGE);
    const posts = [];
    page.on("request", (request) => { if (request.method() === "POST") posts.push(new URL(request.url()).pathname); });
    let form = await openForm(page, "experience", "Add experience");
    await form.getByLabel("Employer").fill("Cafe");
    await form.getByRole("button", { name: "Save" }).click();
    assert.equal(await form.getByLabel("Role").evaluate((el) => el.validity.valueMissing), true, "the empty role is flagged");
    form = await openForm(page, "skill", "Add a skill");
    await form.getByRole("button", { name: "Save" }).click();
    form = await openForm(page, "link", "Add a link");
    await form.getByLabel("Title").fill("Site");
    await form.getByLabel("Web address").fill("not an address");
    await form.getByRole("button", { name: "Save" }).click();
    assert.equal(await form.getByLabel("Web address").evaluate((el) => el.validity.typeMismatch), true, "a non-address is flagged");
    await page.waitForTimeout(300);
    assert.deepEqual(posts, [], "no form was sent");
    assert.equal(where(page), PAGE, "still on the page");
    assert.deepEqual(await stored(lina), NOTHING, "nothing is written");
    return { screenshot: await shot(page, "browser-required-fields-1280") };
  });

  await run("record-page-390", async () => {
    const context = await open(dana, 390);
    const { page } = await visit(context, PAGE);
    const form = await openForm(page, "experience", "Add experience");
    await form.getByLabel("Role").fill(EXPERIENCE);
    await form.getByLabel("Employer").fill("Sultan Center");
    await form.getByLabel("Start year").fill("2019");
    assert.equal(await save(page, form), 200, "the experience saves");
    const [row] = (await pool.query("SELECT id, created_at, updated_at FROM candidate_profile_records WHERE owner_principal_id = $1", [dana.id])).rows;
    const detail = (await visit(context, `${PAGE}/experience/${row.id}`)).page;
    const terms = await detail.locator("main dl dt").allInnerTexts(), values = await detail.locator("main dl dd").allInnerTexts();
    assert.deepEqual(terms, ["Role", "Employer", "Start year", "End year", "State", "Created", "Updated"], "the record's fields");
    assert.deepEqual(values.slice(0, 5), [EXPERIENCE, "Sultan Center", "2019", "Present", "Active"], "the values, as text");
    await noOverflow(detail);
    const saved = { screenshot: await shot(detail, "record-page-390") };
    assert.equal((await stored(dana)).audit.length, 1, "opening the record writes nothing");
    return saved;
  });

  await run("remove-restore-keyboard-1280", async () => {
    const { page } = await visit(await open(maha, 1280), PAGE);
    const form = await openForm(page, "skill", "Add a skill");
    await form.getByLabel("Skill").fill("Typing");
    assert.equal(await save(page, form), 200, "the skill saves");
    // Keyboard only: Tab to the skill's Remove button and press Enter; then Tab to Restore and press Enter.
    const tabTo = async (name) => {
      for (let i = 0; i < 80; i += 1) { await page.keyboard.press("Tab"); if (await page.evaluate((n) => document.activeElement?.textContent?.trim().startsWith(n) && document.activeElement.closest("#skill, #removed") !== null, name)) return; }
      assert.fail(`Tab reaches ${name}`);
    };
    await tabTo("Remove");
    assert.equal(await follow(page, () => page.keyboard.press("Enter")), 200, "Enter removes");
    assert.equal(new URL(page.url()).search, "?removed=skill", "removed");
    assert.equal(await page.locator("#skill .form-message").innerText(), "Removed. You can restore it below.");
    assert.equal(await page.locator("#skill p.empty-records").innerText(), "No skills added yet.");
    const removed = await layout(page, "Education and experience.", "removed-1280");
    await tabTo("Restore");
    assert.equal(await follow(page, () => page.keyboard.press("Enter")), 200, "Enter restores");
    assert.equal(new URL(page.url()).search, "?restored=skill", "restored");
    assert.equal(await page.locator("#skill .record-list strong").first().innerText(), "Typing", "the skill is back");
    assert.deepEqual(await stored(maha), { rows: [{ kind: "skill", status: "active", fields: { name: "Typing" } }], audit: ["profile_record.create", "profile_record.remove", "profile_record.restore"] }, "created, removed, restored");
    return removed;
  });

  await run("signed-out-401", async () => {
    const { page, status } = await visit(await open(null, 390), PAGE);
    assert.equal(status, 401, "signed out gets 401");
    assert.deepEqual(await page.locator("h1").allInnerTexts(), ["Let’s get you signed in."], "the sign-in page");
    assert.equal(await page.locator("form.record-form").count(), 0, "no form");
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
  process.stdout.write(`Profile background browser acceptance: ${failed.length} of ${evidence.cases.length} not passed${evidence.blocker ? `; blocker: ${evidence.blocker}` : ""}${evidence.cleanupFailure ? `; cleanup: ${evidence.cleanupFailure}` : ""}\n`);
  process.exit(1);
}
process.stdout.write(`Profile background browser acceptance: ${evidence.cases.length}/${evidence.cases.length} passed\n`);
