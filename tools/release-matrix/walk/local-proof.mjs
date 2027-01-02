// Local proof of the staging walk: the real harness (walk + postgresSeed, as run.js uses them) against the real
// gateway on a disposable database, instead of staging.
//
//   WALK_PROOF_DATABASE_URL=postgres://.../sw_proof_x node tools/release-matrix/walk/local-proof.mjs [lane ...]
//
// Builds the real gateway runtime (createRuntimeLoginFromEnv + createGatewayServer, as the deployed
// entrypoint does) over a fresh disposable PostgreSQL database named by WALK_PROOF_DATABASE_URL, serves
// it on https://localhost with a throwaway certificate, creates the run's synthetic personas and rows the
// way the staging harness will, signs each persona in with a session row, and runs the lane's journeys
// in Chromium. WALK_PROOF_CONTROL=ungranted runs it without the staff and owner grants and store access (expect failures).
// Prints `{screen, case, status, ms}` per journey and a fixed failure code, never page text.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { chromium } from "playwright";
import { runMigrations } from "@studenthub/db";
import { FileDocumentStore } from "../../../dist/packages/private-documents/src/index.js";
import { walk, walkReceipt, verifiedScreens, refusalOnlyScreens } from "../../../dist/tools/release-matrix/walk/harness.js";
import { loadJourneys, postgresSeed } from "../../../dist/tools/release-matrix/walk/run.js";
import { createRuntimeLoginFromEnv } from "../../../dist/apps/gateway/src/login-runtime.js";
import { createGatewayServer, UnconfiguredMcpAdapter } from "../../../dist/apps/gateway/src/index.js";
import { createRuntimeCandidateDocumentsFromEnv } from "../../../dist/apps/gateway/src/candidate-documents-runtime.js";
import { createRuntimeOrganizationDocumentsFromEnv } from "../../../dist/apps/gateway/src/organization-documents-runtime.js";
import { createRuntimeCatalogueFromEnv } from "../../../dist/apps/gateway/src/catalogue-runtime.js";
import { createRuntimeProfileRecordsFromEnv } from "../../../dist/apps/gateway/src/profile-records-runtime.js";
import { createDenyAllAuthzMiddleware } from "../../../dist/apps/gateway/src/authz-middleware.js";

const lanes = process.argv.slice(2);
assert.ok(lanes.every((l) => /^[a-z-]+$/.test(l)), "usage: local-proof.mjs [lane ...]");
const here = new URL("./lanes/", import.meta.url).pathname;
const journeys = lanes.length === 0 ? await loadJourneys(here)
  : (await Promise.all(lanes.map((l) => import(`./lanes/${l}.mjs`)))).flatMap((m) => m.journeys);
const url = process.env.WALK_PROOF_DATABASE_URL;
assert.ok(url && /\/sw_proof_[a-z0-9_]+$/.test(url), "WALK_PROOF_DATABASE_URL must name a disposable sw_proof_* database");

