import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { handleMobileCompat, mobileImplementations, mobileRouteKey, LEGACY_GONE_MESSAGE, LEGACY_NOT_FOUND_MESSAGE, LEGACY_UPDATE_MESSAGE, type MobileCompatOptions } from "../src/mobile-compat/handler.js";
import { MOBILE_ROUTES, type MobileRoute } from "../src/mobile-compat/routes.js";

const INVENTORY = fileURLToPath(new URL("../../../../tools/release-matrix/data/mobile-endpoints.json", import.meta.url));
const NOT_CLAIMED = 599;

// A real HTTP server around the real handler: whatever it does not claim
// answers 599, so a test sees both what it answers and what it leaves alone.
async function serve(options: MobileCompatOptions = {}): Promise<{ readonly server: Server; readonly base: string }> {
  const server = createServer((request, response) => {
    void handleMobileCompat(request, response, options).then((claimed) => {
      if (!claimed) { request.resume(); response.writeHead(NOT_CLAIMED); response.end(); }
    }, () => { response.writeHead(500); response.end(); });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function withServer(options: MobileCompatOptions, body: (base: string) => Promise<void>): Promise<void> {
  const { server, base } = await serve(options);
  try { await body(base); } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
}

const concrete = (route: Pick<MobileRoute, "path">): string => route.path.replace(/\{[a-z_]+\}/g, "42");

async function call(base: string, method: string, path: string, body?: string) {
  const response = await fetch(`${base}${path}`, { method, ...(body === undefined ? {} : { body, headers: { "content-type": "application/json" } }) });
  return { status: response.status, headers: response.headers, text: await response.text() };
}

test("MOBCOMPAT_INVENTORY the route table is the release matrix's mobile inventory", () => {
  const inventory = JSON.parse(readFileSync(INVENTORY, "utf8")) as { endpoints: Array<Record<string, unknown>> };
  const expected = inventory.endpoints.map(({ method, path, target, disposition }) => ({ method, path, target, disposition }));
  assert.deepEqual(MOBILE_ROUTES.map((route) => ({ ...route })), expected, "MOBCOMPAT_INVENTORY routes equal the inventory, in order");
  assert.equal(MOBILE_ROUTES.length, 120);
  assert.equal(new Set(MOBILE_ROUTES.map(mobileRouteKey)).size, MOBILE_ROUTES.length, "MOBCOMPAT_INVENTORY each route is listed once");
});

test("MOBCOMPAT_SCOPE only the legacy /v1 base is claimed", async () => {
  await withServer({}, async (base) => {
    for (const path of ["/", "/auth/login", "/profile", "/v10/auth/login", "/v1x", "/api/v1/auth/login"]) {
      assert.equal((await call(base, "GET", path)).status, NOT_CLAIMED, `MOBCOMPAT_SCOPE ${path} is left to the rest of the gateway`);
    }
    for (const path of ["/v1", "/v1/", "/v1/auth/login"]) {
      assert.notEqual((await call(base, "GET", path)).status, NOT_CLAIMED, `MOBCOMPAT_SCOPE ${path} is claimed`);
    }
  });
});

test("MOBCOMPAT_RETIRE every retired route answers 410 in the legacy error shape", async () => {
  const retired = MOBILE_ROUTES.filter((route) => route.disposition === "retire");
  assert.equal(retired.length, 6);
  await withServer({}, async (base) => {
    for (const route of retired) {
      const result = await call(base, route.method, `/v1${concrete(route)}`);
      assert.equal(result.status, 410, `MOBCOMPAT_RETIRE ${mobileRouteKey(route)} is gone`);
      assert.deepEqual(JSON.parse(result.text), { name: "Gone", message: LEGACY_GONE_MESSAGE, code: 0, status: 410 }, "MOBCOMPAT_RETIRE the body is the legacy error shape");
      assert.equal(result.headers.get("content-type"), "application/json; charset=UTF-8");
      assert.equal(result.headers.get("cache-control"), "no-store");
    }
  });
});

test("MOBCOMPAT_UNBUILT a served or open route without an implementation asks the person to update", async () => {
  const pending = MOBILE_ROUTES.filter((route) => route.disposition !== "retire");
  assert.equal(pending.length, 114);
  await withServer({}, async (base) => {
    for (const route of pending) {
      const result = await call(base, route.method, `/v1${concrete(route)}`, route.method === "GET" || route.method === "DELETE" ? undefined : "{}");
      assert.equal(result.status, 503, `MOBCOMPAT_UNBUILT ${mobileRouteKey(route)} answers 503 until it is built`);
      assert.deepEqual(JSON.parse(result.text), { name: "Service Unavailable", message: LEGACY_UPDATE_MESSAGE, code: 0, status: 503 }, "MOBCOMPAT_UNBUILT the body is the legacy error shape");
    }
  });
});

test("MOBCOMPAT_NOTFOUND what the legacy URL rules would not match answers the legacy 404", async () => {
  await withServer({}, async (base) => {
    for (const [method, path] of [
      ["GET", "/v1"], ["GET", "/v1/"], ["GET", "/v1/unknown"], ["GET", "/v1/auth/login/"], ["GET", "/v1/auth/login/extra"],
      ["POST", "/v1/auth/login"], ["DELETE", "/v1/auth/login"], ["GET", "/v1/chats//"], ["GET", "/v1/AUTH/login"],
      ["PUT", "/v1/tickets/7"], ["GET", "/v1/invitations/accept/7"],
    ] as const) {
      const result = await call(base, method, path);
      assert.equal(result.status, 404, `MOBCOMPAT_NOTFOUND ${method} ${path} is not found`);
      assert.deepEqual(JSON.parse(result.text), { name: "Not Found", message: LEGACY_NOT_FOUND_MESSAGE, code: 0, status: 404 }, "MOBCOMPAT_NOTFOUND the body is the legacy error shape");
    }
  });
});

test("MOBCOMPAT_OPTIONS a preflight on a listed path names its methods", async () => {
  await withServer({}, async (base) => {
    const tickets = await call(base, "OPTIONS", "/v1/tickets");
    assert.equal(tickets.status, 200);
    assert.equal(tickets.headers.get("allow"), "GET, POST, OPTIONS", "MOBCOMPAT_OPTIONS the Allow header lists the inventoried methods");
    assert.equal(tickets.text, "");
    assert.equal((await call(base, "OPTIONS", "/v1/candidate-educations/42")).headers.get("allow"), "DELETE, GET, PATCH, OPTIONS");
    assert.equal((await call(base, "OPTIONS", "/v1/nowhere")).status, 404, "MOBCOMPAT_OPTIONS an unlisted path is not found");
  });
});

test("MOBCOMPAT_DISPATCH an implementation gets its route and decoded segments, literal paths first", async () => {
  const seen: string[] = [];
  const answer = (label: string) => async ({ response, route, params }: Parameters<Parameters<typeof mobileImplementations>[0][string]>[0]) => {
    seen.push(`${label}:${mobileRouteKey(route)}:${JSON.stringify(params)}`);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ label }));
  };
  const implementations = mobileImplementations({
    "GET /candidate-educations/degrees": answer("degrees"),
    "GET /candidate-educations/{id}": answer("education"),
    "GET /requests/applications": answer("applications"),
    "GET /requests/{id}": answer("request"),
    "GET /auth/locate": answer("locate"),
  });
  await withServer({ implementations }, async (base) => {
    assert.deepEqual(JSON.parse((await call(base, "GET", "/v1/candidate-educations/degrees")).text), { label: "degrees" }, "MOBCOMPAT_DISPATCH a literal path wins over {id}");
    assert.deepEqual(JSON.parse((await call(base, "GET", "/v1/requests/applications")).text), { label: "applications" }, "MOBCOMPAT_DISPATCH a literal path wins over {id}");
    assert.deepEqual(JSON.parse((await call(base, "GET", "/v1/candidate-educations/a%20b")).text), { label: "education" });
    assert.deepEqual(JSON.parse((await call(base, "GET", "/v1/requests/9?expand=x")).text), { label: "request" });
    assert.deepEqual(JSON.parse((await call(base, "GET", "/v1/auth/locate")).text), { label: "locate" }, "MOBCOMPAT_DISPATCH an open route answers once it has an implementation");
    assert.equal((await call(base, "GET", "/v1/candidate-educations/%E0%A4%A")).status, 404, "MOBCOMPAT_DISPATCH a segment that does not decode is not found");
    assert.equal((await call(base, "GET", "/v1/countries")).status, 503, "MOBCOMPAT_DISPATCH a route without an implementation still asks to update");
  });
  assert.deepEqual(seen, [
    'degrees:GET /candidate-educations/degrees:{}',
    'applications:GET /requests/applications:{}',
    'education:GET /candidate-educations/{id}:{"id":"a b"}',
    'request:GET /requests/{id}:{"id":"9"}',
    'locate:GET /auth/locate:{}',
  ]);
});

test("MOBCOMPAT_IMPLS an implementation can never widen the legacy surface or revive a retired route", () => {
  const noop = async () => {};
  assert.throws(() => mobileImplementations({ "GET /admin/everything": noop }), /is not an inventoried route/, "MOBCOMPAT_IMPLS an unknown route is refused");
  assert.throws(() => mobileImplementations({ "POST /countries": noop }), /is not an inventoried route/, "MOBCOMPAT_IMPLS a wrong method is refused");
  let retired = "";
  try { mobileImplementations({ "GET /discounts": noop }); } catch (error) { retired = (error as Error).message; }
  assert.match(retired, /is retired/, "MOBCOMPAT_IMPLS a retired route is refused");
  assert.equal(mobileImplementations({ "GET /countries": noop }).size, 1);
});
