import { createHmac, randomUUID } from "node:crypto";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request } from "node:https";
import type { IncomingMessage } from "node:http";
import { isPublicAddress } from "./webhook-address.js";

/**
 * Webhook delivery (contract A-23 slice 2, C-6). Legacy's Webhook::callWebhook posted the event
 * inline in the request that raised it: no signature, no retry, no record, any address. Here:
 *
 * - Each call is queued once per webhook and source event, and the worker's email delivery job,
 *   after its email and within its own time budget, sends what is due, so a slow endpoint never
 *   slows the request that raised the event. A webhook failure is contained and alerted (webhook_failed).
 * - Each call is signed. A webhook's key is derived from WEBHOOK_SIGNING_KEY and the webhook's id,
 *   so no secret is stored with the webhook; the admin page shows the key to give the receiver.
 *   The signature is `v1=` and the hex HMAC-SHA256 of `<timestamp>.<body>` under that key, sent with
 *   the timestamp, so a receiver can refuse a call replayed later.
 * - Every address DNS gives for the host must be public, and the connection goes to the address
 *   that was checked, so a name cannot be pointed at a private address between check and call.
 *   Redirects are not followed.
 * - A call that gets no 2xx is tried again after 1 minute, 5 minutes, 30 minutes and 2 hours, then
 *   given up ("dead"). The log keeps each call's outcome, never its body.
 * - Without WEBHOOK_SIGNING_KEY nothing is sent and calls stay queued: staging never sets it, so
 *   staging never calls anyone (decision record 2026-11-17).
 */
export const WEBHOOK_RETRY_SECONDS = [60, 300, 1800, 7200] as const;
/** Attempts before a call is given up: the first and one after each wait. */
export const WEBHOOK_MAX_ATTEMPTS = WEBHOOK_RETRY_SECONDS.length + 1;
export const WEBHOOK_TIMEOUT_MS = 10_000;
/** How long the unused response body may take to drain once the status is in; then the socket is dropped. */
export const WEBHOOK_BODY_DRAIN_MS = 1_000;
export const WEBHOOK_BATCH = 20;
/** How long one run may spend starting calls; a call started before it ends can still take WEBHOOK_TIMEOUT_MS. */
export const WEBHOOK_BUDGET_MS = 30_000;

export type WebhookFailure = "timeout" | "refused_address" | "network";
export type WebhookResult = { readonly status: number } | { readonly failure: WebhookFailure };
/** One call as the transport makes it. */
export interface WebhookCall { readonly url: string; readonly method: string; readonly headers: Readonly<Record<string, string>>; readonly body: string }
export interface WebhookTransport { send(call: WebhookCall): Promise<WebhookResult> }

/**
 * A queued call the job is sending now. `endpoint` and `method` are the webhook's, null when it was
 * removed or changed since the call was queued (`gone` says which): the call is then given up unsent.
 * The webhook is checked when the run claims the call: an edit made after that does not stop the call,
 * which goes to the destination it was queued for. The run starts calls only within WEBHOOK_BUDGET_MS
 * of claiming them, and a started call can take up to WEBHOOK_TIMEOUT_MS more.
 */
export interface DueDelivery {
  readonly id: string; readonly webhookId: string; readonly event: string; readonly body: string; readonly attempts: number;
  readonly endpoint: string | null; readonly method: string | null; readonly gone?: "webhook_removed" | "webhook_changed" | null;
  /** This claim's token: only it can record the outcome. */
  readonly claim: string;
}
export type DeliveryOutcome = { readonly delivered: string } | { readonly retry: string; readonly at: Date } | { readonly dead: string };
export interface WebhookDeliveryStore {
  /** Up to `limit` due calls, oldest due first, each leased so another worker does not take it while it is sent. */
  claimDue(limit: number, at: Date): Promise<readonly DueDelivery[]>;
  /** Records one attempt (or, for `webhook_removed` and `webhook_changed`, none) and what follows from it, for the claim that sent it only. */
  finish(id: string, outcome: DeliveryOutcome, at: Date, claim: string): Promise<void>;
}