const admin = new pg.Client({ connectionString: url.replace(/\/[^/]+$/, "/postgres") });
await admin.connect();
const database = new URL(url).pathname.slice(1);
await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
await admin.query(`CREATE DATABASE ${database}`);
const pool = new pg.Pool({ connectionString: url, max: 4 });
pool.on("error", () => undefined);
const dir = mkdtempSync(join(tmpdir(), "walk-proof-"));
let server, runtime, browser, code = 1;
const closers = [];
try {
  await runMigrations(pool);
  const root = (await pool.query("SELECT id FROM organizations WHERE parent_org_id IS NULL ORDER BY id LIMIT 1")).rows[0]?.id
    ?? (await pool.query("INSERT INTO organizations (id, name) VALUES ('root','StudentHub') RETURNING id")).rows[0].id;
  // A throwaway certificate: the browser is told to accept it, nothing else trusts it.
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k"), "-out", join(dir, "c"), "-days", "1", "-subj", "/CN=localhost",
    "-addext", "subjectAltName=DNS:localhost"], { stdio: "ignore" });
  let gateway;
  server = createServer({ cert: readFileSync(join(dir, "c")), key: readFileSync(join(dir, "k")) }, (req, res) => gateway.emit("request", req, res));
  // Port 443: the document stores accept only an https origin without a port.
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(443, "localhost", resolve); });
  const base = "https://localhost";
  // The same composition as the deployed entrypoint (apps/gateway/src/index.ts), with synthetic file documents.
  const env = {
    DATABASE_URL: url, SAFE_WRITE_SIGNING_KEY: randomBytes(32).toString("base64"), OIDC_ISSUER: "https://synthetic-provider.invalid",
    OIDC_CLIENT_ID: "walk-proof", OIDC_CLIENT_SECRET: "walk-proof-unused", OIDC_CALLBACK_URL: `${base}/login/callback`, LOGIN_ALLOWED_RETURN_URLS: `${base}/profile`,
    OIDC_AUTHORIZATION_URL: "https://synthetic-provider.invalid/authorize", OIDC_TOKEN_URL: "https://synthetic-provider.invalid/token", OIDC_JWKS_URL: "https://synthetic-provider.invalid/jwks",
    WORK_LANE_ENABLED: "true", DOCUMENT_STORAGE: "synthetic-file", DOCUMENT_ROOT: join(dir, "documents"), DOCUMENT_ORG_ID: root, DOCUMENT_ORIGIN: base, DOCUMENT_SIGNING_KEY: randomBytes(32).toString("base64"),
  };
  // A fresh synthetic document store (the runtime opens one; it never creates it).
  await FileDocumentStore.create(env.DOCUMENT_ROOT);
  // Read from process.env by the profile wiring, as on the deployed gateway.
  process.env.CIVIL_ID_ENCRYPTION_KEY ??= randomBytes(32).toString("base64");
  runtime = createRuntimeLoginFromEnv(env);
  const documents = await createRuntimeCandidateDocumentsFromEnv(env);
  const organizationDocuments = await createRuntimeOrganizationDocumentsFromEnv(env);
  const catalogue = createRuntimeCatalogueFromEnv(env);
  const records = createRuntimeProfileRecordsFromEnv(env);
  closers.push(() => documents?.close(), () => organizationDocuments?.close(), () => catalogue?.close(), () => records?.close());
  gateway = createGatewayServer(new UnconfiguredMcpAdapter(), undefined, createDenyAllAuthzMiddleware(), runtime.application, null, undefined,
    documents?.service, catalogue?.service, records, organizationDocuments);
  browser = await chromium.launch(process.env.WALK_PROOF_CHROMIUM ? { executablePath: process.env.WALK_PROOF_CHROMIUM } : {});
  // Locally the certificate is throwaway, so the browser is told to accept it; staging keeps TLS verification.
  const local = { newContext: (o) => browser.newContext({ ...o, ignoreHTTPSErrors: true }) };
  const db = await postgresSeed(pool, root, { ungranted: process.env.WALK_PROOF_CONTROL === "ungranted" });
  const run = String(Date.now());
  const result = await walk(journeys, { run, revision: "0".repeat(40), origin: base, db, browser: local });
  for (const line of walkReceipt(result)) console.log(line);
  console.log(`walk verified=${verifiedScreens(result).join(",") || "none"}`);
  console.log(`walk refusalOnly=${refusalOnlyScreens(result).join(",") || "none"} (not verified)`);
  code = result.cases.every((c) => c.status === "pass") && verifiedScreens(result).length > 0 ? 0 : 3;
} finally {
  await browser?.close().catch(() => undefined);
  for (const close of closers) await Promise.resolve(close()).catch(() => undefined);
  await runtime?.close?.().catch(() => undefined);
  await new Promise((r) => (server ? server.close(() => r()) : r()));
  await pool.end().catch(() => undefined);
  // pg-pool end() resolves before its sessions leave, and a pool the runtime opened without an error listener would
  // raise the FORCE drop's 57P01 as an uncaught error after every journey passed. Wait up to 2 s for the sessions to
  // leave, and during the drop treat only that one termination code as expected.
  for (let i = 0; i < 20; i++) {
    const { rows } = await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1", [database]).catch(() => ({ rows: [{ n: 0 }] }));
    if (rows[0].n === 0) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const terminated = (error) => { if (error?.code !== "57P01") throw error; };
  process.on("uncaughtException", terminated);
  await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`).catch(() => undefined);
  await new Promise((r) => setTimeout(r, 200));
  process.off("uncaughtException", terminated);
  await admin.end().catch(() => undefined);
  rmSync(dir, { recursive: true, force: true });
}
process.exit(code);
