import { WEBHOOK_EVENTS, type WebhookEvent } from "./webhooks.js";

/**
 * The analytics event bus (release matrix A-29, X3), built dormant.
 *
 * Legacy's EventManager::track sent each event, with whatever traits the caller passed (profile PII and ticket text
 * included), to Mixpanel, Segment, SQS and matching webhook rows, with no consent check and no field allow-list
 * (docs/parity/platform-ops-and-integrations.md §6.1). Here every analytics event goes through one function,
 * `publish`, and three rules hold before anything could leave:
 *
 * - **One sink, off unless switched on.** PostHog is the only analytics sink: the owner chose it on 2026-12-20 (decisions
 *   D-OP1/D5), and it replaces legacy's Mixpanel (INT-17) and Segment (INT-18). It is off as committed. Only the deployment's
 *   own settings switch it on (`posthog-sink.ts`, `analyticsSinksFromEnv`); no key is in the repository. An off sink is
 *   never handed an event, and its consent is not even looked up.
 * - **Identifiers only.** An event carries its legacy event name, when it happened and the StudentHub id of its subject,
 *   nothing else. Personal and free-text fields (name, email, age, gender, university, country, ticket, chat or message
 *   text, and the rest of FORBIDDEN_ANALYTICS_FIELDS) are refused by name, and any other field is refused as not
 *   allowed. This and the consent rule below are decision D5 ("only identifiers, only with consent"); the owner's
 *   answer named the service, and these rules stay in force for it.
 * - **No consent, no event.** A sink that is on is still handed an event only for a subject with an analytics consent
 *   record. StudentHub keeps no such records yet (NO_CONSENT_RECORDS), so nothing would be sent even with a sink on.
 *
 * There is no SDK, credential or network call here: a sink is reached only through an injected `AnalyticsSinkAdapter`.
 * The PostHog adapter (`posthog-sink.ts`) exists, but nothing in StudentHub publishes events through it yet. Webhooks (A-23) are not analytics and do not go through this bus.
 */

export type AnalyticsSinkId = "posthog";
export interface AnalyticsSink {
  readonly id: AnalyticsSinkId;
  readonly name: string;
  /** The integration register entries (A-27) of the legacy services this sink replaces. */
  readonly replaces: readonly ("INT-17" | "INT-18")[];
  /** Off as committed; only the deployment's settings switch it on (`analyticsSinksFromEnv`). */
  readonly enabled: boolean;
}
/** PostHog as committed: off. */
export const POSTHOG_SINK: AnalyticsSink = Object.freeze({ id: "posthog", name: "PostHog", replaces: Object.freeze(["INT-17", "INT-18"] as const), enabled: false });
export const ANALYTICS_SINKS: readonly AnalyticsSink[] = Object.freeze([POSTHOG_SINK]);

/** The events analytics may name: legacy's own event names, less the webhook-only test call. */
export const ANALYTICS_EVENTS: readonly Exclude<WebhookEvent, "Test event">[] = Object.freeze(
  WEBHOOK_EVENTS.filter((event): event is Exclude<WebhookEvent, "Test event"> => event !== "Test event"));
export type AnalyticsEvent = typeof ANALYTICS_EVENTS[number];

/** Every field an analytics event may carry. Nothing else reaches a sink. */
export const ANALYTICS_FIELDS = Object.freeze(["event", "occurredAt", "subjectId"] as const);
export type AnalyticsField = typeof ANALYTICS_FIELDS[number];

/**
 * Fields refused by name. Legacy sent these (profile traits on profile events, ticket text on ticket events); they are
 * named so a refusal says why, and so a field can never be both allowed and forbidden.
 */
export const FORBIDDEN_ANALYTICS_FIELDS = Object.freeze([
  "name", "firstName", "lastName", "displayName", "nameAr", "email", "phone", "mobile", "age", "birthDate", "dateOfBirth",
  "gender", "university", "country", "nationality", "civilId", "address", "description", "ticketDescription", "text", "body",
  "message", "chat", "note", "comment",
] as const);

export interface AnalyticsPayload {
  readonly event: AnalyticsEvent;
  /** ISO 8601 in UTC, to the millisecond. */
  readonly occurredAt: string;
  /** The StudentHub id of the record the event is about (a person, company, request, transfer...). */
  readonly subjectId: string;
}
export type AnalyticsRefusal =
  | { readonly status: "refused"; readonly reason: "forbidden_field" | "field_not_allowed"; readonly field: string }
  | { readonly status: "refused"; readonly reason: "unknown_event" | "bad_time" | "bad_subject" | "missing_field"; readonly field: AnalyticsField };

const SUBJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const forbidden = new Set<string>(FORBIDDEN_ANALYTICS_FIELDS.map((f) => f.toLowerCase())), allowed = new Set<string>(ANALYTICS_FIELDS);