/** A webhook's signing key: HMAC-SHA256 of the webhook id under the master key, so each webhook has its own and none is stored. */
export function webhookKey(master: Buffer, webhookId: string): Buffer {
  return createHmac("sha256", master).update(`studenthub.webhook.v1:${webhookId}`).digest();
}
/** The signature header's value for one call. */
export function webhookSignature(key: Buffer, timestamp: number, body: string): string {
  return `v1=${createHmac("sha256", key).update(`${timestamp}.${body}`).digest("hex")}`;
}
/** The master key from WEBHOOK_SIGNING_KEY (canonical base64 for 32 bytes); undefined when unset. */
export function webhookSigningKey(env: NodeJS.ProcessEnv): Buffer | undefined {
  const raw = env.WEBHOOK_SIGNING_KEY;
  if (raw === undefined) return undefined;
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32 || key.toString("base64") !== raw) throw new Error("WEBHOOK_SIGNING_KEY must be canonical base64 for 32 bytes");
  return key;
}

/** The JSON body of one call: the event, this call's id, when it happened and the event's data (ids, never personal data). */
export function webhookBody(event: string, occurredAt: Date, data: Readonly<Record<string, string | number | boolean | null>>): string {
  return JSON.stringify({ event, occurredAt: occurredAt.toISOString(), data });
}

/** What follows one attempt: delivered on 2xx; otherwise retried after the next wait, or given up after the last attempt. */
export function attemptOutcome(result: WebhookResult, attemptsBefore: number, at: Date): DeliveryOutcome {
  const label = "status" in result ? `http_${result.status}` : result.failure;
  if ("status" in result && result.status >= 200 && result.status <= 299) return { delivered: label };
  const wait = WEBHOOK_RETRY_SECONDS[attemptsBefore];
  return wait === undefined ? { dead: label } : { retry: label, at: new Date(at.getTime() + wait * 1000) };
}

/**
 * The most the email job waits for its webhook step, claim and finish writes included: past it the job
 * stops waiting, reports the step failed and returns, so a stuck database or endpoint never holds email.
 * The step's own work is bounded too: each webhook store query has a statement timeout
 * (WEBHOOK_STATEMENT_TIMEOUT_MS in the Postgres store), each call WEBHOOK_TIMEOUT_MS, and no call
 * starts after the budget or once the step is cancelled.
 */
export const WEBHOOK_STEP_LIMIT_MS = 45_000;

/**
 * How long the worker process waits, before closing the webhook store, for a step the job stopped
 * waiting for: one call in flight (WEBHOOK_TIMEOUT_MS) and its outcome write (pool wait plus query
 * timeout in the Postgres store), with room to spare.
 */
export const WEBHOOK_SETTLE_MS = 30_000;

/**
 * Runs one webhook step and settles within `limitMs`, or at once when `outer` (the job's own cancel)
 * fires: on time with its result, otherwise with an error after cancelling the step through the
 * signal it was given. The job does not wait for the cancelled step. Policy for that step once
 * cancelled: it starts no new call; a call already in flight when it was cancelled still has its
 * outcome recorded by one more write (bounded by the store's statement timeout), so an attempt the
 * receiver may have accepted is counted rather than lost; the calls after it stay leased and are
 * claimed again once their lease runs out.
 */
export function withinWebhookLimit<T>(step: (signal: AbortSignal) => Promise<T>, limitMs = WEBHOOK_STEP_LIMIT_MS, outer?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined, stop: ((reason: string) => void) | undefined;
  const limit = new Promise<never>((_, reject) => {
    stop = reason => { controller.abort(); reject(new Error(reason)); };
    timer = setTimeout(() => stop!(`webhook step passed its ${limitMs} ms limit`), limitMs);
  });
  const cancelled = () => stop!("webhook step cancelled with its job");
  outer?.addEventListener("abort", cancelled, { once: true });
  if (outer?.aborted) cancelled();
  // A step that throws before returning its promise still settles here, with the timer cleared.
  return Promise.race([new Promise<T>(resolve => resolve(step(controller.signal))), limit]).finally(() => { clearTimeout(timer); outer?.removeEventListener("abort", cancelled); });
}

/**
 * Sends up to one batch of due calls; returns how many were attempted. Without a master key nothing
 * is claimed. No call is started after `budgetMs` or once `signal` fires: the rest stay leased and are
 * sent on a later run.
 */
