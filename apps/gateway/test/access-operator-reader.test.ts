import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import { createGatewayServer } from "../src/index.js";
import type { AccessPorts } from "../src/access/admin-access.js";
import {
  createOperatorReaderService,
  OPERATOR_READER_PAGES,
  type AccessReadStore,
  type OperatorReaderRequest,
  type OperatorReaderSnapshot,
  type OperatorReaderWriteStore,
} from "../../../packages/access/src/index.js";

// Access lane A-20: read-only admin on the Access pages.

const ORIGIN = "https://studenthub.example.invalid";
const SESSIONS: Record<string, string> = {
  ["a".repeat(43)]: "admin-1", ["c".repeat(43)]: "candidate-1", ["s".repeat(43)]: "staff-1", ["r".repeat(43)]: "reader-1", ["o".repeat(43)]: "owner-1",
};
const session = (principalId: string) => Object.entries(SESSIONS).find(([, id]) => id === principalId)![0];

type Held = { principalId: string; orgId: string; role: string; scope: "self" | "subtree" };

function world() {
  const people: Record<string, { displayName: string | null; email: string | null }> = {
    "admin-1": { displayName: "Grace Admin", email: "grace@example.invalid" },
    "candidate-1": { displayName: "Dana <Candidate>", email: "dana@example.invalid" },
    "staff-1": { displayName: "Sam Staff", email: "sam@example.invalid" },
    "reader-1": { displayName: "Rita Reader", email: "rita@example.invalid" },
    "owner-1": { displayName: "Omar Owner", email: "omar@example.invalid" },
  };
  const orgs: Record<string, { name: string; parent: string | null }> = { root: { name: "StudentHub", parent: null }, acme: { name: "Acme", parent: "root" } };
  const grants: Held[] = [
    { principalId: "admin-1", orgId: "root", role: "admin", scope: "self" },
    // Opens the Access pages, but does not give read-only admin.
    { principalId: "staff-1", orgId: "root", role: "staff", scope: "subtree" },
    { principalId: "owner-1", orgId: "acme", role: "org-owner", scope: "subtree" },
  ];
  // reader-1 holds read-only admin and nothing else.
  const readers = new Map<string, { by: string; at: string }>([["reader-1", { by: "admin-1", at: "2026-12-01T08:00:00.000Z" }]]);
  const paused = new Set<string>();
  const events: { target: string; action: string; actor: string; orgId: string; reason: string; tokenId: string }[] = [];
  const ancestors = (orgId: string) => { const out: string[] = []; let at = orgs[orgId]?.parent ?? null; while (at) { out.push(at); at = orgs[at]?.parent ?? null; } return out; };
  const org = (orgId: string) => orgs[orgId] ? { orgId, name: orgs[orgId]!.name, ancestors: ancestors(orgId) } : null;
  const person = (principalId: string) => people[principalId] ? { principalId, ...people[principalId]! } : null;
  const reads: AccessReadStore = {
    async callerGrants(callerId) { return grants.filter((grant) => grant.principalId === callerId); },
    async findPeople() { return []; },
    async person(principalId) { return person(principalId); },
    async grants(principalId) {
      return grants.filter((grant) => grant.principalId === principalId).map((grant) => ({ orgId: grant.orgId, orgName: orgs[grant.orgId]!.name, role: grant.role, scope: grant.scope, grantedBy: null, grantedAt: null, reason: null }));
    },
    async history() { return []; },
    async findOrganizations() { return []; },
    async organization(orgId) { return org(orgId); },
    async organizations(orgIds) { return orgIds.map(org).filter((item) => item !== null); },
    async ownGrants() { return []; },
  };
  const snapshot = (callerId: string, request: OperatorReaderRequest): OperatorReaderSnapshot => ({
    callerGrants: grants.filter((grant) => grant.principalId === callerId),
    targetExists: request.targetPrincipalId in people,
    held: readers.has(request.targetPrincipalId),
    paused: paused.has(request.targetPrincipalId),
  });
  const writeStore: OperatorReaderWriteStore = {
    async readerSnapshot(callerId, request) { return snapshot(callerId, request); },
    async applyReader({ callerId, request, tokenId, expectedHeld, decide }) {
      if (events.some((event) => event.tokenId === tokenId)) return { kind: "refused", reason: "token_already_used" };
      const seen = snapshot(callerId, request);
      if (seen.held !== expectedHeld) return { kind: "refused", reason: "state_changed" };
      const decision = decide(seen);
      if (decision.kind !== "apply") return decision;
      if (decision.after) readers.set(request.targetPrincipalId, { by: callerId, at: "2026-12-06T08:00:00.000Z" }); else readers.delete(request.targetPrincipalId);
      events.push({ target: request.targetPrincipalId, action: request.action, actor: callerId, orgId: decision.orgId, reason: request.reason, tokenId });
      return { kind: "applied", before: decision.before, after: decision.after };
    },
  };
  const ports: AccessPorts = {
    sessions: { get: async (id) => (SESSIONS[id] ? { id, personId: SESSIONS[id]! } : undefined) },
    reads,
    operatorOrgIds: ["root"],
    readers: {
      reads: {
        async operatorReader(principalId) {
          const row = readers.get(principalId);
          return row ? { grantedBy: { principalId: row.by, displayName: people[row.by]?.displayName ?? null }, grantedAt: row.at } : null;
        },
      },
      writes: createOperatorReaderService({ store: writeStore, secret: Buffer.alloc(32, 5), operatorOrgIds: ["root"] }),
    },
  };
  return { ports, readers, paused, events };
}

