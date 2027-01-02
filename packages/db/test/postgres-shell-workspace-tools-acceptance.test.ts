import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import { createOrganization, createPrincipal, type GrantScope, type Role } from "@studenthub/contracts";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db";
import { createRuntimeCatalogueFromEnv } from "../../../apps/gateway/src/catalogue-runtime.js";
import { createGatewayServer } from "../../../apps/gateway/src/index.js";
import { createRuntimeLoginFromEnv } from "../../../apps/gateway/src/login-runtime.js";
import { isolatedImportDatabase, type IsolatedImportDatabase } from "./helpers/isolated-import-database.js";

// Synthetic acceptance evidence for release row U-01: the tools the home page (/workspace) links to. It is not release
// verification: the row stays "built" until the separate release check signs it off.
//
// The real gateway runs over a database of its own. Each person's home is read, and every tool on it is then opened with
// the same session and must answer 200, with work switched on, with it off, and with each served part of the gateway taken
// away in turn. The other way round, every tool some role is offered is opened by the people who are not offered it and
// must be refused, apart from the few listed in OPEN_BUT_NOT_LISTED with the reason.

const BASE_URL = process.env.DATABASE_URL ?? "", ORIGIN = "https://studenthub.test.invalid";
const ROOT = "root", COMPANY = "tools-company", BRANCH = "tools-branch";
/** Each person, their one grant and the workspace they open; no workspace means the list of workspaces. */
const PEOPLE = {
  nobody: [], candidate: [ROOT, "candidate", "self"], staff: [ROOT, "staff", "subtree"], admin: [ROOT, "admin", "subtree"], recruiter: [ROOT, "recruiter", "subtree"],
  finance: [ROOT, "finance", "subtree"], staffHereOnly: [ROOT, "staff", "self"], financeHereOnly: [ROOT, "finance", "self"], owner: [COMPANY, "org-owner", "self"],
  groupOwner: [COMPANY, "org-owner", "subtree"], companyRecruiter: [COMPANY, "recruiter", "self"], companyFinance: [COMPANY, "finance", "subtree"],
  companyStaff: [COMPANY, "staff", "self"], companyAdmin: [COMPANY, "admin", "self"],
} as const satisfies Record<string, readonly [] | readonly [string, Role, GrantScope]>;
type Person = keyof typeof PEOPLE;
const HOMES: readonly (readonly [Person, string | null])[] = [
  ["nobody", null], ["candidate", null], ["candidate", ROOT], ["staff", null], ["staff", ROOT], ["staff", COMPANY], ["admin", ROOT], ["admin", COMPANY], ["recruiter", ROOT],
  ["recruiter", COMPANY], ["finance", ROOT], ["finance", COMPANY], ["staffHereOnly", ROOT], ["financeHereOnly", ROOT], ["owner", COMPANY], ["groupOwner", BRANCH],
  ["companyRecruiter", COMPANY], ["companyFinance", COMPANY], ["companyFinance", BRANCH], ["companyStaff", COMPANY], ["companyAdmin", COMPANY],
];
/** What is shown with everything served. `Group: tool, tool` in page order. */
const OWN = ["Finding work: Invitations, My interviews", "My work: My placement, Track my hours, Hours history, My appeals", "Pay and records: My pay, Experience certificates, My ID card, My statistics"];
const CANDIDATE = ["Finding work: Jobs, Open positions, Invitations, My interviews", ...OWN.slice(1)];
const STAFF_COMPANY = ["Company: Company details, Stores, Contacts, Notes", "Hiring: Requests, Interviews", "People and hours: Candidates, Work review", "Pay: Contracts, Transfers, Statement"];
const OWNER = ["Company: Company details, Edit company details, Stores, Contacts", ...STAFF_COMPANY.slice(1)];
const COMPANY_FINANCE = ["Company: Contacts", "Pay: Contracts, Transfers, Statement"];
const EXPECTED: Readonly<Record<string, readonly string[]>> = {
  "nobody ": OWN, "candidate ": CANDIDATE, "candidate root": CANDIDATE, "staff ": OWN,
  "staff root": ["Hiring: All requests, Find people, Matches, Interviews, Jobs, Full-timers, Candidate evaluations", "Work and hours: Placements, Work logs, Appeals",
    "Reports and messages: Today’s operations, Statistics, Lists, Campaigns", "Records: Company sign-ups, ID cards, Reference data", "My work: My work day, My leave, My expenses"],
  "admin root": ["Hiring: All requests, Find people, Matches, Interviews, Jobs, Full-timers, Candidate evaluations", "Work and hours: Placements, Work logs, Appeals, Staff time, Stand-up",
    "Reports and messages: Today’s operations, Statistics, Revenue, Lists, Campaigns, Webhooks", "Records: Company sign-ups, ID cards, Reference data, Blocked addresses",
    "My work: My work day, My leave, My expenses"],
  "recruiter root": ["Hiring: Find people, Matches, Full-timers"],
  "finance root": ["Pay: Contracts, Transfers, Generate a transfer, Bank files, Bank result files, Settled", "Reports and messages: Revenue", "My work: My expenses"],
  "staffHereOnly root": ["Records: Reference data"], "financeHereOnly root": [],
  [`staff ${COMPANY}`]: STAFF_COMPANY, [`admin ${COMPANY}`]: STAFF_COMPANY, [`companyStaff ${COMPANY}`]: STAFF_COMPANY, [`companyAdmin ${COMPANY}`]: STAFF_COMPANY,
  [`recruiter ${COMPANY}`]: ["Company: Company details, Stores, Contacts", "Hiring: Requests", "People and hours: Candidates, Work review"],
  [`finance ${COMPANY}`]: ["Company: Contacts", "Pay: Contracts"],
  [`owner ${COMPANY}`]: OWNER, [`groupOwner ${BRANCH}`]: OWNER,
  [`companyRecruiter ${COMPANY}`]: ["Company: Company details, Stores, Contacts", "Hiring: Requests, Interviews", "People and hours: Candidates, Work review"],
  [`companyFinance ${COMPANY}`]: COMPANY_FINANCE, [`companyFinance ${BRANCH}`]: COMPANY_FINANCE,
};
/** Pages a person may open although their home does not offer them: personal pages answer everyone, and Placements shows a person only their own. */
const OPEN_BUT_NOT_LISTED = (href: string) => /^\/(recruit\/(invitations|my-interviews)|work\/(assignment|track|history|appeals|assignments)|pay|profile\/.*)$/.test(href);

