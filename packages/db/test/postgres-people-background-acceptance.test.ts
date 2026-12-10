import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore, principalAuditRef } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { createRuntimeProfileRecordsFromEnv } from "../../../apps/gateway/src/profile-records-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row C-03, a person's education, experience, skills and links
// (/profile/background, its add, remove and restore forms, the record pages and the /profile/records JSON). It is not
// release verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, with the production profile records runtime
// createRuntimeProfileRecordsFromEnv, cookie sessions in login_sessions) runs over a synthetic PostgreSQL fixture of
// two new people. Every write is checked against candidate_profile_records and the profile_record audit rows; every
// refusal is checked to write nothing. No catalogue entry is used, so nothing depends on the shared catalogue.

const BASE_URL = process.env.DATABASE_URL ?? "";
/** This run's own database (helpers/isolated-import-database), set in before(); every connection uses only it. */
let URL = "";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `bgacc-${randomUUID().slice(0, 8)}`;
const PAGE = "/profile/background", JSON_PATH = "/profile/records";

type Persona = "noor" | "sara" | "unknown";
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore;
const who = {} as Record<Exclude<Persona, "unknown">, string>;
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  // The suite runs in a database of its own on the DATABASE_URL server. The drop is registered the moment it exists,
  // before anything else can fail; the helper proves the pool reaches that new, empty database before it migrates, and
  // every fixture write, the login store and the gateway use only its exact URL.
  db = await isolatedImportDatabase(BASE_URL, "c03", (drop) => { dropDb = drop; }, "background_acceptance_");
  pool = db.pool;
  URL = db.own(db.url);
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(URL) });
  if (!(await pool.query("SELECT 1 FROM organizations WHERE id = $1", [ROOT])).rowCount) await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  for (const key of ["noor", "sara"] as const) {
    who[key] = `${TAG}-${key}-${randomUUID()}`;
    await authz.registerPrincipal(createPrincipal({ id: who[key], pbuuids: [], email: `${who[key]}@example.invalid` }));
    sessions[key] = token(); await logins.sessions.put({ id: sessions[key], personId: who[key] });
  }
  sessions.unknown = token();
});
after(async () => {
  // Close the login store, then drop the suite's own database (which ends its pool), even if the close fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(URL), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`,
  };
  const runtime = createRuntimeLoginFromEnv(env)!;
  const records = createRuntimeProfileRecordsFromEnv(env)!;
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application, undefined, undefined, undefined, undefined, records);
  t.after(async () => { server.closeAllConnections(); server.close(); await runtime.close(); await records.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  // Origin and Sec-Fetch-Site are set independently, so each refusal is pinned to one condition.
  return async (persona: Persona | null, path: string, { method = "GET", form, json, raw, origin = ORIGIN as string | null, site, accept = "text/html" }:
    { method?: string; form?: [string, string][]; json?: unknown; raw?: string; origin?: string | null; site?: "same-origin" | "cross-site"; accept?: string } = {}) => {
    const body = json !== undefined ? JSON.stringify(json) : raw ?? (form ? new URLSearchParams(form).toString() : undefined);
    const res = await fetch(base + path, { method, redirect: "manual",
      headers: { accept, ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), ...(origin ? { origin } : {}),
        "sec-fetch-site": site ?? (origin !== null && origin !== ORIGIN ? "cross-site" : "same-origin"),
        ...(body !== undefined ? { "content-type": json !== undefined ? "application/json" : "application/x-www-form-urlencoded" } : {}) },
      ...(body !== undefined ? { body } : {}) });
    return { status: res.status, headers: res.headers, text: await res.text() };
  };
}
type Call = Awaited<ReturnType<typeof gateway>>;
interface Rec { id: string; kind: string; status: string; fields: { [key: string]: unknown }; createdAt: string; updatedAt: string; deletedAt?: string }
interface Background { education: Rec[]; experience: Rec[]; skill: Rec[]; link: Rec[]; removed: Rec[] }
async function background(call: Call, persona: "noor" | "sara"): Promise<Background> {
  const res = await call(persona, JSON_PATH, { accept: "application/json" });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  return JSON.parse(res.text) as Background;
}
const fields = (b: Background) => Object.fromEntries((["education", "experience", "skill", "link", "removed"] as const).map(k => [k, b[k].map(r => r.fields)]));
/** The person's rows and their profile_record audit operations, oldest first. */
async function stored(persona: "noor" | "sara") {
  const rows = (await pool.query<{ kind: string; status: string }>("SELECT kind, status FROM candidate_profile_records WHERE owner_principal_id = $1 ORDER BY created_at, id", [who[persona]])).rows.map(r => `${r.kind}:${r.status}`);
  const audit = (await pool.query<{ operation: string }>("SELECT operation FROM authorization_mutation_audit WHERE target_principal_ref = $1 AND operation LIKE 'profile_record.%' ORDER BY id", [principalAuditRef(who[persona])])).rows.map(r => r.operation);
  return { rows, audit };
}
/** Posts a form and follows nothing: the 303 and where it goes. */
async function post(call: Call, persona: Persona | null, path: string, form: [string, string][], options: Omit<Parameters<Call>[2] & {}, "method" | "form"> = {}) {
  return call(persona, path, { method: "POST", form, ...options });
}
const ESC = (v: string) => v.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const EXPERIENCE: [string, string][] = [["title", `Cashier & <lead> ${TAG}`], ["employer", "Sultan Center"], ["startYear", "2019"], ["endYear", ""]];

