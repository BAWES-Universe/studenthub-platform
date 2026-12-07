import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { PeopleDirectoryRow, PeopleDirectoryStore } from "@studenthub/profile";
import { operatorReaderAuthority, parseOperatorReaderPages } from "../../../packages/access/src/index.js";
import { createPeopleDirectory, isPeopleStaff } from "../src/people-directory.js";
import { REAL_PROFILE_OTHER_SESSION, startRealProfileServer } from "./helpers/real-profile-server.js";

// Access lane A-20, second read-page opt-in: the people list (GET /workspace/people) for a read-only admin, switched
// on by OPERATOR_READER_PAGES=people and off by default. Person pages keep their staff check.

const row: PeopleDirectoryRow = { principalId: "person-9", name: "Written Name", universeName: "Universe Name", arabicName: null, workStatus: "active", nationality: null, detailsMissing: 0, civilState: "checked", imported: false, employeeId: "C00123", phoneLast4: "0000" };

async function rig(t: TestContext, pages: string | undefined, readerIds: readonly string[] = ["person-1"]) {
  const reads: string[] = [];
  const readers = { async operatorReadAccess(id: string) { reads.push(id); return readerIds.includes(id); } };
  const pageOptions: unknown[] = [];
  const store: PeopleDirectoryStore = { async page(_query, _today, options) { pageOptions.push(options); return { rows: [row], total: 1 }; }, async person(id) { return id === row.principalId ? row : null; } };
  const parsed = parseOperatorReaderPages(pages);
  const server = await startRealProfileServer(t, { extend: (services) => {
    // As wireProfile: the reader is composed only when "people" is named.
    const authority = parsed.has("people") ? operatorReaderAuthority({ isStaff: (id: string) => isPeopleStaff(services.authz, id) }, readers, parsed, "people") : undefined;
    return { people: createPeopleDirectory({ sessions: services.sessions, authz: services.authz, store, choices: async () => ({ countries: [] }), now: services.now,
      ...(authority ? { reader: { isReaderOnly: (id: string) => authority.isReaderOnly(id) } } : {}) }) };
  } });
  const call = (path: string, session?: string, accept = "text/html", method = "GET") => fetch(server.url + path, { method, redirect: "manual",
    headers: { accept, ...(session === undefined ? { cookie: server.cookie() } : { cookie: server.cookie(session) }), origin: "https://studenthub.test.invalid", "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" },
    ...(method === "POST" ? { body: "q=x" } : {}) });
  return { server, call, reads, pageOptions };
}

async function sameAsNobody(actual: Response, nobody: Response, message: string) {
  assert.equal(actual.status, nobody.status, `${message} status`);
  assert.equal(actual.headers.get("content-type"), nobody.headers.get("content-type"), `${message} content-type`);
  assert.equal(await actual.text(), await nobody.text(), `${message} body`);
}

test("A20_OPTIN_PEOPLE switched on, a read-only admin reads the people list, without person links or staff links", async (t) => {
  const x = await rig(t, "people");
  const page = await x.call("/workspace/people?q=Written");
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<th scope="row">Written Name <span class="field-meta">C00123<\/span><\/th>/);
  assert.match(html, /<p>Read-only view\. Person pages are not open to read-only admin\.<\/p>/);
  assert.doesNotMatch(html, /href="\/workspace\/people\//, "no link to a person page");
  assert.doesNotMatch(html, /href="\/workspace\?/, "no Workspaces link");
  assert.doesNotMatch(html, /href="\/admin\/access/, "no Access link");
  assert.doesNotMatch(html, /\+96550000000/, "the phone stays masked");
  const json = await (await x.call("/workspace/people", undefined, "application/json")).json() as Record<string, unknown>;
  assert.equal(json.readerOnly, true);
  assert.equal("active" in json, false);
  assert.equal(json.total, 1);
  // The reader row: only what the list shows, no person id, the nationality's name only.
  assert.deepEqual(json.rows, [{ name: "Written Name", arabicName: null, workStatus: "active", nationality: null, detailsMissing: 0, civilState: "checked", imported: false, employeeId: "C00123", phoneLast4: "0000" }]);
  assert.deepEqual(x.pageOptions, [{ readerSearch: true }, { readerSearch: true }], "the reader's searches are narrowed in the store");
});

test("A20_OPTIN_PEOPLE a read-only admin opens nothing else: person pages and every other method are the same as for someone with no access", async (t) => {
  const x = await rig(t, "people");
  for (const path of ["/workspace/people/person-9", "/workspace/people/person-9/lifecycle", "/workspace/people/person-9/merge", "/workspace/people/person-9/message", "/workspace/people/person-9/emails"]) {
    for (const accept of ["text/html", "application/json"]) {
      await sameAsNobody(await x.call(path, undefined, accept), await x.call(path, REAL_PROFILE_OTHER_SESSION, accept), `GET ${path} ${accept}`);
    }
  }
  for (const method of ["POST", "PUT", "DELETE"]) {
    await sameAsNobody(await x.call("/workspace/people", undefined, "text/html", method), await x.call("/workspace/people", REAL_PROFILE_OTHER_SESSION, "text/html", method), `${method} /workspace/people`);
  }
  // Someone without the row (or with a paused or revoked one, which the store reads as no access) gets the same 404.
  assert.equal((await x.call("/workspace/people", REAL_PROFILE_OTHER_SESSION)).status, 404);
});

test("A20_OPTIN_PEOPLE staff keep the full list, a staff member who also holds the row stays staff", async (t) => {
  const x = await rig(t, "people", ["person-1"]);
  await x.server.authz.grantMany("person-1", [{ orgId: "root", role: "staff", scope: "subtree" }]);
  const html = await (await x.call("/workspace/people")).text();
  assert.match(html, /<a href="\/workspace\/people\/person-9">Written Name<\/a>/);
  assert.match(html, /href="\/workspace\?/);
  assert.doesNotMatch(html, /Read-only view/);
  const json = await (await x.call("/workspace/people", undefined, "application/json")).json() as Record<string, unknown>;
  assert.equal("readerOnly" in json, false);
  assert.deepEqual(json.active, { orgId: "root", role: "staff" });
  assert.equal((await x.call("/workspace/people/person-9")).status, 200, "the person page is live for staff");
  assert.deepEqual(x.reads, [], "staff never reach the reader table");
  assert.deepEqual(x.pageOptions, [undefined, undefined], "staff search is unchanged");
  assert.equal((json.rows as { principalId: string }[])[0]!.principalId, "person-9", "staff keep the full row");
});

test("A20_OPTIN_PEOPLE off by default, and the operations switch alone does not open it", async (t) => {
  for (const pages of [undefined, "", "operations"]) {
    const x = await rig(t, pages);
    for (const accept of ["text/html", "application/json"]) {
      await sameAsNobody(await x.call("/workspace/people", undefined, accept), await x.call("/workspace/people", REAL_PROFILE_OTHER_SESSION, accept), `pages ${JSON.stringify(pages)} ${accept}`);
    }
    assert.deepEqual(x.reads, [], `pages ${JSON.stringify(pages)} never reads the reader table`);
  }
});