let db: IsolatedImportDatabase | undefined, dropDb: (() => Promise<void>) | undefined, logins: PostgresLoginStore | undefined;
const sessions = {} as Record<Person, string>;
const token = () => (randomUUID() + randomUUID()).replaceAll("-", "").slice(0, 43);

before(async () => {
  if (!BASE_URL) throw Error("DATABASE_URL is required to run the db suite");
  db = await isolatedImportDatabase(BASE_URL, "tools", (drop) => { dropDb = drop; }, "tools_acceptance_");
  const authz = new PostgresAuthzStore(db.pool);
  logins = new PostgresLoginStore({ connectionString: db.own(db.url) });
  await authz.upsertOrganization(createOrganization({ id: ROOT, name: "StudentHub" }));
  await authz.upsertOrganization(createOrganization({ id: COMPANY, name: "Sample Cafe", parentOrgId: ROOT }));
  await authz.upsertOrganization(createOrganization({ id: BRANCH, name: "Sample Cafe Express", parentOrgId: COMPANY }));
  for (const [person, [orgId, role, scope]] of Object.entries(PEOPLE) as [Person, readonly [string?, Role?, GrantScope?]][]) {
    const id = `tools-${person}`;
    await authz.registerPrincipal(createPrincipal({ id, pbuuids: [], displayName: person, email: `${id}@example.invalid` }));
    if (orgId && role && scope) await authz.grantMany(id, [{ orgId, role, scope }]);
    sessions[person] = token(); await logins.sessions.put({ id: sessions[person], personId: id });
  }
});
after(async () => { try { await logins?.close?.(); } finally { await dropDb?.(); } });

