/**
 * The staff list exports in a real browser: A-26 /workspace/lists, its two form buttons (POST /exports/catalogue-country
 * and /exports/catalogue-university), the Export ready page and the CSV download (GET /exports/<id>) as a real browser
 * download, whose file bytes are checked.
 *
 * Real Chromium (the Playwright pin) drives the real gateway (createRuntimeLoginFromEnv -> createGatewayServer) over
 * HTTPS with a disposable CA (prepare-tls.mjs), backed by a database of its own on a loopback PostgreSQL server
 * (helpers/isolated-import-database: created fresh, migrated, dropped afterwards; assertLoopbackDatabase before the
 * first connection). The database is fresh, so the catalogue holds only this run's synthetic entries and the whole CSV
 * is compared. Screenshots and evidence.json are written; no cookies, session values, HTML, traces or HAR are recorded.
 * TLS verification stays on. This is synthetic evidence for the pages in a browser, not release verification.
 *
 * Env: COMMS_BROWSER_DATABASE_URL (or DATABASE_URL), BROWSER_ACCEPTANCE_TLS_CERT and _KEY (and HOME with the CA trusted,
 * as prepare-tls.mjs sets), COMMS_LIST_EXPORTS_BROWSER_ARTIFACTS (default artifacts/comms-list-exports-browser-acceptance).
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
const output = path.resolve(process.env.COMMS_LIST_EXPORTS_BROWSER_ARTIFACTS || "artifacts/comms-list-exports-browser-acceptance");
const TAG = `le${randomUUID().slice(0, 8)}`;
const LISTS = "/workspace/lists";
const names = [
  "lists-layout-390", "lists-layout-1280",
  "export-countries-390", "export-universities-keyboard-1280", "download-only-requester", "refused-not-found",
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
  await writeFile(path.join(output, "evidence.md"), `# Staff list exports browser acceptance\n\n${verdict}Candidate ${evidence.candidateSha}, Chromium ${evidence.chromiumVersion} (pinned: ${evidence.pinnedChromium}).\n\n${lines.join("\n")}\n`);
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
  if (!record.given) { const honoured = await honourHandedOverDatabases(output, base, "comms_lists_browser_"); if (honoured.length) evidence.honouredHandoffs = honoured; }
  settleRunDatabase = () => record.settle(DROP_SETTLE_MS, (name, server) => databaseAbsent(base, name, server));
  cleanups.push(() => record.finish());
  try { db = await isolatedImportDatabase(base, "run", (drop) => cleanups.push(record.dropStep(drop, (name, server) => databaseAbsent(base, name, server))), "comms_lists_browser_", record.given, record.onCreated, undefined, record.hooks); } finally { console.log = log; }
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
    DATABASE_URL: db.own(db.url), OIDC_ISSUER: "https://synthetic-provider.invalid", OIDC_CLIENT_ID: "synthetic-list-exports-browser",
    OIDC_CLIENT_SECRET: "synthetic-unused-not-a-provider-credential", OIDC_CALLBACK_URL: `${baseURL}/login/callback`,
    OIDC_AUTHORIZATION_URL: "https://synthetic-provider.invalid/authorize", OIDC_TOKEN_URL: "https://synthetic-provider.invalid/token",
    OIDC_JWKS_URL: "https://synthetic-provider.invalid/jwks", LOGIN_ALLOWED_RETURN_URLS: `${baseURL}/workspace`,
  });
  assert.ok(runtime, "the complete runtime is constructed");
  cleanups.push(() => runtime.close());
  gateway = createGatewayServer(undefined, undefined, undefined, runtime.application);

  // People: two operator staff members and a candidate. Profiles choose the catalogue entries below.
  const principal = async (prefix) => {
    const id = `${TAG}-${prefix}-${randomUUID()}`;
    await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], email: `${id}@example.invalid` }));
    return id;
  };
  const persona = async (prefix, grants = []) => {
    const id = await principal(prefix);
    if (grants.length) await authz.grantMany(id, grants);
    const session = (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
    await logins.sessions.put({ id: session, personId: id });
    return { id, cookie: { name: "__Host-studenthub_session", value: session, domain: "localhost", path: "/", secure: true, httpOnly: true, sameSite: "Lax" } };
  };
  const staff = await persona("staff", [{ orgId: "root", role: "staff", scope: "subtree" }]);
  const otherStaff = await persona("other", [{ orgId: "root", role: "staff", scope: "subtree" }]);
  const candidate = await persona("candidate", [{ orgId: "root", role: "candidate", scope: "self" }]);
  const entry = async (type, name, code, status = "active") => {
    const id = randomUUID();
    await pool.query(`INSERT INTO catalogue_items(id,catalogue_type,name,normalized_name,code,status,created_by_ref,updated_by_ref,created_at,updated_at,deleted_at)
      VALUES($1,$2,$3,lower($3),$4,$5,$6,$6,now(),now(),CASE WHEN $5 = 'deleted' THEN now() END)`, [id, type, name, code, status, "a".repeat(64)]);
    return id;
  };
  const people = async (n, nationality, university = null) => {
    for (let i = 0; i < n; i += 1) {
      await pool.query(`INSERT INTO person_profiles(principal_id,nationality_id,nationality_id_written_at,university_id,university_id_written_at)
        VALUES($1,$2,CASE WHEN $2::uuid IS NULL THEN NULL ELSE now() END,$3,CASE WHEN $3::uuid IS NULL THEN NULL ELSE now() END)`, [await principal("profile"), nationality, university]);
    }
  };
  // Countries: Kuwait chosen by 3, Bahrain by 1, a formula-looking name with a comma and quotes by 1, Qatar by nobody,
  // and a deleted Oman chosen by 2. Universities: Kuwait University by 4, GUST by 1, a deleted one by 2.
  const kuwait = await entry("country", "Kuwait", "KW"), bahrain = await entry("country", "Bahrain", "BH");
  const tricky = await entry("country", '=SUM(A1), "quoted"', null), qatar = await entry("country", "Qatar", "QA");
  const oman = await entry("country", "Oman", "OM", "deleted");
  const ku = await entry("university", "Kuwait University", "KU");
  const gust = await entry("university", "Gulf University for Science and Technology", "GUST");
  const goneUni = await entry("university", "Closed College", "CC", "deleted");
  await people(3, kuwait, ku); await people(1, bahrain, ku); await people(1, tricky, gust); await people(2, oman, goneUni);
  await people(1, null, null);
  // Each expected line, by entry id. The whole file is a byte order mark, the header, then these lines in the export's
  // order, with CRLF line ends and a final CRLF. The export orders by normalized name under the database's collation,
  // which decides where the formula-looking name falls (first under C and ICU en-US; a collation that ignores punctuation
  // could put it among the S names), so the order is read
  // from the database rather than assumed; the run checks that this order covers exactly the fixture's entries.
  const COUNTRY_LINES = { [tricky]: `${tricky},"'=SUM(A1), ""quoted""",,1`, [bahrain]: `${bahrain},Bahrain,BH,1`, [kuwait]: `${kuwait},Kuwait,KW,3`, [qatar]: `${qatar},Qatar,QA,0` };
  const UNIVERSITY_LINES = { [gust]: `${gust},Gulf University for Science and Technology,GUST,1`, [ku]: `${ku},Kuwait University,KU,4` };
  const wholeFile = async (type, lines) => {
    const order = (await pool.query("SELECT id FROM catalogue_items WHERE catalogue_type = $1 AND status = 'active' ORDER BY normalized_name, id", [type])).rows.map((r) => r.id);
    assert.deepEqual([...order].sort(), Object.keys(lines).sort(), `the active ${type} entries are exactly the fixture's`);
    return ["\uFEFFID,Name,Code,Total Candidate", ...order.map((id) => lines[id])].join("\r\n") + "\r\n";
  };

  const executablePath = process.env.COMMS_BROWSER_EXECUTABLE;
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : { channel: "chromium" }) });
  cleanups.push(() => browser.close());
  evidence.chromiumVersion = browser.version();
  evidence.pinnedChromium = !executablePath;
  if (!executablePath) assert.equal(evidence.chromiumVersion, evidence.expectedChromiumVersion, "the installed Chromium is the pinned one");

  const contexts = new Set();
  const open = async (who, width = 1280) => {
    const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: "block", acceptDownloads: true });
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
    const small = await page.evaluate(() => [...document.querySelectorAll("main button, main a")].map((el) => [el.textContent.trim(), el.getBoundingClientRect()]).filter(([, r]) => r.width < 24 || r.height < 24).map(([t]) => t));
    assert.deepEqual(small, [], "every control can be tapped");
    return { screenshot: await shot(page, label) };
  };
  /** Starts the download with `trigger` and returns the file's name and its bytes as text. */
  const downloadWith = async (page, trigger) => {
    const [download] = await Promise.all([page.waitForEvent("download"), trigger()]);
    return { name: download.suggestedFilename(), text: (await readFile(await download.path())).toString("utf8"), url: new URL(download.url()).pathname };
  };
  const exportRows = async () => (await pool.query("SELECT kind, requester_principal_id = $1 AS mine, row_count, outcome FROM exports ORDER BY created_at, id", [staff.id])).rows;
  const exportIds = [];

  for (const width of [390, 1280]) await run(`lists-layout-${width}`, async () => {
    const { page, status } = await visit(await open(staff, width), LISTS);
    assert.equal(status, 200, "the page loads");
    assert.deepEqual(await page.locator("main h2").allTextContents(), ["Countries", "Universities"], "both lists are offered");
    return layout(page, "Lists", `lists-layout-${width}`);
  });

  await run("export-countries-390", async () => {
    const { page } = await visit(await open(staff, 390), LISTS);
    // The real form button: the browser sends its own Origin and Sec-Fetch-Site, and the gateway accepts them.
    assert.equal(await follow(page, () => page.getByRole("button", { name: "Export countries" }).click()), 200, "the export is made");
    assert.equal(where(page), "/exports/catalogue-country", "on the export answer");
    assert.equal(await page.locator("main p").first().innerText(), "4 countries exported.", "four active countries");
    const saved = await layout(page, "Export ready.", "export-countries-ready-390");
    const file = await downloadWith(page, () => page.getByRole("link", { name: "Download CSV" }).click());
    assert.equal(file.name, "countries.csv", "the file name");
    assert.equal(file.text, await wholeFile("country", COUNTRY_LINES), "the whole file: BOM, header, the active countries with their counts, the formula defused");
    assert.match(file.url, /^\/exports\/[0-9a-f-]{36}$/, "the download link");
    exportIds.push(file.url);
    assert.deepEqual(await exportRows(), [{ kind: "catalogue-country", mine: true, row_count: 4, outcome: "created" }], "one audited export");
    return saved;
  });

  await run("export-universities-keyboard-1280", async () => {
    const { page } = await visit(await open(staff, 1280), LISTS);
    // Keyboard only: Tab to "Export universities" and press Enter, then Tab to "Download CSV" and press Enter.
    const tabTo = async (text, limit) => {
      for (let i = 0; i < limit; i += 1) { await page.keyboard.press("Tab"); if (await page.evaluate((t) => document.activeElement?.textContent?.trim() === t, text)) return; }
      assert.fail(`Tab reaches ${text}`);
    };
    await tabTo("Export universities", 60);
    assert.equal(await follow(page, () => page.keyboard.press("Enter")), 200, "Enter makes the export");
    assert.equal(await page.locator("main p").first().innerText(), "2 universities exported.", "two active universities");
    const saved = await layout(page, "Export ready.", "export-universities-ready-1280");
    await tabTo("Download CSV", 60);
    const file = await downloadWith(page, () => page.keyboard.press("Enter"));
    assert.equal(file.name, "universities.csv", "the file name");
    assert.equal(file.text, await wholeFile("university", UNIVERSITY_LINES), "the whole file: BOM, header, the active universities with their counts");
    exportIds.push(file.url);
    return saved;
  });

  await run("download-only-requester", async () => {
    assert.equal(exportIds.length, 2, "both exports were made");
    // Another staff member and a candidate opening the staff member's links get not found, not the file.
    for (const who of [otherStaff, candidate]) {
      const context = await open(who);
      for (const link of exportIds) {
        const { page, status } = await visit(context, link);
        assert.equal(status, 404, "not found for someone else's export");
        // The shared not-found page, as for any unknown address, not a JSON error.
        assert.deepEqual(await page.locator("h1").allTextContents(), ["We can’t find that page."], "the not-found page");
      }
    }
    // The staff member's own link still answers them.
    const own = await open(staff);
    const page = await own.newPage();
    const response = await page.request.get(baseURL + exportIds[0]);
    assert.equal(response.status(), 200, "the requester can still download");
    const shotPage = (await visit(await open(otherStaff), exportIds[0])).page;
    return { screenshot: await shot(shotPage, "download-only-requester") };
  });

  await run("refused-not-found", async () => {
    // A candidate gets "Not found" on Lists, with nothing to submit, and no export is made for them.
    const before = (await exportRows()).length;
    const { page, status } = await visit(await open(candidate), LISTS);
    assert.equal(status, 404, "a candidate gets not found");
    assert.deepEqual(await page.locator("h1").allTextContents(), ["Not found"], "the not-found page");
    assert.equal(await page.locator("main form, main button").count(), 0, "nothing to submit");
    assert.equal((await exportRows()).length, before, "no export is made");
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
  process.stdout.write(`Staff list exports browser acceptance: ${failed.length} of ${evidence.cases.length} not passed${evidence.blocker ? `; blocker: ${evidence.blocker}` : ""}${evidence.cleanupFailure ? `; cleanup: ${evidence.cleanupFailure}` : ""}\n`);
  process.exit(1);
}
process.stdout.write(`Staff list exports browser acceptance: ${evidence.cases.length}/${evidence.cases.length} passed\n`);
