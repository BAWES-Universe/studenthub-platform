import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createGatewayServer } from "../src/index.js";
import type { CompanyTeamPorts } from "../src/access/company-team.js";
import type { TeamView } from "../../../packages/access/src/index.js";

const sessions: Record<string, string> = {
  ["o".repeat(43)]: "owner", ["s".repeat(43)]: "staff", ["r".repeat(43)]: "recruiter", ["x".repeat(43)]: "outsider",
};
const cookie = (id?: string) => id === "unknown-session" ? `__Host-studenthub_session=${"z".repeat(43)}`
  : id ? `__Host-studenthub_session=${Object.entries(sessions).find(([, value]) => value === id)![0]}` : "";

const baseView = (caller: string): TeamView => ({
  orgId: "acme", orgName: "Acme <Trading>", writable: caller === "owner", storesWritable: caller === "owner",
  options: [], invitations: [], stores: [], storeManagers: [],
  members: [
    { principalId: "owner", displayName: "Omar Owner", email: "omar@example.invalid", role: "org-owner", scope: "self" },
    { principalId: "multi", displayName: "Mina <Lead> & Co", email: "mina@example.invalid", role: "recruiter", scope: "self" },
    { principalId: "multi", displayName: "Mina <Lead> & Co", email: "mina@example.invalid", role: "finance", scope: "subtree" },
    { principalId: "email-only", displayName: null, email: "email@example.invalid", role: "staff", scope: "self" },
    { principalId: "unnamed", displayName: null, email: null, role: "admin", scope: "subtree" },
  ],
});

function fixture(options: { deny?: boolean; throws?: boolean } = {}) {
  let calls = 0;
  let contacts = 0;
  const forbidden = () => { throw new Error("a detail read called a mutation"); };
  const ports: CompanyTeamPorts = {
    sessions: { get: async (id) => sessions[id] ? { id, personId: sessions[id]! } : undefined } as CompanyTeamPorts["sessions"],
    team: {
      async team(caller: string, org: string) {
        calls++;
        if (options.throws) throw new Error("team unavailable");
        if (options.deny || org !== "acme" || caller === "recruiter" || caller === "outsider") return null;
        return baseView(caller);
      },
      invitation: forbidden, accept: forbidden, invite: forbidden, revoke: forbidden, remove: forbidden, removeStoreManager: forbidden,
    } as never,
    contacts: { view: async () => { contacts++; return null; } } as never,
  };
  return { ports, calls: () => calls, contacts: () => contacts };
}

async function serve(t: TestContext, ports?: CompanyTeamPorts) {
  const server = createGatewayServer(undefined, undefined, undefined, { ...(ports ? { team: ports } : {}), web: { origin: "https://studenthub.invalid" } } as never);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const request = (path: string, id?: string, method = "GET") => fetch(`http://127.0.0.1:${address.port}${path}`, {
    method, redirect: "manual", headers: { accept: "text/html", cookie: cookie(id), ...(method === "POST" ? { origin: "https://studenthub.invalid" } : {}) },
  });
  return { get: (path: string, id?: string) => request(path, id), request };
}

async function same(actual: Response, expected: Response, message: string) {
  assert.equal(actual.status, expected.status, `${message} status`);
  assert.equal(await actual.text(), await expected.text(), `${message} body`);
}

test("TEAMMEM_SHOW renders the selected member, all roles, escaping and the team link", async (t) => {
  for (const caller of ["owner", "staff"]) {
    const f = fixture(); const http = await serve(t, f.ports);
    const response = await http.get("/workspace/companies/acme/team/members/multi", caller);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /<h1>Mina &lt;Lead&gt; &amp; Co/,
      "TEAMMEM_SHOW escapes the display name in the heading");
    assert.match(html, /Recruiter · This organization only[\s\S]*Finance · This organization and its sub-companies/,
      "TEAMMEM_SHOW renders both roles in answer order");
    assert.match(html, /href="\/workspace\/companies\/acme\/team">Back to the team/);
    assert.doesNotMatch(html, /<form|Remove from team|Create invitation|Revoke|store manager/i);
    assert.equal(f.calls(), 1); assert.equal(f.contacts(), 0);
  }
  const f = fixture(); const http = await serve(t, f.ports);
  assert.match(await (await http.get("/workspace/companies/acme/team/members/email-only", "owner")).text(), /<h1>email@example\.invalid/);
  assert.match(await (await http.get("/workspace/companies/acme/team/members/unnamed", "owner")).text(), /<h1>Unnamed person/);
});

