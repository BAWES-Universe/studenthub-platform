import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore, safeWritePrincipalRef } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row C-02, a person's safe self edits (/profile/edit/<field>, its save and
// the confirmation on /profile). It is not release verification: the row stays "built" until the separate release
// check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv with SAFE_WRITE_SIGNING_KEY, cookie sessions in
// login_sessions) runs over a synthetic PostgreSQL fixture. A person opens the edit form, posts it back with the form's
// own signed token, follows the redirect to their profile and sees the confirmation. Every save is checked against
// person_profiles and the profile.safe_write audit rows; every refusal is checked to write nothing.

const BASE_URL = process.env.DATABASE_URL ?? "";
/** This run's own database (helpers/isolated-import-database), set in before(); every connection uses only it. */
let URL = "";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const KEY = Buffer.alloc(32, 23).toString("base64");
const TAG = `editacc-${randomUUID().slice(0, 8)}`;
// Names take letters only, so the run's word is the tag spelled in letters.
const WORD = `W${TAG.slice(8).replace(/[0-9]/g, d => "ghijklmnop"[Number(d)]!)}`;
const SIGN_IN = "Sign in again to continue safely.", VERIFY = "We could not verify this request. Reopen the form and try again.";

// Dana is used only by SELFEDIT_ACCEPT_DENIED, so that journey starts from its own fresh fixture whether it runs alone or
// after SELFEDIT_ACCEPT_NORMAL.
type Persona = "noor" | "sara" | "dana" | "unknown";
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore;
const who = {} as Record<Exclude<Persona, "unknown">, string>;
const sessions = {} as Record<Persona, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  // The suite runs in a database of its own on the DATABASE_URL server. The drop is registered the moment it exists,
  // before anything else can fail; the helper proves the pool reaches that new, empty database before it migrates, and
  // every fixture write, the login store and the gateway use only its exact URL.
  db = await isolatedImportDatabase(BASE_URL, "c02", (drop) => { dropDb = drop; }, "selfedit_acceptance_");
  pool = db.pool;
  URL = db.own(db.url);
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(URL) });
  if (!(await pool.query("SELECT 1 FROM organizations WHERE id = $1", [ROOT])).rowCount) await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  for (const key of ["noor", "sara", "dana"] as const) {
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
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`, SAFE_WRITE_SIGNING_KEY: KEY,
  };
  const runtime = createRuntimeLoginFromEnv(env)!;
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  t.after(async () => { server.closeAllConnections(); server.close(); await runtime.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  // Origin and Sec-Fetch-Site are set independently, so each refusal is pinned to one condition.
  return async (persona: Persona | null, path: string, { method = "GET", body, raw, origin = ORIGIN as string | null, site, contentType = "application/x-www-form-urlencoded", cookie = "" }:
    { method?: string; body?: [string, string][]; raw?: string; origin?: string | null; site?: "same-origin" | "cross-site"; contentType?: string; cookie?: string } = {}) => {
    const cookies = [...(persona ? [`__Host-studenthub_session=${sessions[persona]}`] : []), ...(cookie ? [cookie] : [])].join("; ");
    const hasBody = method !== "GET" && method !== "HEAD";
    const res = await fetch(base + path, { method, redirect: "manual",
      headers: { accept: "text/html", ...(cookies ? { cookie: cookies } : {}), ...(origin ? { origin } : {}),
        "sec-fetch-site": site ?? (origin !== null && origin !== ORIGIN ? "cross-site" : "same-origin"), ...(hasBody ? { "content-type": contentType } : {}) },
      ...(hasBody ? { body: raw ?? new URLSearchParams(body ?? []).toString() } : {}) });
    return { status: res.status, headers: res.headers, text: await res.text() };
  };
}
type Call = Awaited<ReturnType<typeof gateway>>;
type Answer = Awaited<ReturnType<Call>>;
const unescape = (v: string) => v.replace(/&(quot|amp|lt|gt|#39);/g, (_, e: string) => ({ quot: '"', amp: "&", lt: "<", gt: ">", "#39": "'" })[e]!);
const esc = (v: string) => v.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
/** The signed token the edit form carries. */
function formToken(page: Answer): string {
  const found = /<input type="hidden" name="token" value="([^"]+)">/.exec(page.text)?.[1];
  assert.ok(found, "the form carries a token");
  return unescape(found);
}
async function open(call: Call, persona: Persona, field: string): Promise<{ page: Answer; token: string }> {
  const page = await call(persona, `/profile/edit/${field}`);
  assert.equal(page.status, 200, `${persona} opens the ${field} form`);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.ok(page.text.includes(`<form class="p-stack" id="profile-edit-form" method="post" action="/profile/edit/${field}/save">`));
  return { page, token: formToken(page) };
}
const save = (call: Call, persona: Persona | null, field: string, form: [string, string][], options: Omit<Parameters<Call>[2] & {}, "method" | "body"> = {}) =>
  call(persona, `/profile/edit/${field}/save`, { method: "POST", body: form, ...options });
/** What a person's profile row and safe-write audit hold now. */
async function stored(persona: Exclude<Persona, "unknown">) {
  const row = (await pool.query("SELECT display_name, gender, birth_date::text AS birth_date, phone, objective, introduction FROM person_profiles WHERE principal_id = $1", [who[persona]])).rows[0] ?? null;
  const audits = (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM authorization_mutation_audit WHERE target_principal_ref = $1 AND operation = 'profile.safe_write'", [safeWritePrincipalRef(who[persona])])).rows[0]!.n;
  return { row, audits };
}
const unavailable = (answer: Answer, status: number, text: string) => {
  assert.equal(answer.status, status, text);
  assert.ok(answer.text.includes(`<p>${esc(text)}</p>`), `${text}: ${answer.text.slice(0, 600)}`);
};

test("SELFEDIT_ACCEPT_NORMAL a person opens a field, saves it with the form's token, lands on a confirmed profile, and a refused or stale save writes nothing", async (t) => {
  const call = await gateway(t);
  const name = `Noor ${WORD}`;

  // Open the name form and save it: a redirect to the field on the profile, with a confirmation cookie for /profile only.
  const first = await open(call, "noor", "displayName");
  const saved = await save(call, "noor", "displayName", [["token", first.token], ["value", name]]);
  assert.equal(saved.status, 303);
  assert.equal(saved.headers.get("location"), "/profile#field-displayName");
  assert.equal(saved.headers.get("cache-control"), "no-store");
  assert.equal(saved.headers.get("referrer-policy"), "no-referrer");
  const notice = saved.headers.get("set-cookie") ?? "";
  assert.match(notice, /^studenthub_profile_notice=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}; Max-Age=120; Path=\/profile; HttpOnly; SameSite=Strict; Secure$/);
  assert.deepEqual((await stored("noor")), { row: { display_name: name, gender: null, birth_date: null, phone: null, objective: null, introduction: null }, audits: 1 });

  // Following the redirect: the profile confirms the save once, shows the new name, and clears the cookie.
  const pair = notice.split(";")[0]!;
  const profile = await call("noor", "/profile", { cookie: pair });
  assert.equal(profile.status, 200);
  assert.ok(profile.text.includes(`<h2 id="profile-notice-heading">Save confirmed</h2><p><bdi class="p-value" dir="auto">A profile change was saved. Your current profile is shown below.</bdi></p>`));
  assert.ok(profile.text.includes(name), "the profile shows the new name");
  assert.match(profile.headers.get("set-cookie") ?? "", /^studenthub_profile_notice=; Max-Age=0; Path=\/profile; HttpOnly; SameSite=Strict; Secure$/);
  assert.ok(!(await call("noor", "/profile")).text.includes("profile-notice-heading"), "without the cookie there is no confirmation");

  // The same form posted again with the same value is the same save, not a second one.
  const again = await save(call, "noor", "displayName", [["token", first.token], ["value", name]]);
  assert.equal(again.status, 303);
  assert.equal((await stored("noor")).audits, 1, "a replay writes nothing more");

  // A value the rules refuse comes back on the form with the reason, and nothing is written.
  const second = await open(call, "noor", "displayName");
  assert.ok(second.page.text.includes(`value="${name}"`), "the form shows the saved name");
  const refused = await save(call, "noor", "displayName", [["token", second.token], ["value", "Noor"]]);
  assert.equal(refused.status, 400);
  assert.ok(refused.text.includes("Use at least two letter-based name parts with single spaces; check punctuation."));
  assert.ok(refused.text.includes(`action="/profile/edit/displayName/save"`), "the form is offered again");
  for (const [field, value, reason] of [["birthDate", "2999-01-01", "Birth date cannot be in the future."], ["birthDate", "1990-02-30", "Enter a valid calendar date."], ["gender", "Male", "Choose one of the available options."]] as const) {
    const form = await open(call, "noor", field);
    const res = await save(call, "noor", field, [["token", form.token], ["value", value]]);
    assert.equal(res.status, 400, `${field} ${value}`);
    assert.ok(res.text.includes(esc(reason)), `${field} ${value}: ${reason}`);
  }
  // A radio form posted with nothing chosen asks for a choice.
  const radio = await open(call, "noor", "gender");
  const none = await save(call, "noor", "gender", [["token", radio.token]]);
  assert.equal(none.status, 400);
  assert.ok(none.text.includes("Choose one of the available options."));
  assert.deepEqual(await stored("noor"), { row: { display_name: name, gender: null, birth_date: null, phone: null, objective: null, introduction: null }, audits: 1 }, "no refused value was written");

  // Choices and dates save too.
  const female = await save(call, "noor", "gender", [["token", (await open(call, "noor", "gender")).token], ["value", "female"]]);
  assert.equal(female.status, 303);
  const born = await save(call, "noor", "birthDate", [["token", (await open(call, "noor", "birthDate")).token], ["value", "1999-04-30"]]);
  assert.equal(born.status, 303);
  assert.deepEqual(await stored("noor"), { row: { display_name: name, gender: "female", birth_date: "1999-04-30", phone: null, objective: null, introduction: null }, audits: 3 });

  // Two forms open at once: the second save finds the value changed, keeps the first, and shows both.
  const a = await open(call, "noor", "displayName"), b = await open(call, "noor", "displayName");
  assert.equal((await save(call, "noor", "displayName", [["token", a.token], ["value", `Noor Alpha ${WORD}`]])).status, 303);
  const stale = await save(call, "noor", "displayName", [["token", b.token], ["value", `Noor Beta ${WORD}`]]);
  assert.equal(stale.status, 409);
  assert.ok(stale.text.includes("This value changed since you opened the form. Review the current value and your draft before saving."));
  assert.ok(stale.text.includes(`Current value: <bdi dir="auto">Noor Alpha ${WORD}</bdi>`), "the current value is shown");
  assert.ok(stale.text.includes(`value="Noor Beta ${WORD}"`), "the draft is kept on the new form");
  // A spent token with a different value is a different change, never a second write.
  const different = await save(call, "noor", "displayName", [["token", a.token], ["value", `Noor Gamma ${WORD}`]]);
  assert.equal(different.status, 409);
  assert.ok(different.text.includes("This save attempt contains a different change. Review your draft before saving again."));
  assert.deepEqual(await stored("noor"), { row: { display_name: `Noor Alpha ${WORD}`, gender: "female", birth_date: "1999-04-30", phone: null, objective: null, introduction: null }, audits: 4 });

  // A phone number belongs to one person: a second person is told only that it is not available.
  const phone = `+9655${String(Math.floor(Math.random() * 1e7)).padStart(7, "0")}`;
  assert.equal((await save(call, "noor", "phone", [["token", (await open(call, "noor", "phone")).token], ["value", phone]])).status, 303);
  const taken = await save(call, "sara", "phone", [["token", (await open(call, "sara", "phone")).token], ["value", phone]]);
  assert.equal(taken.status, 400);
  assert.ok(taken.text.includes("This contact value is not available."));
  assert.equal((await stored("sara")).audits, 0, "the refused phone wrote nothing");
});

test("SELFEDIT_ACCEPT_DENIED a save needs the person's own live session, their own token for that field and this site's form; nothing else writes", async (t) => {
  const call = await gateway(t);
  const dana = await open(call, "dana", "objective"), sara = await stored("sara");
  assert.deepEqual(await stored("dana"), { row: null, audits: 0 }, "Dana starts with no profile row and no save");
  const form: [string, string][] = [["token", dana.token], ["value", "Learn"]];

  // Signed out and an unknown session: the same sign-in page, byte for byte, for the form and the save.
  const out = await call(null, "/profile/edit/objective");
  unavailable(out, 401, SIGN_IN);
  assert.equal((await call("unknown", "/profile/edit/objective")).text, out.text);
  for (const persona of [null, "unknown"] as const) {
    const res = await save(call, persona, "objective", form);
    unavailable(res, 401, SIGN_IN);
    assert.equal(res.text, out.text);
  }

  // Another person posting Dana's token, or Dana's token on another field, is refused.
  unavailable(await save(call, "sara", "objective", form), 403, VERIFY);
  unavailable(await save(call, "dana", "intro", form), 403, VERIFY);
  // A token that is not exactly the form's own.
  const forged = JSON.stringify({ ...JSON.parse(dana.token) as Record<string, string>, mac: "A".repeat(43) });
  const res = await save(call, "dana", "objective", [["token", forged], ["value", "Learn"]]);
  unavailable(res, 401, SIGN_IN);
  unavailable(await save(call, "dana", "objective", [["token", "{}"], ["value", "Learn"]]), 403, VERIFY);

  // Only this site's form: another Origin, no Origin, a cross-site request, another body type, and a body that is not
  // exactly token and value.
  unavailable(await save(call, "dana", "objective", form, { origin: "https://elsewhere.test.invalid", site: "same-origin" }), 403, "We could not verify this request.");
  unavailable(await save(call, "dana", "objective", form, { origin: null, site: "same-origin" }), 403, "We could not verify this request.");
  unavailable(await save(call, "dana", "objective", form, { site: "cross-site" }), 403, "We could not verify this request.");
  unavailable(await save(call, "dana", "objective", form, { contentType: "application/json" }), 400, "Invalid request.");
  unavailable(await call("dana", "/profile/edit/objective/save", { method: "POST", raw: `${new URLSearchParams(form).toString()}&value=Again` }), 400, "Invalid request.");
  unavailable(await save(call, "dana", "objective", [...form, ["extra", "1"]]), 400, VERIFY);
  unavailable(await save(call, "dana", "objective", [["token", dana.token]]), 400, VERIFY);

  // Other methods and paths: only GET opens a form and only POST saves.
  for (const [method, path] of [["PUT", "/profile/edit/objective/save"], ["GET", "/profile/edit/objective/save"], ["POST", "/profile/edit/objective"], ["DELETE", "/profile/edit/objective"]] as const)
    unavailable(await call("dana", path, { method, body: form }), 404, "This page is not available.");
  assert.equal((await call("dana", "/profile/edit/salary")).status, 404, "a field that cannot be edited has no form");

  // A confirmation cookie that is forged, or that belongs to someone else's session, confirms nothing.
  const done = await save(call, "dana", "objective", [["token", (await open(call, "dana", "objective")).token], ["value", "Learn"]]);
  assert.equal(done.status, 303);
  const pair = (done.headers.get("set-cookie") ?? "").split(";")[0]!;
  const [cookieName, value] = pair.split("=") as [string, string];
  for (const [persona, cookie] of [["sara", pair], ["dana", `${cookieName}=${value.slice(0, -1)}${value.endsWith("A") ? "B" : "A"}`]] as const) {
    const page = await call(persona, "/profile", { cookie });
    assert.equal(page.status, 200);
    assert.ok(!page.text.includes("profile-notice-heading"), `${persona} sees no confirmation`);
  }
  assert.deepEqual(await stored("dana"), { row: { display_name: null, gender: null, birth_date: null, phone: null, objective: "Learn", introduction: null }, audits: 1 },
    "only Dana's own valid save wrote, and it set the objective and nothing else");
  assert.deepEqual(await stored("sara"), sara, "nothing was written for Sara");
});