test("BACKGROUND_ACCEPT_NORMAL a person adds education, experience, skills and links from the page, removes and restores one, and a refused entry comes back with its draft", async (t) => {
  const call = await gateway(t);

  // An empty page, one section per kind.
  const empty = await call("noor", PAGE);
  assert.equal(empty.status, 200);
  for (const text of ["No education added yet.", "No experience added yet.", "No skills added yet.", "No links added yet."]) assert.ok(empty.text.includes(`<p class="empty-records">${text}</p>`), text);
  assert.ok(empty.text.includes(`<form class="record-form" method="post" action="/profile/background/experience">`));

  // Each form saves and comes back to its section with "Saved.".
  const saves: [string, [string, string][]][] = [
    ["experience", EXPERIENCE],
    ["education", [["educationType", "custom_university"], ["institutionName", "Gulf College"], ["customMajor", "Design"], ["graduationYear", "2021"]]],
    ["skill", [["name", "Excel"]]],
    ["link", [["title", "Portfolio"], ["url", "https://example.invalid/me"]]],
  ];
  for (const [kind, form] of saves) {
    const res = await post(call, "noor", `${PAGE}/${kind}`, form);
    assert.equal(res.status, 303, kind);
    assert.equal(res.headers.get("location"), `${PAGE}?saved=${kind}#${kind}`);
    assert.equal(res.headers.get("cache-control"), "no-store");
  }
  const saved = await call("noor", `${PAGE}?saved=experience`);
  assert.ok(saved.text.includes(`<h2 id="experience-title">Experience</h2><p class="form-message" role="status">Saved.</p>`));
  assert.ok(saved.text.includes(`<strong>${ESC(`Cashier & <lead> ${TAG}`)} at Sultan Center</strong><small>2019 – now</small>`), "the experience, escaped");
  assert.ok(saved.text.includes(`<strong>Gulf College</strong><small>Design · Graduated 2021</small>`));
  assert.ok(saved.text.includes(`<strong>Excel</strong>`));
  assert.ok(saved.text.includes(`<a href="https://example.invalid/me" rel="noopener noreferrer nofollow" target="_blank">Portfolio</a><small>https://example.invalid/me</small>`));

  // The same records as JSON, exactly as entered (years as numbers, the empty end year left out).
  let b = await background(call, "noor");
  assert.deepEqual(fields(b), {
    education: [{ educationType: "custom_university", institutionName: "Gulf College", customMajor: "Design", graduationYear: 2021, currentlyStudying: false }],
    experience: [{ title: `Cashier & <lead> ${TAG}`, employer: "Sultan Center", startYear: 2019 }],
    skill: [{ name: "Excel" }], link: [{ title: "Portfolio", url: "https://example.invalid/me" }], removed: [],
  });
  assert.deepEqual(await stored("noor"), { rows: ["experience:active", "education:active", "skill:active", "link:active"],
    audit: ["profile_record.create", "profile_record.create", "profile_record.create", "profile_record.create"] });

  // The record page for the experience.
  const experience = b.experience[0]!;
  const detail = await call("noor", `${PAGE}/experience/${experience.id}`);
  assert.equal(detail.status, 200);
  assert.ok(detail.text.includes(`<dl><dt>Role</dt><dd>${ESC(`Cashier & <lead> ${TAG}`)}</dd><dt>Employer</dt><dd>Sultan Center</dd><dt>Start year</dt><dd>2019</dd><dt>End year</dt><dd>Present</dd><dt>State</dt><dd>Active</dd><dt>Created</dt><dd>${experience.createdAt}</dd><dt>Updated</dt><dd>${experience.updatedAt}</dd></dl>`));

  // Refused entries come back on the page with the reason and the person's draft, and nothing is written.
  const refusals: [string, [string, string][], number, string, string][] = [
    ["skill", [["name", " excel "]], 409, "You already have that skill.", `<input name="name" value=" excel "`],
    ["experience", [["title", "Barista"], ["employer", "Cafe"], ["startYear", "2020"], ["endYear", "2018"]], 400, "The end year can’t be before the start year.", `<input name="endYear" value="2018"`],
    ["link", [["title", "Script"], ["url", "javascript:alert(1)"]], 400, "Enter a full web address starting with https://", `<input name="url" value="javascript:alert(1)"`],
    ["education", [["educationType", "custom_university"], ["graduationYear", "2021"]], 400, "Pick a university from the list, or type the name of your school if it isn’t listed.", `<input name="graduationYear" value="2021"`],
  ];
  for (const [kind, form, status, reason, draft] of refusals) {
    const res = await post(call, "noor", `${PAGE}/${kind}`, form);
    assert.equal(res.status, status, `${kind} ${reason}`);
    assert.ok(res.text.includes(`<p class="form-message error" role="alert">${reason}</p>`), reason);
    assert.ok(res.text.includes(draft), `the draft is kept: ${draft}`);
    assert.ok(res.text.includes(`<details class="record-add" open><summary>`), "the form is open");
  }
  assert.equal((await stored("noor")).rows.length, 4, "no refused entry was written");

  // Remove the experience: it moves to "Recently removed", its page says Removed; restore brings it back unchanged.
  const removed = await post(call, "noor", `${PAGE}/experience/${experience.id}/remove`, []);
  assert.equal(removed.status, 303);
  assert.equal(removed.headers.get("location"), `${PAGE}?removed=experience#experience`);
  const after = await call("noor", `${PAGE}?removed=experience`);
  assert.ok(after.text.includes(`<p class="form-message" role="status">Removed. You can restore it below.</p><p class="empty-records">No experience added yet.</p>`));
  assert.ok(after.text.includes(`<h2 id="removed-title">Recently removed</h2><ul class="record-list"><li><div><strong>${ESC(`Cashier & <lead> ${TAG}`)} at Sultan Center</strong><small>Experience</small></div><form method="post" action="${PAGE}/experience/${experience.id}/restore">`));
  assert.ok((await call("noor", `${PAGE}/experience/${experience.id}`)).text.includes(`<dt>State</dt><dd>Removed</dd>`));
  const restored = await post(call, "noor", `${PAGE}/experience/${experience.id}/restore`, []);
  assert.equal(restored.headers.get("location"), `${PAGE}?restored=experience#experience`);
  b = await background(call, "noor");
  assert.deepEqual([b.experience.map(r => [r.id, r.fields]), b.removed], [[[experience.id, experience.fields]], []], "the same record is back, unchanged");
  assert.deepEqual((await stored("noor")).audit.slice(4), ["profile_record.remove", "profile_record.restore"]);

  // Fifty links at most: the fifty-first is refused with the limit.
  for (let i = 1; i < 50; i++) assert.equal((await call("noor", `${JSON_PATH}/link`, { method: "POST", json: { title: `Link ${i}`, url: `https://example.invalid/${i}` }, accept: "application/json" })).status, 201);
  const over = await post(call, "noor", `${PAGE}/link`, [["title", "One more"], ["url", "https://example.invalid/more"]]);
  assert.equal(over.status, 409);
  assert.ok(over.text.includes("You’ve reached the limit of 50 entries here. Remove one first."));
  assert.equal((await background(call, "noor")).link.length, 50);
});