/** The gateway over this run's database. `without` hides one part of it, as a deployment that does not serve it would. */
async function gateway(t: TestContext, { work = true, catalogue: serveCatalogue = true }: { work?: boolean; catalogue?: boolean } = {}) {
  const url = db!.own(db!.url), key = randomBytes(32).toString("base64");
  const runtime = createRuntimeLoginFromEnv({
    DATABASE_URL: url, OIDC_ISSUER: "https://identity.test.invalid/", OIDC_CLIENT_ID: "synthetic", OIDC_CLIENT_SECRET: "synthetic",
    OIDC_CALLBACK_URL: `${ORIGIN}/login/callback`, OIDC_AUTHORIZATION_URL: "https://identity.test.invalid/authorize", OIDC_TOKEN_URL: "https://identity.test.invalid/token",
    OIDC_JWKS_URL: "https://identity.test.invalid/jwks", LOGIN_ALLOWED_RETURN_URLS: `${ORIGIN}/profile`, SAFE_WRITE_SIGNING_KEY: key, ...(work ? { WORK_LANE_ENABLED: "true" } : {}),
  })!;
  t.after(() => runtime.close());
  const catalogue = serveCatalogue ? createRuntimeCatalogueFromEnv({ DATABASE_URL: url })! : undefined;
  if (catalogue) t.after(() => catalogue.close());
  const app = runtime.application;
  const listen = async (login: typeof app) => {
    const server = createGatewayServer(undefined, undefined, undefined, login, undefined, undefined, undefined, catalogue?.service);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address(); assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    return { stop: () => { server.closeAllConnections(); server.close(); },
      get: async (person: Person, path: string) => {
        const res = await fetch(base + path, { redirect: "manual", headers: { accept: "text/html", cookie: `__Host-studenthub_session=${sessions[person]}` } });
        return { status: res.status, text: await res.text() };
      } };
  };
  return { app, listen };
}
type Get = Awaited<ReturnType<Awaited<ReturnType<typeof gateway>>["listen"]>>["get"];