export async function deliverDueWebhooks(store: WebhookDeliveryStore, transport: WebhookTransport, master: Buffer | undefined,
  now: () => Date = () => new Date(), limit = WEBHOOK_BATCH, budgetMs = WEBHOOK_BUDGET_MS, signal?: AbortSignal): Promise<number> {
  if (!master || signal?.aborted) return 0;
  const started = now().getTime(), due = await store.claimDue(limit, now());
  let attempted = 0;
  for (const call of due) {
    if (signal?.aborted || now().getTime() - started >= budgetMs) break;
    if (call.endpoint === null || call.method === null) { await store.finish(call.id, { dead: call.gone === "webhook_changed" ? "webhook_changed" : "webhook_removed" }, now(), call.claim); continue; }
    const timestamp = Math.floor(now().getTime() / 1000);
    const headers = {
      "content-type": "application/json", "user-agent": "StudentHub-Webhooks/1", "x-studenthub-event": call.event, "x-studenthub-delivery": call.id,
      "x-studenthub-timestamp": String(timestamp), "x-studenthub-signature": webhookSignature(webhookKey(master, call.webhookId), timestamp, call.body),
    };
    let result: WebhookResult;
    try { result = await transport.send({ url: call.endpoint, method: call.method, headers, body: call.body }); } catch { result = { failure: "network" }; }
    attempted++;
    await store.finish(call.id, attemptOutcome(result, call.attempts, now()), now(), call.claim);
  }
  return attempted;
}

type Lookup = (host: string, options: { all: true }, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void;

/**
 * The production transport: HTTPS only, every DNS answer public or the call is refused, the socket
 * pinned to the checked address (TLS still verifies the host name), a 10-second limit on the whole
 * call up to the response headers, no redirects, and the response body read and dropped.
 */
export function httpsWebhookTransport(options: { readonly lookup?: Lookup; readonly timeoutMs?: number } = {}): WebhookTransport {
  const resolve = options.lookup ?? (dnsLookup as unknown as Lookup), timeoutMs = options.timeoutMs ?? WEBHOOK_TIMEOUT_MS;
  return { send: call => new Promise<WebhookResult>(done => {
    const url = new URL(call.url);
    if (url.protocol !== "https:") { done({ failure: "refused_address" }); return; }
    const host = url.hostname.replace(/^\[|\]$/g, "");
    let settled = false;
    const finish = (result: WebhookResult) => { if (!settled) { settled = true; clearTimeout(timer); done(result); } };
    const timer = setTimeout(() => { finish({ failure: "timeout" }); req?.destroy(); }, timeoutMs);
    let req: ReturnType<typeof request> | undefined;
    resolve(host, { all: true }, (error, addresses) => {
      if (settled) return;
      if (error || !addresses.length) { finish({ failure: "network" }); return; }
      if (!addresses.every(a => isPublicAddress(a.address))) { finish({ failure: "refused_address" }); return; }
      const pinned = addresses[0]!;
      req = request({ hostname: host, port: url.port || 443, path: `${url.pathname}${url.search}`, method: call.method, servername: isPublicAddress(host) ? undefined : host,
        headers: { ...call.headers, "content-length": String(Buffer.byteLength(call.body)) },
        // The socket gets only the checked answers: all of them when it asks (happy eyeballs can fall back
        // from an unreachable IPv6 address to IPv4), else the first.
        lookup: ((_name: string, opts: { all?: boolean }, cb: (e: null, address: string | LookupAddress[], family?: number) => void) =>
          opts?.all ? cb(null, [...addresses]) : cb(null, pinned.address, pinned.family)) as never }, res => answered(res, finish));
      req.on("error", () => finish({ failure: "network" }));
      req.end(call.body);
    });
  }) };
}

/** A response's headers are in: the status decides the outcome now, so a receiver that answered 2xx and then
 * dropped or stalled its body still accepted the call. The unused body is drained for at most WEBHOOK_BODY_DRAIN_MS. */
export function answered(res: Pick<IncomingMessage, "statusCode" | "on" | "resume" | "destroy">, finish: (result: WebhookResult) => void, drainMs = WEBHOOK_BODY_DRAIN_MS): void {
  finish(res.statusCode && res.statusCode >= 100 && res.statusCode <= 599 ? { status: res.statusCode } : { failure: "network" });
  const drop = setTimeout(() => res.destroy(), drainMs);
  res.on("error", () => undefined); res.on("close", () => clearTimeout(drop)); res.resume();
}

/** A test call's event key and body, queued by an admin from the page. */
export function testCall(at: Date): { readonly eventKey: string; readonly body: string } {
  return { eventKey: `test:${randomUUID()}`, body: webhookBody("Test event", at, { test: true }) };
}