async function serve(t: TestContext, ports: AccessPorts | undefined) {
  const server = createGatewayServer(undefined, undefined, undefined, { ...(ports ? { access: ports } : {}), web: { origin: ORIGIN } } as never);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const get = (path: string, principalId?: string, accept = "text/html") =>
    fetch(base + path, { headers: { accept, ...(principalId ? { cookie: `__Host-studenthub_session=${session(principalId)}` } : {}) }, redirect: "manual" });
  const post = (path: string, principalId: string | undefined, form: Record<string, string>, origin = ORIGIN) =>
    fetch(base + path, { method: "POST", redirect: "manual", body: new URLSearchParams(form).toString(),
      headers: { accept: "text/html", origin, "content-type": "application/x-www-form-urlencoded", ...(principalId ? { cookie: `__Host-studenthub_session=${session(principalId)}` } : {}) } });
  return { get, post };
}

async function sameAsUnknown(actual: Response, unknown: Response, message: string) {
  assert.equal(actual.status, unknown.status, `${message} status`);
  assert.equal(actual.headers.get("content-type"), unknown.headers.get("content-type"), `${message} content-type`);
  assert.equal(await actual.text(), await unknown.text(), `${message} body`);
}

function hiddenFields(html: string): Record<string, string> {
  const decode = (value: string) => value.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  return Object.fromEntries([...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((match) => [decode(match[1]!), decode(match[2]!)]));
}

const readerForm = { targetPrincipalId: "candidate-1", action: "grant", reason: "Reads reports for the audit" };

test("A20_SITES a person holding only read-only admin, and everyone else who can't open the Access pages, gets the unknown-path 404", async (t) => {
  const { ports, events } = world();
  const http = await serve(t, ports);
  for (const principalId of [undefined, "reader-1", "candidate-1", "owner-1"]) {
    const unknown = () => http.get("/definitely-unknown", principalId);
    for (const path of ["/admin/access/reader-preview", "/admin/access/reader-confirm", "/admin/access/preview", "/admin/access/confirm", "/admin/access/store-preview", "/admin/access/store-confirm",
      "/admin/access/people/candidate-1/pause", "/admin/access/people/candidate-1/resume"]) {
      await sameAsUnknown(await http.post(path, principalId, readerForm), await unknown(), `${principalId ?? "signed out"} POST ${path}`);
    }
    for (const path of ["/admin/access", "/admin/access/catalogue", "/admin/access/people/candidate-1", "/admin/access/people/candidate-1/audit"]) {
      await sameAsUnknown(await http.get(path, principalId), await unknown(), `${principalId ?? "signed out"} GET ${path}`);
    }
  }
  // A GET of a reader route, and a preview for an unknown person, are the unknown-path 404 too.
  await sameAsUnknown(await http.get("/admin/access/reader-preview", "admin-1"), await http.get("/definitely-unknown", "admin-1"), "GET reader-preview");
  await sameAsUnknown(await http.post("/admin/access/reader-preview", "admin-1", { ...readerForm, targetPrincipalId: "nobody" }), await http.get("/definitely-unknown", "admin-1"), "preview for an unknown person");
  // Without the reader ports the routes do not exist, and the person page has no read-only admin section.
  const { readers: _unused, ...withoutReaders } = ports;
  const off = await serve(t, withoutReaders);
  await sameAsUnknown(await off.post("/admin/access/reader-preview", "admin-1", readerForm), await off.get("/definitely-unknown", "admin-1"), "unwired reader-preview");
  assert.doesNotMatch(await (await off.get("/admin/access/people/candidate-1", "admin-1")).text(), /Read-only admin/);
  assert.equal(events.length, 0);
});

test("A20_SITES nothing outside the Access pages reads read-only admin, so it opens no write route and no context", async () => {
  // The row is read only by the Access store (give, take away, show) and by
  // the reader port no page uses yet. Every other route decides from grants,
  // which read-only admin never adds (A20_OPENS_NOTHING in the db suite).
  const root = new URL("../../../../", import.meta.url);
  const files: string[] = [];
  const walk = async (dir: URL, relative: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "test") continue;
      if (entry.isDirectory()) await walk(new URL(`${entry.name}/`, dir), `${relative}${entry.name}/`);
      else if (entry.name.endsWith(".ts")) files.push(`${relative}${entry.name}`);
    }
  };
  await walk(new URL("apps/", root), "apps/");
  await walk(new URL("packages/", root), "packages/");
  const reading = async (needle: RegExp) => (await Promise.all(files.map(async (file) => needle.test(await readFile(new URL(file, root), "utf8")) ? file : undefined))).filter(Boolean).sort();
  assert.deepEqual(await reading(/operator_read_access/), ["packages/access/src/operator-reader.ts", "packages/db/src/access/postgres-access-grants-store.ts"]);
  assert.deepEqual(await reading(/\boperatorReadAccess\b/), ["packages/access/src/operator-reader.ts", "packages/db/src/access/postgres-access-grants-store.ts"]);
  assert.deepEqual(await reading(/\bOperatorReader(Service|Reads)\b/), ["apps/gateway/src/access/admin-access.ts", "packages/access/src/operator-reader.ts"]);
  // Each read-page opt-in is listed here on purpose, with its own gate, and only when OPERATOR_READER_PAGES names it:
  // the operations page (A-24), composed in the comms wiring and let in by its HTTP handler; and the people list,
  // composed in the profile wiring and let in by the directory's list read only (never a person page).
  assert.deepEqual(await reading(/\boperatorReaderAuthority\b/), ["apps/gateway/src/comms/wiring.ts", "apps/gateway/src/wiring/profile.ts", "packages/access/src/operator-reader.ts"]);
  assert.deepEqual(await reading(/\bisReaderOnly\b/), ["apps/gateway/src/comms/wiring.ts", "apps/gateway/src/people-directory.ts", "apps/gateway/src/wiring/profile.ts", "packages/access/src/operator-reader.ts"]);
  assert.deepEqual(await reading(/\boperationsReaderOnly\b/), ["apps/gateway/src/comms/wiring.ts", "apps/gateway/src/reports/statistics-http.ts"]);
  assert.deepEqual([...OPERATOR_READER_PAGES], ["operations", "people"]);
  assert.ok(files.length > 100, `the walk saw the sources (${files.length})`);
});

