import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { AccessReadStore } from "../../../packages/access/src/grant-service.js";
import type { BrowserLoginApplication } from "../src/web-ui.js";
import { createGatewayServer } from "../src/index.js";

export const origin = "https://access.example.invalid";
export const id = "12345678-1234-4432-8123-1234567890ab";
export const version = "e".repeat(64);
const actors = new Map([["a", "admin"], ["p", "person"], ["s", "staff"]]);
export const sessions = {
  async get(token: string) {
    const personId = actors.get(token[0]!);
    return personId ? { id: token, personId } : undefined;
  },
};
export const emptyReads: AccessReadStore = {
  async callerGrants() { return []; }, async findPeople() { return []; }, async person() { return null; },
  async grants() { return []; }, async history() { return []; }, async findOrganizations() { return []; },
  async organization() { return null; }, async organizations() { return []; }, async ownGrants() { return []; },
};
export async function serveAccess(t: TestContext, ports: Partial<BrowserLoginApplication>) {
  const server = createGatewayServer(undefined, undefined, undefined, { ...ports, web: { origin } } as BrowserLoginApplication);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return (path: string, actor = "p", form?: string | Record<string, string>, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${address.port}${path}`, {
      method: form === undefined ? "GET" : "POST", redirect: "manual",
      body: form === undefined || typeof form === "string" ? form : new URLSearchParams(form),
      headers: { accept: "text/html", origin, "content-type": "application/x-www-form-urlencoded",
        cookie: `__Host-studenthub_session=${actor.repeat(43)}`, ...headers },
    });
}

export function fields(html: string): Record<string, string> {
  return Object.fromEntries([...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map(([, name, value]) =>
    [name!, value!.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")]));
}