/** True when no field is both allowed and forbidden; checked at load and by the tests. */
export function analyticsPolicyHolds(fields: readonly string[] = ANALYTICS_FIELDS, refused: readonly string[] = FORBIDDEN_ANALYTICS_FIELDS): boolean {
  const named = new Set(refused.map((f) => f.toLowerCase()));
  return fields.every((f) => !named.has(f.toLowerCase()));
}
if (!analyticsPolicyHolds()) throw new Error("analytics policy: a field is both allowed and forbidden");

/**
 * The one way to build an analytics payload: the input is checked field by field (forbidden names first, then anything
 * not allowed, case-insensitively), then each allowed field's value. The payload holds the allowed fields only.
 */
export function analyticsPayload(input: Readonly<Record<string, unknown>>): AnalyticsPayload | AnalyticsRefusal {
  const keys = Object.keys(input);
  for (const key of keys) if (forbidden.has(key.toLowerCase())) return { status: "refused", reason: "forbidden_field", field: key };
  for (const key of keys) if (!allowed.has(key)) return { status: "refused", reason: "field_not_allowed", field: key };
  for (const field of ANALYTICS_FIELDS) if (input[field] === undefined) return { status: "refused", reason: "missing_field", field };
  const { event, occurredAt, subjectId } = input;
  if (typeof event !== "string" || !(ANALYTICS_EVENTS as readonly string[]).includes(event)) return { status: "refused", reason: "unknown_event", field: "event" };
  // A string can match the pattern and still name no instant (month 13, hour 25): Date.parse gives NaN, and formatting
  // NaN would throw. It is refused as a bad time like any other.
  const parsed = typeof occurredAt === "string" && ISO_UTC.test(occurredAt) ? Date.parse(occurredAt) : Number.NaN;
  if (typeof occurredAt !== "string" || !Number.isFinite(parsed) || new Date(parsed).toISOString() !== occurredAt) return { status: "refused", reason: "bad_time", field: "occurredAt" };
  if (typeof subjectId !== "string" || !SUBJECT_ID.test(subjectId)) return { status: "refused", reason: "bad_subject", field: "subjectId" };
  return Object.freeze({ event: event as AnalyticsEvent, occurredAt, subjectId });
}

/** Whether a subject has an analytics consent record. */
export interface AnalyticsConsent {
  hasConsent(subjectId: string): Promise<boolean>;
}
/** StudentHub keeps no analytics consent records yet, so no subject has consent. */
export const NO_CONSENT_RECORDS: AnalyticsConsent = Object.freeze({ async hasConsent() { return false; } });

/** The only way out to a sink. No production adapter exists; tests pass a fake. */
export interface AnalyticsSinkAdapter {
  deliver(sink: AnalyticsSinkId, payload: AnalyticsPayload): Promise<void>;
}

/** What happened at one sink: off (never handed the event), no consent, handed over, or the adapter failed. */
export type AnalyticsSinkOutcome = "sink_off" | "no_consent" | "sent" | "failed";
export type AnalyticsPublishResult =
  | AnalyticsRefusal
  | { readonly status: "checked"; readonly payload: AnalyticsPayload; readonly sinks: readonly { readonly sink: AnalyticsSinkId; readonly outcome: AnalyticsSinkOutcome }[] };

/**
 * Checks one event and offers it to each registered sink. An off sink is skipped before consent is looked up; consent
 * is looked up at most once per event; an on sink with no adapter counts as off. An adapter failure is contained to
 * its sink. The registry, consent and adapter default to the dormant ones, so by default nothing is sent.
 */
export async function publishAnalyticsEvent(input: Readonly<Record<string, unknown>>, deps: {
  readonly sinks?: readonly AnalyticsSink[];
  readonly consent?: AnalyticsConsent;
  readonly adapter?: AnalyticsSinkAdapter;
} = {}): Promise<AnalyticsPublishResult> {
  const payload = analyticsPayload(input);
  if ("status" in payload) return payload;
  const sinks = deps.sinks ?? ANALYTICS_SINKS, consent = deps.consent ?? NO_CONSENT_RECORDS;
  let consented: boolean | undefined;
  const outcomes: { sink: AnalyticsSinkId; outcome: AnalyticsSinkOutcome }[] = [];
  for (const sink of sinks) {
    if (!sink.enabled || !deps.adapter) { outcomes.push({ sink: sink.id, outcome: "sink_off" }); continue; }
    consented ??= await consent.hasConsent(payload.subjectId);
    if (!consented) { outcomes.push({ sink: sink.id, outcome: "no_consent" }); continue; }
    try { await deps.adapter.deliver(sink.id, payload); outcomes.push({ sink: sink.id, outcome: "sent" }); }
    catch { outcomes.push({ sink: sink.id, outcome: "failed" }); }
  }
  return Object.freeze({ status: "checked", payload, sinks: Object.freeze(outcomes) });
}
