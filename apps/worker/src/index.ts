import { Telemetry, telemetryMode, observedJob, createJobRegistry, runJob, JOB_NAMES, writeJobAlert, type JobAlert } from '../../../packages/observability/src/index.js';
import { PostgresJobRunsStore } from '../../../packages/db/src/ops/index.js';
import { PostgresEmailOutboxStore } from '../../../packages/db/src/notifications/index.js';
import {EmailOutboxService,UnconfiguredEmailPort}from'../../../packages/notifications/src/index.js';
import { PostgresFiringSpikeStore, PostgresMorningSummaryStore } from '../../../packages/db/src/reports/index.js';
import { PostgresPersonRemindersStore, PostgresPlacementFeedStore, PostgresRecruitDispatchStore, PostgresTransferInitiatedFeedStore, PostgresTransferPaidFeedStore, PostgresWebhooksStore } from '../../../packages/db/src/comms/index.js';
import { httpsWebhookTransport, webhookSigningKey } from '../../../packages/comms/src/webhook-delivery.js';
import { emailDeliveryWork } from './email-delivery.js';
export { observedJob } from '../../../packages/observability/src/index.js';
import { pathToFileURL } from "node:url";
import { runCivilIdOcrCommand } from "./civil-id-ocr-worker.js";

import { createHealthResponse, type HealthResponse } from "@studenthub/contracts";

export function createWorkerHeartbeat(now: Date = new Date()): HealthResponse {
  return createHealthResponse("worker", now);
}
export { writeJobAlert } from '../../../packages/observability/src/index.js';

const entrypoint = process.argv[1] ? pathToFileURL(process.argv[1]).href : undefined;
if (entrypoint === import.meta.url) {
  const telemetry = new Telemetry(telemetryMode(process.env));
  const store = new PostgresJobRunsStore();
  const emailStore=new PostgresEmailOutboxStore();
  const summaryStore=new PostgresMorningSummaryStore();
  const spikeStore=new PostgresFiringSpikeStore();
  const recruitDispatch=new PostgresRecruitDispatchStore(),placementFeed=new PostgresPlacementFeedStore(),transferPaidFeed=new PostgresTransferPaidFeedStore(),transferInitiatedFeed=new PostgresTransferInitiatedFeedStore();
  const reminders=new PostgresPersonRemindersStore();
  const webhookStore=new PostgresWebhooksStore();
  // A webhook step the email job stopped waiting for may still be recording a sent call: let it finish (bounded) before the store closes.
  let webhooksSettled:()=>Promise<void>=async()=>undefined;
  try {
    const [rawCommand,rawName]=process.argv.slice(2),command=rawCommand??"run",name=rawName??"heartbeat";
    if(command==="civil-id-ocr"){process.exitCode=await runCivilIdOcrCommand();}
    else if(command!=="run"||!JOB_NAMES.includes(name as typeof JOB_NAMES[number])){process.stderr.write("usage: worker run <heartbeat|missed_run_check|email_delivery> | worker civil-id-ocr\n");process.exitCode=1}
    else {const emit=(value:JobAlert)=>writeJobAlert(value),service=new EmailOutboxService(emailStore,new UnconfiguredEmailPort(),false,false),registry=createJobRegistry(store,emit,((work:ReturnType<typeof emailDeliveryWork>)=>{webhooksSettled=work.settled;return work})(emailDeliveryWork({recruitDispatch,placementFeed,transferPaidFeed,transferInitiatedFeed,service,summaryStore,spikeStore,reminders,volumeStore:emailStore,webhooks:{store:webhookStore,transport:httpsWebhookTransport(),master:()=>webhookSigningKey(process.env),failed:()=>emit({code:"webhook_failed",jobName:"email_delivery",owner:"platform-on-call",runbook:"docs/runbooks/alerts.md#webhook_failed"})},alert:()=>emit({code:"email_volume",jobName:"email_delivery",owner:"platform-on-call",runbook:"docs/runbooks/alerts.md#email_volume"})})));const job=registry.find(value=>value.name===name)!;const result=await runJob(job.name==="heartbeat"?{...job,work:async()=>createWorkerHeartbeat()}:job,store,{telemetry,alert:emit});if(result!==undefined)process.stdout.write(`${JSON.stringify(result)}\n`)}
    // Bounded diagnostic drain belongs to CLI shutdown, never a business request.
    await telemetry.snapshot();
  } catch { process.exitCode=1; } finally { await webhooksSettled(); await Promise.all([telemetry.close(),store.close(),emailStore.close(),summaryStore.close(),spikeStore.close(),recruitDispatch.close(),placementFeed.close(),transferPaidFeed.close(),transferInitiatedFeed.close(),reminders.close(),webhookStore.close()]); }
}