test("A20_PAGE the person page shows read-only admin and offers a change only to an operator admin", async (t) => {
  const { ports } = world();
  const http = await serve(t, ports);
  const none = await (await http.get("/admin/access/people/candidate-1", "admin-1")).text();
  assert.match(none, /<h2>Read-only admin<\/h2><p>Read-only admin adds no role and changes nothing by itself\. Each read-only page is opened to it separately\. Only StudentHub administrators give it\.<\/p>/);
  assert.match(none, /Dana &lt;Candidate&gt; is not a read-only admin\./);
  assert.match(none, /<form method="post" action="\/admin\/access\/reader-preview"><input type="hidden" name="action" value="grant"><input type="hidden" name="targetPrincipalId" value="candidate-1">/);
  const held = await (await http.get("/admin/access/people/reader-1", "admin-1")).text();
  assert.match(held, /<strong>Rita Reader is a read-only admin<\/strong>, given by Grace Admin on /);
  assert.match(held, /<input type="hidden" name="action" value="revoke">/);
  // Operator staff see it, without a form.
  const staff = await (await http.get("/admin/access/people/reader-1", "staff-1")).text();
  assert.match(staff, /Rita Reader is a read-only admin/);
  assert.doesNotMatch(staff, /reader-preview/);
  // Your own page offers no change.
  assert.doesNotMatch(await (await http.get("/admin/access/people/admin-1", "admin-1")).text(), /reader-preview/);
  // The history names it as Read-only admin, read only.
  (ports.reads as { history: AccessReadStore["history"] }).history = async () => [
    { orgId: "root", orgName: "StudentHub", role: "operator-reader", scope: "self", action: "grant", actor: { principalId: "admin-1", displayName: "Grace Admin" }, reason: "Reads reports", occurredAt: "2026-12-06T08:00:00.000Z" },
  ];
  assert.match(await (await http.get("/admin/access/people/reader-1", "admin-1")).text(), /<td>StudentHub<\/td><td>Read-only admin<\/td><td>Read only<\/td>/);
});