const text = (v: string) => v.replaceAll("&amp;", "&");
async function home(get: Get, person: Person, orgId: string | null) {
  const role = PEOPLE[person][1];
  const page = await get(person, orgId ? `/workspace?${new URLSearchParams({ org_id: orgId, role: role! })}` : "/workspace");
  assert.equal(page.status, 200, `${person} opens ${orgId ?? "the list"}`);
  assert.doesNotMatch(page.text, /as they become available|coming soon/i);
  const section = /<section class="tools".*?<\/section>/s.exec(page.text)?.[0] ?? "";
  const groups = [...section.matchAll(/<h3>([^<]*)<\/h3><ul>(.*?)<\/ul>/gs)].map(([, title, list]) => ({ title, tools: [...list!.matchAll(/<a href="([^"]*)">([^<]*)<\/a>/g)].map((m) => ({ href: text(m[1]!), label: m[2]! })) }));
  return { shown: groups.map((g) => `${g.title}: ${g.tools.map((tool) => tool.label).join(", ")}`), hrefs: groups.flatMap((g) => g.tools.map((tool) => tool.href)) };
}
/** Together these four homes hold every tool there is. */
const EVERY_TOOL = HOMES.filter(([person, orgId]) => orgId !== null && ["candidate", "admin", "finance", "owner"].includes(person));
async function everyToolOpens(get: Get, label: string, homes = HOMES) {
  for (const [person, orgId] of homes) for (const href of (await home(get, person, orgId)).hrefs)
    assert.equal((await get(person, href)).status, 200, `${label}: ${person} at ${orgId ?? "the list"} opens ${href}`);
}

test("TOOLS_ACCEPT_ROLES each role's home lists its own tools, each of them opens, and nobody is refused a page their home offers", async (t) => {
  const { app, listen } = await gateway(t), { get, stop } = await listen(app); t.after(stop);
  const offered = new Map<Person, Set<string>>(Object.keys(PEOPLE).map((p) => [p as Person, new Set<string>()]));
  for (const [person, orgId] of HOMES) {
    const { shown, hrefs } = await home(get, person, orgId);
    assert.deepEqual(shown, EXPECTED[`${person} ${orgId ?? ""}`], `${person} at ${orgId ?? "the list"}`);
    for (const href of hrefs) offered.get(person)!.add(href);
  }
  await everyToolOpens(get, "work on");
  // The other way round: a tool someone else is offered is refused to a person whose home leaves it out.
  const all = new Set([...offered.values()].flatMap((hrefs) => [...hrefs]));
  assert.ok(all.size > 45, `${all.size} tools`);
  const missing: string[] = [];
  for (const [person, hrefs] of offered) for (const href of all) {
    if (hrefs.has(href) || OPEN_BUT_NOT_LISTED(href)) continue;
    // Only workspaces read above count: groupOwner's own company page is not one of them.
    if (href.includes(COMPANY) && person === "groupOwner" || href.includes(BRANCH) && !["groupOwner", "companyFinance"].includes(person)) continue;
    if ((await get(person, href)).status === 200) missing.push(`${person} ${href}`);
  }
  assert.deepEqual(missing, [], "a page a person can open is on their home");
});

test("TOOLS_ACCEPT_OFF with work and the catalogue off, neither is listed and the rest still opens", async (t) => {
  const off = await gateway(t, { work: false, catalogue: false }), dark = await off.listen(off.app); t.after(dark.stop);
  await everyToolOpens(dark.get, "work and catalogue off");
  const owner = await home(dark.get, "owner", COMPANY), nobody = await home(dark.get, "nobody", null), staff = await home(dark.get, "staff", ROOT);
  assert.ok(!owner.shown.some((group) => /People and hours/.test(group)), "no hours tools for a company while work is off");
  assert.deepEqual(nobody.shown, [OWN[0], OWN[2]], "no hours tools for a person while work is off");
  assert.ok(![...staff.shown].some((group) => /Work and hours|My work|Reference data/.test(group)), "no hours or catalogue tools for staff");
});

test("TOOLS_ACCEPT_SERVED with each part of the gateway missing in turn, no home lists a tool that part would serve", async (t) => {
  const on = await gateway(t), served = Object.getOwnPropertyDescriptors(on.app) as Record<string, PropertyDescriptor>;
  // Without these three nobody has a home page at all, so there is nothing to list.
  const seen = async (homes: typeof HOMES) => new Set((await Promise.all(homes.map(([person, orgId]) => home(whole.get, person, orgId)))).flatMap((h) => h.hrefs.map((href) => href.replace(BRANCH, COMPANY))));
  const whole = await on.listen(on.app); t.after(whole.stop);
  assert.deepEqual([...await seen(EVERY_TOOL)].sort(), [...await seen(HOMES)].sort(), "the homes checked below hold every tool");
  const parts = Object.keys(served).filter((key) => !["navigation", "web", "profile"].includes(key) && served[key]!.value && typeof served[key]!.value === "object");
  assert.ok(parts.length > 25, `${parts.length} parts`);
  for (const part of parts) {
    const { [part]: _gone, ...rest } = served;
    const { get, stop } = await on.listen(Object.defineProperties(Object.create(Object.getPrototypeOf(on.app)), rest) as typeof on.app);
    try { await everyToolOpens(get, `without ${part}`, EVERY_TOOL); } finally { stop(); }
  }
});
