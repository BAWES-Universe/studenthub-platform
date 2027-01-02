import type { AuthzStore } from "@studenthub/contracts";
import type { SessionStore } from "@studenthub/login-contract";
import { DEFAULT_OPERATOR_ORG_IDS } from "@studenthub/organizations";
import {
  ANALYTICS_EVENTS, ANALYTICS_FIELDS, ANALYTICS_SINKS, FORBIDDEN_ANALYTICS_FIELDS, NO_CONSENT_RECORDS, publishAnalyticsEvent,
  type AnalyticsPayload, type AnalyticsSink, type AnalyticsSinkAdapter, type AnalyticsSinkId, type AnalyticsSinkOutcome,
} from "../../../../packages/comms/src/event-bus.js";
import type { GatewayRouteContext } from "../routes/context.js";
import { wantsHtml } from "../web-ui.js";
import { platformShell } from "./shell.js";

/**
 * Platform events (release matrix A-29): the analytics event bus as an operator admin sees it, read-only and dormant.
 * The page shows the one sink (PostHog, the owner's choice under decisions D-OP1/D5, which replaces legacy's Mixpanel and
 * Segment) and whether this deployment's settings switch it on, the consent rule (no event without a consent record;
 * none exist yet), the fields an event may carry and the fields refused by name (D5), and legacy's event names.
 * `?preview=<event name>` runs one synthetic event through the bus itself, with this deployment's sinks and an adapter
 * that never delivers, and shows the payload it would carry and what each sink did with it. Nothing is read from or
 * written to the database, no sink can be switched on here, and no event leaves StudentHub.
 *
 * Only an admin at an operator organization is answered, checked on every request; anyone else, signed out included,
 * and any other method or query get the gateway's unknown-path answer (the handler returns false).
 */
export const PLATFORM_EVENTS_PATH = "/platform/events";
/** The synthetic event a preview runs through the bus: a fixed time and a made-up id, never a real record. */
export const PREVIEW_SAMPLE = Object.freeze({ occurredAt: "2026-01-01T00:00:00.000Z", subjectId: "example-subject-id" });

export interface PlatformEventsPreview {
  readonly event: string;
  readonly payload: AnalyticsPayload;
  readonly sinks: readonly { readonly sink: AnalyticsSinkId; readonly outcome: AnalyticsSinkOutcome }[];
}
export interface PlatformEventsView {
  readonly sinks: readonly AnalyticsSink[];
  readonly consent: { readonly required: true; readonly records: 0 };
  readonly allowedFields: readonly string[];
  readonly forbiddenFields: readonly string[];
  readonly events: readonly string[];
  readonly preview?: PlatformEventsPreview;
}
export interface PlatformEvents {
  /** The bus for an admin at an operator organization (with the preview when asked); null for anyone else. */
  open(sessionId: string | undefined, previewEvent?: string): Promise<PlatformEventsView | null>;
}

/** The preview's adapter: it is never meant to be reached (no consent records exist), and refuses if it ever is. */
export const PREVIEW_NEVER_DELIVERS: AnalyticsSinkAdapter = Object.freeze({ async deliver() { throw new Error("a preview never delivers"); } });

export function createPlatformEvents(deps: {
  readonly sessions: Pick<SessionStore, "get">;
  readonly authz: Pick<AuthzStore, "listGrantsForPrincipal">;
  /** This deployment's sinks (`analyticsSinksFromEnv`); the committed, off registry by default. */
  readonly sinks?: readonly AnalyticsSink[];
}): PlatformEvents {
  const sinks = deps.sinks ?? ANALYTICS_SINKS;
  return {
    async open(sessionId, previewEvent) {
      const session = sessionId ? await deps.sessions.get(sessionId) : undefined;
      if (!session) return null;
      const grants = await deps.authz.listGrantsForPrincipal(session.personId);
      if (!grants.some(g => g.role === "admin" && (DEFAULT_OPERATOR_ORG_IDS as readonly string[]).includes(g.orgId))) return null;
      const view = { sinks, consent: { required: true, records: 0 } as const, allowedFields: ANALYTICS_FIELDS,
        forbiddenFields: FORBIDDEN_ANALYTICS_FIELDS, events: ANALYTICS_EVENTS };
      if (previewEvent === undefined) return view;
      // The preview goes through the bus with this deployment's sinks, no consent records and an adapter that never
      // delivers: an off sink reads as off, a switched-on one as having no consent record.
      const result = await publishAnalyticsEvent({ event: previewEvent, ...PREVIEW_SAMPLE }, { sinks, consent: NO_CONSENT_RECORDS, adapter: PREVIEW_NEVER_DELIVERS });
      if (result.status !== "checked") return null;
      return { ...view, preview: { event: result.payload.event, payload: result.payload, sinks: result.sinks } };
    },
  };
}

