import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createGatewayServer } from "../src/index.js";
import type { AccessPorts } from "../src/access/admin-access.js";

const ORIGIN = "https://studenthub.invalid";
const COOKIE = "r".repeat(43);

function ports(reads = { count: 0 }, fail = false, grants: readonly { orgId: string; role: string; scope: string }[] = [{ orgId: "root", role: "admin", scope: "subtree" }]): AccessPorts {
  return {
    sessions: { async get(id) { return id === COOKIE ? { id, personId: "admin" } : undefined; } },
    reads: {
      async callerGrants() {
        reads.count++;
        if (fail) throw new Error("catalogue dependency secret");
        return grants;
      },
    } as never,
    operatorOrgIds: ["root"],
  };
}

async function serve(t: TestContext, access?: AccessPorts) {
  const server = createGatewayServer(undefined, undefined, undefined, { ...(access ? { access } : {}), web: { origin: ORIGIN } } as never);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const request = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${address.port}${path}`, {
    redirect: "manual", ...init,
    headers: { accept: "text/html", cookie: `__Host-studenthub_session=${COOKIE}`, ...init.headers },
  });
  return request;
}

async function same(actual: Response, expected: Response, message: string) {
  assert.equal(actual.status, expected.status, `${message} status`);
  assert.equal(actual.headers.get("content-type"), expected.headers.get("content-type"), `${message} content type`);
  assert.equal(await actual.text(), await expected.text(), `${message} body`);
}

test("GRANTROLE_SHOW renders the selected role from both catalogue places", async (t) => {
  const reads = { count: 0 };
  const get = await serve(t, ports(reads));
  for (const [role, assertions] of [
    ["finance", ["Finance reports", "See company contacts", "StudentHub administrators"]],
    ["recruiter", ["See company contacts", "StudentHub staff and administrators"]],
  ] as const) {
    const response = await get(`/admin/access/catalogue/${role}`, { headers: { accept: role === "finance" ? "text/html" : "application/json" } });
    assert.equal(response.status, 200, "GRANTROLE_SHOW detail status");
    const html = await response.text();
    assert.match(html, new RegExp(`<h1>${role === "finance" ? "Finance" : "Recruiter"}<`), "GRANTROLE_SHOW selected role heading");
    assert.match(html, /CATALOGUE VERSION 1/, "GRANTROLE_SHOW version");
    assert.match(html, /<h2>On StudentHub<\/h2>[\s\S]*<h2>On a company<\/h2>/, "GRANTROLE_SHOW place order");
    assert.match(html, /<caption>[^<]+ on StudentHub itself<\/caption>/, "GRANTROLE_SHOW operator rows stay under operator heading");
    assert.match(html, /<caption>[^<]+ on a company<\/caption>/, "GRANTROLE_SHOW company rows stay under company heading");
    if (role === "finance") assert.match(html, /<h2>On a company<\/h2>[\s\S]*<th scope="row">This organization and its sub-companies<\/th><td>StudentHub administrators<\/td><td><ul><li>Finance reports<\/li><li>See company contacts<\/li>/, "GRANTROLE_SHOW finance company row");
    if (role === "recruiter") assert.match(html, /<h2>On a company<\/h2>[\s\S]*<th scope="row">This organization only<\/th><td>StudentHub staff and administrators<\/td><td><ul><li>See company contacts<\/li>/, "GRANTROLE_SHOW recruiter company row");
    assert.match(html, /This organization and its sub-companies/, "GRANTROLE_SHOW subtree scope");
    for (const value of assertions) assert.ok(html.includes(value), `GRANTROLE_SHOW shows ${value}`);
    assert.match(html, /href="\/admin\/access\/catalogue"/, "GRANTROLE_SHOW back link");
    assert.doesNotMatch(html, /<form|<input|<button/, "GRANTROLE_SHOW no controls");
    assert.doesNotMatch(html, role === "finance" ? />Recruiter</ : />Finance</, "GRANTROLE_SHOW no other role in a row");
  }
  assert.equal(reads.count, 2, "GRANTROLE_SHOW reads caller grants once per request");
});

test("GRANTROLE_READONLY refuses every non-GET method without controls", async (t) => {
  const reads = { count: 0 };
  const request = await serve(t, ports(reads));
  for (const method of ["HEAD", "POST"]) {
    await same(await request("/admin/access/catalogue/finance", { method }), await request("/definitely-unknown", { method }), `GRANTROLE_READONLY ${method}`);
  }
  assert.equal(reads.count, 2, "GRANTROLE_READONLY reads only for authorization");
});

test("GRANTROLE_INHERITS selects only a role in the shared catalogue view", async (t) => {
  const reads = { count: 0 };
  const get = await serve(t, ports(reads));
  await same(await get("/admin/access/catalogue/not-a-role"), await get("/definitely-unknown"), "GRANTROLE_INHERITS unknown role");
  assert.equal(reads.count, 1, "GRANTROLE_INHERITS unknown role is checked after authorization");
  const selected = await (await get("/admin/access/catalogue/finance")).text();
  assert.match(selected, /Finance reports/, "GRANTROLE_INHERITS selected rows");
  assert.doesNotMatch(selected, />Candidate</, "GRANTROLE_INHERITS excludes other role rows");
  for (const path of ["/admin/access/catalogue/%GG", "/admin/access/catalogue/Finance", "/admin/access/catalogue/finance?x=1", "/admin/access/catalogue/finance/x"]) {
    await same(await get(path), await get("/definitely-unknown"), `GRANTROLE_INHERITS malformed ${path}`);
  }
  assert.equal(reads.count, 2, "GRANTROLE_INHERITS malformed and deeper paths read no grants");
});

test("GRANTROLE_DENY hides the detail page from every refused caller", async (t) => {
  for (const [name, grants] of [
    ["candidate", []],
    ["company owner", [{ orgId: "company", role: "org-owner", scope: "self" }]],
    ["self-scoped staff", [{ orgId: "root", role: "staff", scope: "self" }]],
  ] as const) {
    const request = await serve(t, ports({ count: 0 }, false, grants));
    await same(await request("/admin/access/catalogue/finance"), await request("/definitely-unknown"), `GRANTROLE_DENY ${name}`);
  }
  const signed = await serve(t, ports());
  await same(await signed("/admin/access/catalogue/finance", { headers: { cookie: "" } }), await signed("/definitely-unknown", { headers: { cookie: "" } }), "GRANTROLE_DENY signed out");
  await same(await signed("/admin/access/catalogue/finance", { headers: { cookie: `__Host-studenthub_session=${"z".repeat(43)}` } }), await signed("/definitely-unknown", { headers: { cookie: `__Host-studenthub_session=${"z".repeat(43)}` } }), "GRANTROLE_DENY unknown session");
  const off = await serve(t);
  await same(await off("/admin/access/catalogue/finance"), await off("/definitely-unknown"), "GRANTROLE_DENY unavailable ports");
});

test("GRANTROLE_PASSTHROUGH links roles and leaves surrounding paths alone", async (t) => {
  const request = await serve(t, ports());
  const catalogue = await (await request("/admin/access/catalogue")).text();
  assert.match(catalogue, /href="\/admin\/access\/catalogue\/finance">Finance<\/a>/, "GRANTROLE_PASSTHROUGH finance role link");
  for (const path of ["/admin/access/catalogue/finance/x", "/elsewhere"]) {
    await same(await request(path), await request("/definitely-unknown"), `GRANTROLE_PASSTHROUGH ${path}`);
  }
});

test("GRANTROLE_UNAVAILABLE uses the catalogue error boundary", async (t) => {
  const request = await serve(t, ports({ count: 0 }, true));
  for (const accept of ["text/html", "application/json"]) {
    const detail = await request("/admin/access/catalogue/finance", { headers: { accept } });
    const catalogue = await request("/admin/access/catalogue", { headers: { accept } });
    assert.equal(detail.status, catalogue.status, "GRANTROLE_UNAVAILABLE status");
    assert.equal(detail.headers.get("content-type"), catalogue.headers.get("content-type"), "GRANTROLE_UNAVAILABLE content type");
    const [detailBody, catalogueBody] = await Promise.all([detail.text(), catalogue.text()]);
    assert.equal(detailBody, catalogueBody, "GRANTROLE_UNAVAILABLE body");
    assert.notEqual(detail.status, 200, "GRANTROLE_UNAVAILABLE never succeeds");
    assert.doesNotMatch(detailBody, /catalogue dependency secret|Error:/, "GRANTROLE_UNAVAILABLE hides errors");
  }
});