test("TEAMMEM_READONLY detail is GET-only and contains no owner controls", async (t) => {
  const f = fixture(); const http = await serve(t, f.ports);
  const html = await (await http.get("/workspace/companies/acme/team/members/multi", "owner")).text();
  assert.doesNotMatch(html, /<form|\/remove|invite|revoke/i,
    "TEAMMEM_READONLY detail has no remove link or form");
  for (const method of ["HEAD", "POST"]) for (const id of ["owner", "staff", undefined]) {
    await same(await http.request("/workspace/companies/acme/team/members/multi", id, method), await http.request("/definitely-unknown", id, method), `TEAMMEM_READONLY ${method} ${id ?? "out"}`);
  }
  assert.equal((await http.get("/workspace/companies/acme/team/members/multi/remove", "owner")).status, 200);
});

test("TEAMMEM_INHERITS selects in memory from one team read and preserves not-found refusal", async (t) => {
  const f = fixture(); const http = await serve(t, f.ports);
  const good = await http.get("/workspace/companies/acme/team/members/multi", "owner");
  assert.equal(good.status, 200);
  assert.match(await good.text(), /Mina &lt;Lead&gt; &amp; Co/,
    "TEAMMEM_INHERITS selects the requested principal");
  assert.equal(f.calls(), 1, "TEAMMEM_INHERITS calls team exactly once"); assert.equal(f.contacts(), 0);
  for (const id of ["another-company", "store-only", "unknown"]) {
    const detail = await http.get(`/workspace/companies/acme/team/members/${id}`, "owner");
    const remove = await http.get(`/workspace/companies/acme/team/members/${id}/remove`, "owner");
    await same(detail, remove, `TEAMMEM_INHERITS ${id} refusal`);
  }
  await same(await http.get("/workspace/companies/acme/team/members/%E0%A4%A", "owner"), await http.get("/definitely-unknown", "owner"), "TEAMMEM_INHERITS invalid encoding");
});

test("TEAMMEM_DENY inherits team visibility without naming a member", async (t) => {
  const cases: Array<[string | undefined, string]> = [[undefined, "signed out"], ["unknown-session", "unknown session"], ["recruiter", "recruiter"], ["outsider", "outsider"]];
  for (const [id, label] of cases) {
    const f = fixture(); const http = await serve(t, f.ports);
    const detail = await http.get("/workspace/companies/acme/team/members/multi", id);
    const team = await http.get("/workspace/companies/acme/team", id);
    await same(detail, team, `TEAMMEM_DENY ${label}`);
  }
  for (const [ports, path] of [[fixture().ports, "/workspace/companies/nope/team/members/multi"], [undefined, "/workspace/companies/acme/team/members/multi"]] as const) {
    const http = await serve(t, ports); const response = await http.get(path, "owner");
    const body = await response.text(); assert.equal(response.status, 404); assert.doesNotMatch(body, /Mina|Recruiter|Finance/,
      "TEAMMEM_DENY never names the requested member");
  }
});

test("TEAMMEM_PASSTHROUGH adds member links and does not claim deeper paths", async (t) => {
  const f = fixture(); const http = await serve(t, f.ports);
  for (const caller of ["owner", "staff"]) {
    const html = await (await http.get("/workspace/companies/acme/team", caller)).text();
    assert.match(html, /href="\/workspace\/companies\/acme\/team\/members\/multi">Mina &lt;Lead&gt; &amp; Co/);
    if (caller === "owner") assert.match(html, /\/workspace\/companies\/acme\/team\/members\/multi\/remove/);
  }
  await same(await http.get("/workspace/companies/acme/team/members/multi/x", "owner"), await http.get("/definitely-unknown", "owner"), "TEAMMEM_PASSTHROUGH deeper path");
});

test("TEAMMEM_UNAVAILABLE matches the team page when team throws", async (t) => {
  const f = fixture({ throws: true }); const http = await serve(t, f.ports);
  const detail = await http.get("/workspace/companies/acme/team/members/multi", "owner");
  const team = await http.get("/workspace/companies/acme/team", "owner");
  assert.notEqual(detail.status, 200); await same(detail, team, "TEAMMEM_UNAVAILABLE throwing read");
});