test("BACKGROUND_ACCEPT_DENIED records are only ever the session's own, writes come only from this site's form, and a refused request writes nothing", async (t) => {
  const call = await gateway(t);
  const mine = await call("noor", `${JSON_PATH}/skill`, { method: "POST", json: { name: `Typing ${TAG}` }, accept: "application/json" });
  assert.equal(mine.status, 201);
  const id = (JSON.parse(mine.text) as Rec).id;
  const noor = await stored("noor"), sara = await stored("sara");

  // Signed out and an unknown session: the same sign-in page, byte for byte, for the page, a record and a write; the
  // JSON answers unauthorized.
  const out = await call(null, PAGE);
  assert.equal(out.status, 401);
  assert.ok(out.text.includes("<h1>Let’s get you signed in.</h1><p>Sign in to add your education and experience.</p>"));
  for (const persona of [null, "unknown"] as const) {
    for (const [method, path, form] of [["GET", PAGE, undefined], ["GET", `${PAGE}/skill/${id}`, undefined], ["POST", `${PAGE}/skill`, [["name", "Hacking"]]], ["POST", `${PAGE}/skill/${id}/remove`, []]] as const) {
      const res = await call(persona, path, { method, ...(form ? { form: form.map(([k, v]): [string, string] => [k, v]) } : {}) });
      assert.deepEqual([res.status, res.text], [401, out.text], `${persona ?? "signed out"} ${method} ${path}`);
    }
    const res = await call(persona, JSON_PATH, { accept: "application/json" });
    assert.deepEqual([res.status, JSON.parse(res.text)], [401, { error: "unauthorized" }]);
  }

  // Another person sees, removes or changes nothing of Noor's: the same not found as an id that does not exist.
  const missing = await call("sara", `${PAGE}/skill/${randomUUID()}`);
  assert.equal(missing.status, 404);
  assert.ok(missing.text.includes("<h1>We couldn’t complete that request.</h1><p>Nothing was changed. Go back and try again.</p>"));
  for (const [method, path] of [["GET", `${PAGE}/skill/${id}`], ["POST", `${PAGE}/skill/${id}/remove`], ["GET", `${PAGE}/skill/not-an-id`], ["GET", `${PAGE}/salary/${id}`]] as const) {
    const res = await call("sara", path, { method, ...(method === "POST" ? { form: [] } : {}) });
    assert.deepEqual([res.status, res.text], [404, missing.text], `Sara ${method} ${path}`);
  }
  for (const [method, path, json] of [["PATCH", `${JSON_PATH}/skill/${id}`, { name: "Taken" }], ["POST", `${JSON_PATH}/skill/${id}/remove`, {}]] as const) {
    const res = await call("sara", path, { method, json, accept: "application/json" });
    assert.deepEqual([res.status, JSON.parse(res.text)], [404, { error: "not_found" }], `Sara ${method} ${path}`);
  }
  assert.deepEqual((await background(call, "sara")).skill, [], "Sara's own list has none of Noor's");

  // Writes only from this site: another Origin, no Origin, or this Origin marked cross-site, in HTML and JSON.
  const denied = await post(call, "noor", `${PAGE}/skill`, [["name", "Hacking"]], { origin: "https://elsewhere.test.invalid", site: "same-origin" });
  assert.equal(denied.status, 403);
  assert.ok(denied.text.includes("<p>Nothing was changed. Go back and try again.</p>"));
  for (const options of [{ origin: null, site: "same-origin" as const }, { site: "cross-site" as const }]) {
    const res = await post(call, "noor", `${PAGE}/skill/${id}/remove`, [], options);
    assert.deepEqual([res.status, res.text], [403, denied.text], JSON.stringify(options));
  }
  for (const options of [{ origin: "https://elsewhere.test.invalid", site: "same-origin" as const }, { site: "cross-site" as const }]) {
    const res = await call("noor", `${JSON_PATH}/skill`, { method: "POST", json: { name: "Hacking" }, accept: "application/json", ...options });
    assert.deepEqual([res.status, JSON.parse(res.text)], [403, { error: "forbidden" }]);
  }

  // A form that is not exactly the page's: an owner field, a repeated field, a body on remove, or JSON on the page.
  for (const [path, body] of [[`${PAGE}/skill`, "name=Hacking&ownerId=x"], [`${PAGE}/skill`, "name=Hacking&name=Other"], [`${PAGE}/skill/${id}/remove`, "reason=x"]] as const) {
    const res = await call("noor", path, { method: "POST", raw: body });
    assert.equal(res.status, 303, `${path} ${body}`);
    assert.equal(res.headers.get("location"), `${PAGE}?error=invalid_profile_record&on=skill#skill`);
  }
  const asJson = await call("noor", `${PAGE}/skill`, { method: "POST", json: { name: "Hacking" } });
  assert.equal(asJson.headers.get("location"), `${PAGE}?error=invalid_profile_record&on=skill#skill`);
  const owner = await call("noor", `${JSON_PATH}/skill`, { method: "POST", json: { name: "Hacking", ownerId: who.sara }, accept: "application/json" });
  assert.deepEqual([owner.status, JSON.parse(owner.text)], [400, { error: "invalid_profile_record" }]);

  assert.deepEqual(await stored("noor"), noor, "nothing more was written for Noor");
  assert.deepEqual(await stored("sara"), sara, "nothing was written for Sara");
});
