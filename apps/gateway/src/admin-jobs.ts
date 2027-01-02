import type { AuthzStore } from "@studenthub/contracts";
import type { SessionStore } from "@studenthub/login-contract";
import { DEFAULT_OPERATOR_ORG_IDS } from "@studenthub/organizations";
import { isJobMissed,type Job, type JobName,type JobOutcome,type JobRunsStore } from "../../../packages/observability/src/jobs.js";
import { JOB_LABELS, kuwaitTime, OUTCOME_LABELS } from "./platform/operations-page.js";
import { PLATFORM_HOME, platformShell } from "./platform/shell.js";
import { pageDocument } from "./web-ui.js";
export interface JobView {readonly name:JobName;readonly lastRun:null|{readonly startedAt:string;readonly durationMs:number;readonly outcome:JobOutcome};readonly missed:boolean}
export type AdminJobsResult={readonly status:200;readonly body:{readonly jobs:readonly JobView[]}}|{readonly status:404;readonly body:{readonly error:"not_found"}};
export interface AdminJobsPage{open(sessionId:string|undefined):Promise<AdminJobsResult>}
export function createAdminJobs(sessions:Pick<SessionStore,"get">,authz:Pick<AuthzStore,"listGrantsForPrincipal">,store:Pick<JobRunsStore,"latest"|"lastSuccesses">,jobs:readonly Job[],now=()=>new Date()):AdminJobsPage{return{async open(sessionId){const session=sessionId?await sessions.get(sessionId):undefined;if(!session)return{status:404,body:{error:"not_found"}};const grants=await authz.listGrantsForPrincipal(session.personId);if(!grants.some(grant=>grant.role==="admin"&&(DEFAULT_OPERATOR_ORG_IDS as readonly string[]).includes(grant.orgId)))return{status:404,body:{error:"not_found"}};const[latest,successes]=await Promise.all([store.latest(),store.lastSuccesses()]),byName=new Map(latest.map(run=>[run.jobName,run])),at=now();return{status:200,body:{jobs:jobs.map(job=>{const run=byName.get(job.name);return{name:job.name,lastRun:run?{startedAt:run.startedAt.toISOString(),durationMs:run.durationMs,outcome:run.outcome}:null,missed:isJobMissed(job,successes.get(job.name),at)}})}}}}}
/** The job runs, in the platform pages' frame; `/platform/operations` links here. */
export function renderAdminJobs(result: AdminJobsResult): string {
  if (result.status !== 200) return `<!doctype html><html><head><title>Not found</title></head><body><h1>Not found</h1></body></html>`;
  const rows = result.body.jobs.map(job => `<tr><th scope="row">${JOB_LABELS[job.name]}<span class="field-meta">${job.name}</span></th><td>${job.lastRun ? kuwaitTime(job.lastRun.startedAt) : "Never run"}</td><td>${job.lastRun ? `${job.lastRun.durationMs} ms` : "None"}</td><td>${job.lastRun ? OUTCOME_LABELS[job.lastRun.outcome] : "None"}</td><td>${job.missed ? "<strong>Late</strong>" : "On time"}</td></tr>`).join("");
  return pageDocument("Job details", platformShell("operations", `<main id="main" class="profile-main"><h1>Job details</h1>
    <div class="directory-table platform-table"><table><caption>Each job's last run, Kuwait time</caption><thead><tr><th scope="col">Job</th><th scope="col">Last run</th><th scope="col">Duration</th><th scope="col">Outcome</th><th scope="col">Schedule</th></tr></thead><tbody>${rows}</tbody></table></div>
    <p><a class="text-link" href="${PLATFORM_HOME}">Back to operations</a></p></main>`, false));
}
