import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import type pg from "pg";
import { createOrganization, createPrincipal } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row A3 (SHU-162, O4): company contacts and switching between companies. It
// is not release verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway (createGatewayServer over createRuntimeLoginFromEnv, cookie sessions in login_sessions) runs over a
// migrated PostgreSQL fixture. A company owner adds, edits and removes extra contacts (name, role title, phone numbers,
// email addresses) that never get access; the company's recruiters read them; nobody else sees them. A person with roles
// in two companies switches between them from the workspace header, and only to a workspace they hold. Refused and
// denied requests write nothing.
//
// The suite runs in a database of its own (helpers/isolated-import-database): created on the DATABASE_URL server,
// proven new and empty, migrated, used by every fixture write, the login store and the gateway, and dropped afterwards.
// Nothing outside that database is read or written, and teardown drops only it, after closing every pool.

const URL = process.env.DATABASE_URL ?? "";
const ROOT = "root";
const ORIGIN = "https://studenthub.test.invalid";
const TAG = `a3acc-${randomUUID().slice(0, 8)}`;
const WRITE_TABLES = ["company_contacts", "company_contact_channels", "grants", "principals", "access_grant_events"] as const;

type Persona = "owner" | "recruiter" | "switcher" | "caller" | "otherOwner" | "unknown";
let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined;
let pool: pg.Pool, authz: PostgresAuthzStore, logins: PostgresLoginStore | undefined;
const who = {} as Record<Exclude<Persona, "unknown">, string>;
const sessions = {} as Record<Persona, string>;
const org = {} as Record<"acme" | "beta" | "gamma", string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);
const orgName = (key: keyof typeof org) => `${key[0]!.toUpperCase()}${key.slice(1)} ${TAG}`;

async function principal(prefix: string): Promise<string> {
  const id = `${TAG}-${prefix.toLowerCase()}-${randomUUID()}`;
  await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: `Person ${prefix} ${TAG}`, email: `${id}@example.invalid` }));
  return id;
}

