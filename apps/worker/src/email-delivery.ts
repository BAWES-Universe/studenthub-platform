import { deliverAndCheckVolume, type EmailVolumeCrossing, type EmailVolumeStore } from '../../../packages/notifications/src/index.js';
import { deliverWithDailyStaffEmails } from '../../../packages/reports/src/index.js';
import { dispatchRecruitThenDeliver, type RecruitDispatchPort } from '../../../packages/comms/src/recruit-dispatch.js';
import { dispatchPlacementsThen, type PlacementFeedPort } from '../../../packages/comms/src/placement-feed.js';
import { queuePersonRemindersThenDeliver, type PersonRemindersPort } from '../../../packages/comms/src/person-reminders.js';
import { deliverDueWebhooks, withinWebhookLimit, WEBHOOK_BATCH, WEBHOOK_BUDGET_MS, WEBHOOK_SETTLE_MS, WEBHOOK_STEP_LIMIT_MS, type WebhookDeliveryStore, type WebhookTransport } from '../../../packages/comms/src/webhook-delivery.js';

type Delivery = Parameters<typeof deliverWithDailyStaffEmails>;

/**
 * The `email_delivery` job's work, exactly as the worker runs it: dispatch waiting placement events
 * and confirmed payments to the feed and waiting recruit events,
 * queue the daily staff emails and the person reminders when the worker can deliver (queueing
 * records the day for good, so a worker that would mark them not sent leaves them due), deliver one batch of due email
 * (`processDue`'s default size, oldest due first), then check the day's volume. An email queued
 * by this run goes out in this run if it fits the batch, otherwise in the next runs, in order.
 * Then, when `webhooks` is given, one batch of due webhook calls (A-23): after the email, so a slow
 * endpoint never holds email back, and only with a signing key, so staging never calls anyone. The job
 * waits for that step at most `limitMs` (WEBHOOK_STEP_LIMIT_MS), database writes included, then
 * cancels it and returns (at once when the job itself is cancelled), so a stuck webhook claim or finish
 * never keeps the email tick open. See withinWebhookLimit for what the cancelled step still does.
 */
export function emailDeliveryWork(deps: {
  readonly recruitDispatch: RecruitDispatchPort;
  readonly placementFeed: PlacementFeedPort;
  readonly transferPaidFeed: PlacementFeedPort;
  readonly transferInitiatedFeed: PlacementFeedPort;
  readonly service: Delivery[0];
  readonly summaryStore: Delivery[1];
  readonly spikeStore: Delivery[2];
  readonly reminders: PersonRemindersPort;
  readonly volumeStore: EmailVolumeStore;
  readonly alert: (crossing: EmailVolumeCrossing) => void | Promise<void>;
  /**
   * Webhook calls (A-23); `master` reads WEBHOOK_SIGNING_KEY (undefined to send nothing) when this job runs.
   * Any webhook failure (a malformed key, the store, the transport) is contained: it goes to `failed`
   * (the worker alerts webhook_failed) and never fails this job or its email. No call starts after `budgetMs`;
   * the job stops waiting for the step after `limitMs`.
   */
  readonly webhooks?: {
    readonly store: WebhookDeliveryStore; readonly transport: WebhookTransport; readonly master: () => Buffer | undefined;
    readonly failed: (error: unknown) => void | Promise<void>; readonly budgetMs?: number; readonly limitMs?: number; readonly settleMs?: number;
  };
  /** The clock; tests pin it. */
  readonly now?: () => Date;
}): ((signal?: AbortSignal) => Promise<number>) & { readonly settled: () => Promise<void> } {
  const { service } = deps, now = deps.now ?? (() => new Date());
  const delivery = { production: service.production, configured: service.configured,
    processDue: () => service.production && service.configured ? queuePersonRemindersThenDeliver(deps.reminders, () => service.processDue(), now) : service.processDue() };
  const webhooks = deps.webhooks;
  // The latest webhook step, even one the job stopped waiting for: `settled` lets the process keep the
  // store open until that step's last outcome write is done, so a sent call is recorded, not repeated.
  let running: Promise<unknown> = Promise.resolve();
  const work = async (signal?: AbortSignal) => {
    // The webhook step runs even when the email stage fails; that failure is then rethrown as before.
    let sent = 0, emailFailed = false, emailError: unknown;
    try { sent = await email(); } catch (error) { emailFailed = true; emailError = error; }
    if (webhooks) {
      try { await withinWebhookLimit(step => { const run = deliverDueWebhooks(webhooks.store, webhooks.transport, webhooks.master(), now, WEBHOOK_BATCH, webhooks.budgetMs ?? WEBHOOK_BUDGET_MS, step); running = run.catch(() => undefined); return run; }, webhooks.limitMs ?? WEBHOOK_STEP_LIMIT_MS, signal); }
      catch (error) {
        // Reported, never awaited: a reporter that hangs or fails must not hold the email tick or hide its error.
        try { const reported = webhooks.failed(error); if (reported) reported.catch(() => undefined); } catch { /* the alert path failing must not fail the email job either */ }
      }
    }
    if (emailFailed) throw emailError;
    return sent;
  };
  /** Waits, at most `settleMs` (WEBHOOK_SETTLE_MS), for the latest webhook step to finish; never rejects. The job itself never waits for this. */
  const settled = async (): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([running, new Promise<void>(resolve => { timer = setTimeout(resolve, webhooks?.settleMs ?? WEBHOOK_SETTLE_MS); })]);
    clearTimeout(timer);
  };
  return Object.assign(work, { settled });
  function email() { return deliverAndCheckVolume(
    () => dispatchPlacementsThen(deps.placementFeed, () => dispatchPlacementsThen(deps.transferPaidFeed, () => dispatchPlacementsThen(deps.transferInitiatedFeed, () => dispatchRecruitThenDeliver(deps.recruitDispatch, () => deliverWithDailyStaffEmails(delivery, deps.summaryStore, deps.spikeStore, now), now), now), now), now),
    deps.volumeStore, deps.alert, now); }
}