const escapeHtml = (v: string) => v.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
export const OUTCOME_LABELS: Readonly<Record<AnalyticsSinkOutcome, string>> = {
  sink_off: "Not sent: this service is off",
  no_consent: "Not sent: no consent record",
  sent: "Sent",
  failed: "Not delivered",
};
const previewLink = (event: string) => `${PLATFORM_EVENTS_PATH}?preview=${encodeURIComponent(event)}`;

function render(v: PlatformEventsView): string {
  const e = escapeHtml;
  const sinks = v.sinks.map(s => `<tr><th scope="row">${e(s.name)}</th><td>${s.enabled ? "On" : "<strong>Off</strong>"}</td><td>${s.replaces.map(id => `<a class="text-link" href="/platform/integrations/${e(id)}">${e(id)}</a>`).join(", ")}</td></tr>`).join("");
  const on = v.sinks.some(s => s.enabled);
  const status = on
    ? `<p class="status-warn" role="status">PostHog is switched on. No event is sent yet: an event needs its subject's consent record, and StudentHub has none.</p>`
    : `<p class="status-warn" role="status">Analytics is off. PostHog is the analytics service the owner chose, and it is switched off here. No event leaves StudentHub until it is switched on and consent records exist.</p>`;
  const preview = v.preview ? `<section aria-labelledby="preview-title"><h2 id="preview-title">Preview: ${e(v.preview.event)}</h2>
    <p>A made-up event run through the bus as it is now. Nothing was sent.</p>
    <div class="directory-table"><table><caption>What the event would carry</caption><thead><tr><th scope="col">Field</th><th scope="col">Value</th></tr></thead><tbody>${Object.entries(v.preview.payload).map(([k, x]) => `<tr><th scope="row"><code>${e(k)}</code></th><td><code>${e(String(x))}</code></td></tr>`).join("")}</tbody></table></div>
    <div class="directory-table"><table><caption>What each service did with it</caption><thead><tr><th scope="col">Service</th><th scope="col">Result</th></tr></thead><tbody>${v.preview.sinks.map(s => `<tr><th scope="row">${e(v.sinks.find(x => x.id === s.sink)?.name ?? s.sink)}</th><td>${e(OUTCOME_LABELS[s.outcome])}</td></tr>`).join("")}</tbody></table></div>
    <p><a class="text-link" href="${PLATFORM_EVENTS_PATH}">Back to events</a></p></section>` : "";
  const events = v.events.map(x => `<li><a class="text-link" href="${e(previewLink(x))}">${e(x)}</a></li>`).join("");
  return `<main id="main" class="profile-main"><h1>Events</h1>
    ${status}
    ${preview}
    <div class="directory-table"><table><caption>Analytics services</caption><thead><tr><th scope="col">Service</th><th scope="col">State</th><th scope="col">Replaces</th></tr></thead><tbody>${sinks}</tbody></table></div>
    <h2>Consent</h2><p>No event is sent about a person or company without their analytics consent record. StudentHub has no consent records yet, so no event would be sent even with a service on.</p>
    <h2>What an event may carry</h2><ul>${v.allowedFields.map(f => `<li><code>${e(f)}</code></li>`).join("")}</ul>
    <h2>Refused by name</h2><p>An event with any of these fields, or any field not listed above, is refused before any service sees it.</p><ul>${v.forbiddenFields.map(f => `<li><code>${e(f)}</code></li>`).join("")}</ul>
    <h2>Events</h2><p>The old platform's event names. Choose one to preview what it would carry.</p><ul>${events}</ul>
    <p><a class="text-link" href="/platform/integrations">Integrations</a></p></main>`;
}

const sessionCookie = (header: string | undefined) => {
  for (const part of header?.split(";") ?? []) {
    const [key, ...rest] = part.trim().split("=");
    const value = rest.join("=");
    if (key === "__Host-studenthub_session" && /^[A-Za-z0-9_-]{43}$/.test(value)) return value;
  }
  return undefined;
};

/** GET or HEAD on the events page, with at most one `preview` and nothing else in the query; false otherwise. */
export async function handlePlatformEvents(ctx: GatewayRouteContext): Promise<boolean> {
  const { request, response } = ctx;
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  const url = new URL(request.url ?? "/", "http://gateway.invalid");
  if (url.pathname !== PLATFORM_EVENTS_PATH) return false;
  const keys = [...url.searchParams.keys()];
  if (keys.some(k => k !== "preview") || keys.length > 1) return false;
  const previewEvent = url.searchParams.get("preview") ?? undefined;
  const service = ctx.login?.platformEvents;
  if (!service) return false;
  const view = await service.open(sessionCookie(request.headers.cookie), previewEvent);
  if (!view) return false;
  if (wantsHtml(request.headers.accept)) { ctx.writeHtml(response, 200, ctx.pageDocument(view.preview ? `Preview: ${view.preview.event}` : "Events", platformShell("events", render(view), !view.preview)), { "cache-control": "no-store", vary: "Accept" }); return true; }
  response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", vary: "Accept" });
  response.end(request.method === "HEAD" ? undefined : JSON.stringify({ status: "ok", ...view }));
  return true;
}