/** Row count and an order-independent hash of every table a contact change could write, and of who holds access. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const table of WRITE_TABLES) {
    const { rows: [row] } = await pool.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM ${table} t`);
    out[table] = `${row!.n}:${row!.h ?? "-"}`;
  }
  return out;
}
const contactRows = async (orgId: string) => (await pool.query<{ id: string; name: string; role_title: string | null; removed: boolean }>(
  "SELECT id, name, role_title, removed_at IS NOT NULL AS removed FROM company_contacts WHERE org_id = $1 ORDER BY created_at", [orgId])).rows;
const held = async (principalId: string) => (await pool.query<{ org_id: string; role: string; scope: string }>(
  "SELECT org_id, role, scope FROM grants WHERE principal_id = $1 ORDER BY org_id, role", [principalId])).rows;

before(async () => {
  if (!URL) throw Error("DATABASE_URL is required to run the db suite");
  // The drop is registered the moment the database exists, before anything else can fail.
  db = await isolatedImportDatabase(URL, "a3", (drop) => { dropDb = drop; }, "access_acceptance_");
  pool = db.pool;
  authz = new PostgresAuthzStore(pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  assert.equal((await pool.query("SELECT 1 FROM grants")).rowCount, 0, "the suite's own database starts with no grant");
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  for (const key of ["acme", "beta", "gamma"] as const) {
    org[key] = `${TAG}-${key}-${randomUUID()}`;
    await authz.upsertOrganization(createOrganization({ id: org[key], name: orgName(key), parentOrgId: ROOT }));
  }
  for (const key of ["owner", "recruiter", "switcher", "caller", "otherOwner"] as const) who[key] = await principal(key);
  await authz.grantMany(who.owner, [{ orgId: org.acme, role: "org-owner", scope: "self" }]);
  await authz.grantMany(who.recruiter, [{ orgId: org.acme, role: "recruiter", scope: "self" }]);
  // Roles in two companies: owner of Acme, recruiter at Beta.
  await authz.grantMany(who.switcher, [{ orgId: org.acme, role: "org-owner", scope: "self" }, { orgId: org.beta, role: "recruiter", scope: "self" }]);
  await authz.grantMany(who.otherOwner, [{ orgId: org.gamma, role: "org-owner", scope: "self" }]);
  for (const key of Object.keys(who) as (keyof typeof who)[]) { sessions[key] = token(); await logins.sessions.put({ id: sessions[key], personId: who[key] }); }
  sessions.unknown = token();
});
after(async () => {
  // Close the login store's pool, then drop the suite's own database (which ends its pool), even if the first step fails.
  try { await logins?.close?.(); } finally { await dropDb?.(); }
});

async function gateway(t: TestContext) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_URL: db!.own(db!.url), OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize",
    OIDC_TOKEN_URL: "https://identity.test.invalid/token", OIDC_JWKS_URL: "https://identity.test.invalid/jwks",
    LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`,
  };
  const saved = process.env.OPERATOR_READER_PAGES;
  delete process.env.OPERATOR_READER_PAGES;
  let runtime;
  try { runtime = createRuntimeLoginFromEnv(env)!; } finally { if (saved !== undefined) process.env.OPERATOR_READER_PAGES = saved; }
  const server = createGatewayServer(undefined, undefined, undefined, runtime.application);
  t.after(async () => { try { server.closeAllConnections(); server.close(); } finally { await runtime.close(); } });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  return (path: string, persona: Persona | null, body?: Record<string, string>, origin = ORIGIN) => fetch(base + path, {
    method: body ? "POST" : "GET", redirect: "manual",
    headers: { accept: "text/html", ...(persona ? { cookie: `__Host-studenthub_session=${sessions[persona]}` } : {}), origin,
      "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site", "content-type": "application/x-www-form-urlencoded" },
    ...(body ? { body: new URLSearchParams(body).toString() } : {}),
  });
}
type Call = Awaited<ReturnType<typeof gateway>>;

const contacts = (orgId: string, rest = "") => `/workspace/companies/${encodeURIComponent(orgId)}/contacts${rest}`;
const workspace = (orgId: string, role: string) => `/workspace?${new URLSearchParams({ org_id: orgId, role })}`;
const contactForm = (name: string, roleTitle: string) => ({ name, roleTitle, phone0: "+96522223333", phoneLabel0: "Office", email0: "sara.ali@acme.example", emailLabel0: "" });
async function signedOut(call: Call, path: string, body?: Record<string, string>): Promise<string> {
  const res = await call(path, null, body);
  assert.equal(res.status, 404);
  return res.text();
}
/** Adds a contact as the owner and returns its id. */
async function addContact(call: Call, orgId: string, name: string, roleTitle: string): Promise<string> {
  const res = await call(contacts(orgId), "owner", contactForm(name, roleTitle));
  assert.equal(res.status, 303, `the owner adds ${name}`);
  const row = (await contactRows(orgId)).find((contact) => contact.name === name);
  assert.ok(row, `${name} is stored`);
  return row.id;
}