test("A20_CONFIRM a preview shows the change, the confirm applies it once, and taking it away goes the same way", async (t) => {
  const { ports, readers, events } = world();
  const http = await serve(t, ports);
  const preview = await http.post("/admin/access/reader-preview", "admin-1", readerForm);
  assert.equal(preview.status, 200);
  const html = await preview.text();
  assert.match(html, /<dt>Person<\/dt><dd>Dana &lt;Candidate&gt;<\/dd>.*<dt>Access<\/dt><dd>Read-only admin<\/dd>/s);
  assert.match(html, /It adds no role and lets them change nothing\./);
  assert.match(html, /<form method="post" action="\/admin\/access\/reader-confirm">/);
  assert.equal(events.length, 0, "a preview writes nothing");
  const fields = hiddenFields(html);
  assert.equal(fields.reason, "Reads reports for the audit");
  // Cross-origin, altered and padded confirms are refused and change nothing.
  assert.equal((await http.post("/admin/access/reader-confirm", "admin-1", fields, "https://evil.example")).status, 403);
  assert.equal((await http.post("/admin/access/reader-confirm", "admin-1", { ...fields, reason: "Something else" })).status, 409);
  assert.equal((await http.post("/admin/access/reader-confirm", "admin-1", { ...fields, extra: "1" })).status, 400);
  assert.equal((await http.post("/admin/access/reader-confirm", "admin-1", { ...fields, "token.mac": "" })).status, 409);
  // The store and role confirm paths never take a read-only admin confirmation.
  assert.equal((await http.post("/admin/access/store-confirm", "admin-1", fields)).status, 404);
  assert.equal((await http.post("/admin/access/confirm", "admin-1", fields)).status, 400);
  assert.equal(events.length, 0);
  const confirm = await http.post("/admin/access/reader-confirm", "admin-1", fields);
  assert.equal(confirm.status, 303);
  assert.equal(confirm.headers.get("location"), "/admin/access/people/candidate-1?done=reader-granted");
  assert.ok(readers.has("candidate-1"));
  const replay = await http.post("/admin/access/reader-confirm", "admin-1", fields);
  assert.equal(replay.status, 409);
  assert.match(await replay.text(), /already confirmed/);
  assert.equal(events.length, 1);
  assert.match(await (await http.get("/admin/access/people/candidate-1?done=reader-granted", "admin-1")).text(), /Read-only admin was given\./);

  const again = await (await http.post("/admin/access/reader-preview", "admin-1", readerForm)).text();
  assert.match(again, /Nothing to change/);
  assert.doesNotMatch(again, /reader-confirm/);

  const revoke = await (await http.post("/admin/access/reader-preview", "admin-1", { ...readerForm, action: "revoke", reason: "Audit finished" })).text();
  assert.match(revoke, /This takes away Dana &lt;Candidate&gt;’s read-only admin\. Their roles and other access are not changed\./);
  const done = await http.post("/admin/access/reader-confirm", "admin-1", hiddenFields(revoke));
  assert.equal(done.headers.get("location"), "/admin/access/people/candidate-1?done=reader-revoked");
  assert.ok(!readers.has("candidate-1"));
  assert.match(await (await http.get("/admin/access/people/candidate-1?done=reader-revoked", "admin-1")).text(), /Read-only admin was taken away\./);
  assert.deepEqual(events.map((event) => [event.action, event.actor, event.orgId, event.reason]), [["grant", "admin-1", "root", "Reads reports for the audit"], ["revoke", "admin-1", "root", "Audit finished"]]);
});

