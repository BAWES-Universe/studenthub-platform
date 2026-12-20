import { ANALYTICS_SINKS, POSTHOG_SINK, type AnalyticsSink, type AnalyticsSinkAdapter } from "./event-bus.js";

/**
 * PostHog, the analytics service the owner chose (2026-12-20, decisions D-OP1/D5), as the event bus's one sink.
 *
 * - **Off unless the deployment switches it on.** `ANALYTICS_POSTHOG=on` switches it on, and then `POSTHOG_HOST` and
 *   `POSTHOG_PROJECT_KEY` must both be valid. Unset, empty or `off` leaves it off, whatever else is set. Any other value,
 *   or `on` with a missing or malformed host or key, stops start-up with an error that names the setting, never its
 *   value. No key is in the repository.
 * - **Identifiers only.** The adapter sends the bus's checked payload and nothing else: the event name, its time and
 *   the subject's StudentHub id as PostHog's `distinct_id`. The one property, `$process_person_profile: false`, tells
 *   PostHog not to build a person profile. Consent is checked by the bus before the adapter is ever called.
 * - **Nothing publishes through it yet.** No StudentHub code calls the bus with this adapter; the Events page's preview
 *   never delivers. Calling it is a later, separate step.
 *
 * The adapter takes `fetch` as a dependency, so tests never reach the network.
 */
export const POSTHOG_ENV = Object.freeze({ switch: "ANALYTICS_POSTHOG", host: "POSTHOG_HOST", key: "POSTHOG_PROJECT_KEY" } as const);

export interface PostHogSettings {
  /** The capture host's origin, https only, e.g. the region's ingestion host or the deployment's own proxy. */
  readonly origin: string;
  readonly projectKey: string;
}

/** A PostHog project key: `phc_` and then letters, digits, `_` or `-`. */
const PROJECT_KEY = /^phc_[A-Za-z0-9_-]{20,100}$/;

/** The PostHog settings when the deployment switches it on; undefined when it is off. Throws on a bad setting. */
export function postHogSettingsFromEnv(env: Readonly<Record<string, string | undefined>>): PostHogSettings | undefined {
  const flag = env[POSTHOG_ENV.switch];
  if (flag === undefined || flag === "" || flag === "off") return undefined;
  if (flag !== "on") throw new Error(`${POSTHOG_ENV.switch} must be on or off`);
  const host = env[POSTHOG_ENV.host], key = env[POSTHOG_ENV.key];
  let url: URL | undefined;
  try { url = host ? new URL(host) : undefined; } catch { url = undefined; }
  if (!url || url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash || host !== url.origin)
    throw new Error(`${POSTHOG_ENV.host} must be an https origin with no path, query or credentials when ${POSTHOG_ENV.switch} is on`);
  if (!key || !PROJECT_KEY.test(key)) throw new Error(`${POSTHOG_ENV.key} must be a PostHog project key when ${POSTHOG_ENV.switch} is on`);
  return Object.freeze({ origin: url.origin, projectKey: key });
}

/** The bus's sinks for this deployment: PostHog on only when its settings switch it on. */
export function analyticsSinksFromEnv(env: Readonly<Record<string, string | undefined>>): readonly AnalyticsSink[] {
  return postHogSettingsFromEnv(env) ? Object.freeze([Object.freeze({ ...POSTHOG_SINK, enabled: true })]) : ANALYTICS_SINKS;
}

/** The PostHog capture endpoint for one event. */
export const POSTHOG_CAPTURE_PATH = "/i/v0/e/";

/** Sends one checked payload to PostHog's capture endpoint. A non-2xx answer, a redirect or a timeout is a failure. */
export function createPostHogAdapter(settings: PostHogSettings, deps: {
  readonly fetch: (url: string, init: RequestInit) => Promise<Pick<Response, "ok" | "status">>;
  readonly timeoutMs?: number;
}): AnalyticsSinkAdapter {
  const url = `${settings.origin}${POSTHOG_CAPTURE_PATH}`;
  const adapter: AnalyticsSinkAdapter = {
    async deliver(sink, payload) {
      if (sink !== "posthog") throw new Error("the PostHog adapter delivers only to PostHog");
      const body = JSON.stringify({ api_key: settings.projectKey, event: payload.event, distinct_id: payload.subjectId,
        timestamp: payload.occurredAt, properties: { $process_person_profile: false } });
      const response = await deps.fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body,
        redirect: "error", signal: AbortSignal.timeout(deps.timeoutMs ?? 5000) });
      if (!response.ok) throw new Error(`PostHog capture answered ${response.status}`);
    },
  };
  return Object.freeze(adapter);
}