test("A3_ACCEPT_CONTACTS an owner adds, edits and removes a contact who never gets access; the company's recruiter only reads", async (t) => {
  const call = await gateway(t);
  const empty = await call(contacts(org.acme), "owner");
  assert.equal(empty.status, 200, "the owner opens the contacts page");
  const emptyHtml = await empty.text();
  assert.ok(emptyHtml.includes("No contacts yet."), "no contacts at first");
  assert.ok(emptyHtml.includes("<h2>Add a contact</h2>"), "owner: the add form is offered");
  const people = (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM principals")).rows[0]!.n;
  const grants = (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM grants")).rows[0]!.n;

  const add = await call(contacts(org.acme), "owner", contactForm("Sara Ali", "HR manager"));
  assert.equal(add.status, 303, "add: status");
  assert.equal(add.headers.get("location"), contacts(org.acme), "add: back to the contacts");
  const [row] = await contactRows(org.acme);
  assert.deepEqual(row && { name: row.name, role_title: row.role_title, removed: row.removed }, { name: "Sara Ali", role_title: "HR manager", removed: false }, "add: one live contact");
  assert.equal((await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM principals")).rows[0]!.n, people, "a contact is not a person who can sign in");
  assert.equal((await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM grants")).rows[0]!.n, grants, "a contact gets no access");
  const list = await (await call(contacts(org.acme), "owner")).text();
  assert.ok(list.includes("<caption>Contacts (no access to StudentHub)</caption>"), "the list says contacts have no access");
  assert.ok(list.includes('<th scope="row">Sara Ali</th><td>HR manager</td><td>+96522223333 <span class="field-meta">Office</span></td><td>sara.ali@acme.example</td>'), "the list shows the contact");
  const one = await call(contacts(org.acme, `/${row!.id}`), "owner");
  assert.equal(one.status, 200, "the owner opens the contact");

  const editForm = await call(contacts(org.acme, `/${row!.id}/edit`), "owner");
  assert.equal(editForm.status, 200, "the owner opens the edit form");
  assert.ok((await editForm.text()).includes('value="HR manager"'), "the edit form holds the current values");
  const edit = await call(contacts(org.acme, `/${row!.id}`), "owner", contactForm("Sara Ali", "Head of HR"));
  assert.equal(edit.status, 303, "edit: status");
  assert.equal((await contactRows(org.acme))[0]!.role_title, "Head of HR", "edit: the role title changed");

  // The company's recruiter reads the contacts and is offered no change.
  const read = await call(contacts(org.acme), "recruiter");
  assert.equal(read.status, 200, "recruiter: reads the contacts");
  const readHtml = await read.text();
  assert.ok(readHtml.includes('<th scope="row">Sara Ali</th><td>Head of HR</td>'), "recruiter: sees the contact");
  assert.ok(!readHtml.includes("<h2>Add a contact</h2>"), "recruiter: no add form");
  assert.ok(!readHtml.includes("/edit"), "recruiter: no edit link");
  const before = await snapshot();
  for (const [path, body] of [
    [contacts(org.acme, `/${row!.id}/edit`), undefined],
    [contacts(org.acme), contactForm("Omar Recruiter", "Recruiter")],
    [contacts(org.acme, `/${row!.id}`), contactForm("Sara Ali", "Changed by a recruiter")],
    [contacts(org.acme, `/${row!.id}/remove`), {}],
  ] as [string, Record<string, string> | undefined][]) {
    const expected = await signedOut(call, path, body);
    const res = await call(path, "recruiter", body);
    assert.equal(res.status, 404, `recruiter: ${body ? "POST" : "GET"} ${path} status`);
    assert.equal(await res.text(), expected, "recruiter: the same bytes as signed out");
  }
  assert.deepEqual(await snapshot(), before, "the recruiter's attempts write nothing");

  const remove = await call(contacts(org.acme, `/${row!.id}/remove`), "owner", {});
  assert.equal(remove.status, 303, "remove: status");
  assert.ok((await (await call(contacts(org.acme), "owner")).text()).includes("No contacts yet."), "remove: no longer listed");
  assert.equal((await contactRows(org.acme))[0]!.removed, true, "remove: the row is kept, marked removed");
  const gone = await call(contacts(org.acme, `/${row!.id}`), "owner");
  assert.equal(gone.status, 404, "remove: the contact no longer opens");
  assert.ok((await gone.text()).includes("This contact was removed or doesn’t exist."));
});

test("A3_ACCEPT_SWITCH a person with roles in two companies switches between them, and only to a workspace they hold", async (t) => {
  const call = await gateway(t);
  const chooser = await call("/workspace", "switcher");
  assert.equal(chooser.status, 200, "the workspace chooser opens");
  const chooserHtml = await chooser.text();
  for (const [key, role, name] of [["acme", "org-owner", "Organization owner"], ["beta", "recruiter", "Recruiter"]] as const)
    assert.ok(chooserHtml.includes(`href="${workspace(org[key], role).replaceAll("&", "&amp;")}"><span>${orgName(key)}</span><strong>${name}</strong>`), `the chooser lists ${key} as ${name}`);
  assert.ok(!chooserHtml.includes(orgName("gamma")), "a company without a role is not listed");

  const acme = await call(workspace(org.acme, "org-owner"), "switcher");
  assert.equal(acme.status, 200, "switch: Acme opens");
  const acmeHtml = await acme.text();
  assert.ok(acmeHtml.includes(`<strong>${orgName("acme")} · Organization owner</strong><p>This workspace is selected.`), "switch: Acme is selected");
  const toBeta = `<a class="context-switch" href="${workspace(org.beta, "recruiter").replaceAll("&", "&amp;")}">${orgName("beta")} · Recruiter</a>`;
  assert.ok(acmeHtml.includes(toBeta), "switch: the header offers the other workspace");
  const beta = await call(workspace(org.beta, "recruiter"), "switcher");
  assert.equal(beta.status, 200, "switch: Beta opens");
  assert.ok((await beta.text()).includes(`<strong>${orgName("beta")} · Recruiter</strong><p>This workspace is selected.`), "switch: Beta is selected");

  for (const [orgId, role, what] of [[org.beta, "org-owner", "a role not held at a held company"], [org.gamma, "org-owner", "a company without a role"]] as const) {
    const res = await call(workspace(orgId, role), "switcher");
    assert.equal(res.status, 403, `refused: ${what} status`);
    const html = await res.text();
    assert.ok(html.includes("This workspace isn’t available."), `refused: ${what} text`);
    assert.ok(!html.includes(orgName("gamma")), `refused: ${what} names no other company`);
  }
  // A role that ends is gone from the switcher on the next request.
  await authz.revokeMany(who.switcher, [{ orgId: org.beta, role: "recruiter" }] as never);
  assert.equal((await call(workspace(org.beta, "recruiter"), "switcher")).status, 403, "revoked: Beta no longer opens");
  const after = await (await call(workspace(org.acme, "org-owner"), "switcher")).text();
  assert.ok(!after.includes(orgName("beta")), "revoked: Beta is no longer offered");
  assert.deepEqual(await held(who.switcher), [{ org_id: org.acme, role: "org-owner", scope: "self" }], "revoked: only Acme remains");
});

test("A3_ACCEPT_DENIED a zero-grant caller, another company's owner and an unknown session get the signed-out 404; a cross-site add writes nothing", async (t) => {
  const call = await gateway(t);
  // A fresh signed-in caller with no grant, separate from every target.
  assert.deepEqual(await held(who.caller), [], "starting state: the caller holds no role");
  const target = await addContact(call, org.acme, `Target ${TAG}`, "Finance lead");
  const before = await snapshot();
  const paths: [string, Record<string, string> | undefined][] = [
    [contacts(org.acme), undefined],
    [contacts(org.acme, `/${target}`), undefined],
    [contacts(org.acme, `/${target}/edit`), undefined],
    [contacts(org.acme), contactForm("Intruder", "None")],
    [contacts(org.acme, `/${target}`), contactForm("Intruder", "None")],
    [contacts(org.acme, `/${target}/remove`), {}],
  ];
  for (const persona of ["caller", "otherOwner", "unknown"] as const) {
    for (const [path, body] of paths) {
      const expected = await signedOut(call, path, body);
      const res = await call(path, persona, body);
      assert.equal(res.status, 404, `denied: ${persona} ${body ? "POST" : "GET"} ${path} status`);
      assert.equal(await res.text(), expected, `${persona}: the same bytes as signed out`);
    }
  }
  const cross = await call(contacts(org.acme), "owner", contactForm("Cross Site", "None"), "https://elsewhere.test.invalid");
  assert.equal(cross.status, 400, "cross-site add status");
  const crossRemove = await call(contacts(org.acme, `/${target}/remove`), "owner", {}, "https://elsewhere.test.invalid");
  assert.equal(crossRemove.status, 400, "cross-site remove status");
  assert.deepEqual(await snapshot(), before, "denied and cross-site requests write nothing");
  assert.equal((await contactRows(org.acme)).find((row) => row.id === target)?.removed, false, "the target contact is still live");
});
