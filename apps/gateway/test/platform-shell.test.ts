import assert from "node:assert/strict";
import test from "node:test";
import { InMemoryAuthzStore } from "@studenthub/contracts";
import { createSyntheticLoginRig } from "@studenthub/login-contract";
import { createLoginApplication } from "../src/index.js";
import { createContextNavigation } from "../src/context-navigation.js";
import { PLATFORM_HOME, platformShell, type PlatformPage } from "../src/platform/shell.js";
import { renderWorkspace, type BrowserLoginApplication } from "../src/web-ui.js";

const SESSION = "p".repeat(43);

test("PLATFORM_SHELL every platform page has the menu, the way back and one marked section, and submits nothing", () => {
  for (const [key, href] of [["operations", "/platform/operations"], ["integrations", "/platform/integrations"], ["events", "/platform/events"]] as const satisfies readonly (readonly [PlatformPage, string])[]) {
    for (const exact of [true, false]) {
      const html = platformShell(key, `<main id="main"><h1>Page</h1></main>`, exact);
      assert.deepEqual([...html.matchAll(/<a class="nav-item[^"]*" href="([^"]*)"/g)].map(m => m[1]),
        ["/workspace", "/platform/operations", "/platform/integrations", "/platform/events"], `${key} menu`);
      assert.deepEqual([...html.matchAll(/href="([^"]*)" aria-current="([^"]*)"/g)].map(m => [m[1], m[2]]), [[href, exact ? "page" : "true"]], `${key} is the marked section`);
      assert.match(html, /<a class="brand" href="\/"/);
      assert.ok(html.includes(`<main id="main"><h1>Page</h1></main>`), "the page itself is unchanged");
      assert.doesNotMatch(html, /<form|<button|<input/i, "links only");
    }
  }
});

test("PLATFORM_LINK only an operator admin's workspace links to the platform pages", async () => {
  const rig = createSyntheticLoginRig(createLoginApplication);
  await rig.sessions.put({ id: SESSION, personId: "person-1" });
  const store = new InMemoryAuthzStore({ principals: [{ id: "person-1", pbuuids: [] }],
    organizations: [{ id: "root", name: "StudentHub" }, { id: "org-a", name: "Organization A" }] });
  const chosen = [["root", "admin"], ["root", "staff"], ["org-a", "admin"], ["org-a", "org-owner"]] as const;
  await store.grantMany("person-1", chosen.map(([orgId, role]) => ({ orgId, role })));
  const navigation = createContextNavigation(rig.sessions, store);
  const link = `<a class="nav-item" href="${PLATFORM_HOME}">Platform</a>`;
  const render = async (login: BrowserLoginApplication, selection = new URLSearchParams()) => renderWorkspace(await navigation.open(SESSION, selection), login);
  const served = { ...rig.app, navigation, platformOperations: {} } as BrowserLoginApplication;
  for (const [orgId, role] of chosen) {
    const html = await render(served, new URLSearchParams({ org_id: orgId, role }));
    assert.equal(html.includes(link), orgId === "root" && role === "admin", `${role} at ${orgId}`);
  }
  assert.ok(!(await render(served)).includes(link), "no link before a workspace is chosen");
  assert.ok(!(await render({ ...rig.app, navigation }, new URLSearchParams({ org_id: "root", role: "admin" }))).includes(link), "no link where the pages are not served");
});