test("A20_GUARDS refusals say why and change nothing", async (t) => {
  const { ports, paused, events } = world();
  const http = await serve(t, ports);
  const self = await http.post("/admin/access/reader-preview", "admin-1", { ...readerForm, targetPrincipalId: "admin-1" });
  assert.equal(self.status, 403);
  assert.match(await self.text(), /can’t change your own access/);
  const staff = await http.post("/admin/access/reader-preview", "staff-1", readerForm);
  assert.equal(staff.status, 403);
  assert.match(await staff.text(), /Only StudentHub administrators give or take away read-only admin\./);
  const notHeld = await http.post("/admin/access/reader-preview", "admin-1", { ...readerForm, action: "revoke" });
  assert.equal(notHeld.status, 409);
  assert.match(await notHeld.text(), /isn’t a read-only admin any more/);
  assert.equal((await http.post("/admin/access/reader-preview", "admin-1", { ...readerForm, reason: "ok" })).status, 400);
  assert.equal((await http.post("/admin/access/reader-preview", "admin-1", { ...readerForm, action: "auditor" })).status, 400);
  assert.equal((await http.post("/admin/access/reader-preview", "admin-1", { ...readerForm, extra: "1" })).status, 400);
  assert.equal((await http.post("/admin/access/reader-preview", "admin-1", readerForm, "https://evil.example")).status, 403);
  paused.add("candidate-1");
  const whilePaused = await http.post("/admin/access/reader-preview", "admin-1", readerForm);
  assert.equal(whilePaused.status, 409);
  assert.match(await whilePaused.text(), /access is paused/);
  assert.equal(events.length, 0);
});

test("A20_GUARDS a confirm that fails with an unknown outcome never claims nothing changed; without the key the section is read-only", async (t) => {
  const { ports } = world();
  const http = await serve(t, ports);
  const fields = hiddenFields(await (await http.post("/admin/access/reader-preview", "admin-1", readerForm)).text());
  const failing: AccessPorts = { ...ports, readers: { ...ports.readers!, writes: { ...ports.readers!.writes!, confirm: async () => { throw new Error("connection lost after COMMIT"); } } } };
  const broken = await serve(t, failing);
  const response = await broken.post("/admin/access/reader-confirm", "admin-1", fields);
  assert.equal(response.status, 503);
  assert.match(await response.text(), /may or may not have been made/);
  const { writes: _unused, ...readOnly } = ports.readers!;
  const unsigned = await serve(t, { ...ports, readers: readOnly });
  assert.equal((await unsigned.post("/admin/access/reader-preview", "admin-1", readerForm)).status, 503);
  const page = await (await unsigned.get("/admin/access/people/candidate-1", "admin-1")).text();
  assert.match(page, /<h2>Read-only admin<\/h2>.*Changes are unavailable right now\./s);
  assert.doesNotMatch(page, /reader-preview/);
});
