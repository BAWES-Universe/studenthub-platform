import type { IncomingMessage, ServerResponse } from "node:http";
import { MOBILE_COMPAT_BASE, MOBILE_ROUTES, type MobileRoute } from "./routes.js";

// The platform side of the mobile compatibility layer: one handler that owns
// the legacy /v1 base the installed apps call. It answers every inventoried
// route in the legacy API's shapes. A served route answers through its
// implementation, a retired route answers 410, and a route with no
// implementation yet (or an open one) answers 503 asking the person to update
// the app or use the web. Anything the legacy API's strict URL rules would not
// have matched, a wrong method included, answers the legacy 404. Nothing here
// reads a session, a store or a setting: implementations bring their own
// ports.

/** The legacy API's error body (Yii2 ErrorHandler, debug off). */
export interface LegacyErrorBody {
  readonly name: string;
  readonly message: string;
  readonly code: 0;
  readonly status: number;
}

export const LEGACY_NOT_FOUND_MESSAGE = "Page not found.";
export const LEGACY_GONE_MESSAGE = "This feature is no longer available. Please update the app.";
export const LEGACY_UPDATE_MESSAGE = "Please update the app or sign in at studenthub.co.";

const STATUS_NAMES: Readonly<Record<number, string>> = Object.freeze({
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  410: "Gone",
  429: "Too Many Requests",
  503: "Service Unavailable",
});

export function legacyError(status: number, message: string): LegacyErrorBody {
  const name = STATUS_NAMES[status];
  if (name === undefined) throw new Error(`legacy error status ${status} has no name`);
  return { name, message, code: 0, status };
}

const JSON_HEADERS = Object.freeze({
  "cache-control": "no-store",
  "content-type": "application/json; charset=UTF-8",
  "x-content-type-options": "nosniff",
});

export function writeLegacyJson(response: ServerResponse, status: number, body: unknown, extra: Readonly<Record<string, string>> = {}): void {
  response.writeHead(status, { ...JSON_HEADERS, ...extra });
  response.end(JSON.stringify(body));
}

export function writeLegacyError(response: ServerResponse, status: number, message: string): void {
  writeLegacyJson(response, status, legacyError(status, message));
}

export interface MobileCompatRequest {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly route: MobileRoute;
  /** The {name} segments of the route's path, decoded. */
  readonly params: Readonly<Record<string, string>>;
}

export type MobileCompatImplementation = (call: MobileCompatRequest) => Promise<void>;

export interface MobileCompatOptions {
  /** Implementations keyed by "METHOD /path" exactly as the route table writes them. */
  readonly implementations?: ReadonlyMap<string, MobileCompatImplementation>;
}

/**
 * Builds the implementations map, refusing a key that names no inventoried
 * route or names a retired one, so an implementation can never widen the
 * legacy surface or bring a retired route back.
 */
export function mobileImplementations(entries: Readonly<Record<string, MobileCompatImplementation>>): ReadonlyMap<string, MobileCompatImplementation> {
  const known = new Map(MOBILE_ROUTES.map((route) => [mobileRouteKey(route), route] as const));
  for (const key of Object.keys(entries)) {
    const route = known.get(key);
    if (!route) throw new Error(`mobile compatibility: ${key} is not an inventoried route`);
    if (route.disposition === "retire") throw new Error(`mobile compatibility: ${key} is retired`);
  }
  return new Map(Object.entries(entries));
}

export const mobileRouteKey = (route: Pick<MobileRoute, "method" | "path">): string => `${route.method} ${route.path}`;

const SEGMENT = /^\{[a-z_]+\}$/;

function matchPath(template: string, path: string): Record<string, string> | undefined {
  const want = template.split("/");
  const got = path.split("/");
  if (want.length !== got.length) return undefined;
  const params: Record<string, string> = {};
  for (let index = 0; index < want.length; index += 1) {
    const part = want[index]!;
    const value = got[index]!;
    if (SEGMENT.test(part)) {
      if (value === "") return undefined;
      let decoded: string;
      try { decoded = decodeURIComponent(value); } catch { return undefined; }
      params[part.slice(1, -1)] = decoded;
    } else if (part !== value) {
      return undefined;
    }
  }
  return params;
}

/** Every inventoried route whose path matches, in inventory order. */
export function matchMobileRoutes(path: string): ReadonlyArray<{ readonly route: MobileRoute; readonly params: Readonly<Record<string, string>> }> {
  const matches: Array<{ route: MobileRoute; params: Record<string, string> }> = [];
  for (const route of MOBILE_ROUTES) {
    const params = matchPath(route.path, path);
    if (params) matches.push({ route, params });
  }
  return matches;
}

/** Literal segments win over {name} segments, as the legacy URL rules list them first. */
function specificity(route: MobileRoute): number {
  return route.path.split("/").filter((part) => part !== "" && !SEGMENT.test(part)).length;
}

export async function handleMobileCompat(request: IncomingMessage, response: ServerResponse, options: MobileCompatOptions = {}): Promise<boolean> {
  const pathname = new URL(request.url ?? "/", "http://gateway.invalid").pathname;
  if (pathname !== MOBILE_COMPAT_BASE && !pathname.startsWith(`${MOBILE_COMPAT_BASE}/`)) return false;
  const path = pathname.slice(MOBILE_COMPAT_BASE.length);
  const method = (request.method ?? "GET").toUpperCase();
  const matches = matchMobileRoutes(path);
  if (method === "OPTIONS" && matches.length > 0) {
    request.resume();
    const allow = [...new Set(matches.map(({ route }) => route.method)), "OPTIONS"].join(", ");
    response.writeHead(200, { "cache-control": "no-store", allow, "content-length": "0" });
    response.end();
    return true;
  }
  const candidates = matches.filter(({ route }) => route.method === method);
  const best = candidates.sort((a, b) => specificity(b.route) - specificity(a.route))[0];
  if (!best) {
    request.resume();
    writeLegacyError(response, 404, LEGACY_NOT_FOUND_MESSAGE);
    return true;
  }
  if (best.route.disposition === "retire") {
    request.resume();
    writeLegacyError(response, 410, LEGACY_GONE_MESSAGE);
    return true;
  }
  const implementation = options.implementations?.get(mobileRouteKey(best.route));
  if (!implementation) {
    request.resume();
    writeLegacyError(response, 503, LEGACY_UPDATE_MESSAGE);
    return true;
  }
  await implementation({ request, response, route: best.route, params: best.params });
  return true;
}
