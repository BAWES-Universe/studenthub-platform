import { createHmac } from "node:crypto";
import pg from "pg";
import type { AuthzStore } from "@studenthub/contracts";
import { PostgresStaffMessagesStore, PostgresWebhooksStore } from "@studenthub/db/comms";
import { PostgresEmailOutboxStore } from "@studenthub/db/notifications";
import { PostgresWorkStaffTimeStore } from "@studenthub/db/work";
import { PostgresAccessGrantsStore } from "@studenthub/db/access";
import { PostgresCampaignsStore, PostgresCandidateStatisticsStore, PostgresEvaluationBankStore, PostgresRevenueStore, PostgresFiringSpikeStore, PostgresIdCardsStore, PostgresMorningSummaryStore, PostgresStatisticsStore } from "@studenthub/db/reports";
import { DEFAULT_OPERATOR_ORG_IDS, type OrganizationDirectory } from "@studenthub/organizations";
import { CampaignsService, CandidateEvaluationReportsService, CandidateEvaluationsService, CandidateStatisticsService, EvaluationBankService, RevenueService, CertificatesService, IdCardsService, IdCardVerifier, MorningSummaryService, OperationsService, RecruiterActivityService, StatisticsService, FiringHitMapService, type IdCardPhotoSource, type StatisticsCompanies, type IdCardPublicPhotoSource } from "../../../../packages/reports/src/index.js";
import { openPersonalPhotoSourceFromEnv } from "../../../../packages/private-documents/src/personal-photo-source.js";
import { StaffMessagesService } from "../../../../packages/comms/src/staff-messages.js";
import { WebhooksService, type WebhooksStore } from "../../../../packages/comms/src/webhooks.js";
import { webhookSigningKey } from "../../../../packages/comms/src/webhook-delivery.js";
import { blockListOf, mayViewFinanceReports, operatorReaderAuthority, parseOperatorReaderPages, parseTrustedProxies } from "../../../../packages/access/src/index.js";
import { hasOperatorStaffGrant } from "../wiring/profile.js";
import { isOperatorAdmin } from "../../../../packages/work/src/staff-time.js";
import { publicCheckLimit } from "../reports/id-cards-http.js";
import type { StaffMessagesHttpService } from "./staff-messages-http.js";

/**
 * The ID card verification key: ID_CARD_VERIFY_KEY, canonical base64 for 32 bytes. Unset means
 * cards print without a QR code and the public check page shows every link as not found.
 */
export function idCardVerifyKey(env: NodeJS.ProcessEnv): Buffer | undefined {
  const raw = env.ID_CARD_VERIFY_KEY;
  if (raw === undefined) return undefined;
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32 || key.toString("base64") !== raw) throw new Error("ID_CARD_VERIFY_KEY must be canonical base64 for 32 bytes");
  return key;
}

/**
 * Company totals for the statistics page, read through the organizations directory as the
 * viewer, under the operator grant they hold (staff, else admin), so the counts match the
 * company list they can open. Undefined when the directory answers neither.
 */
export function directoryCompanyCounts(directory: Pick<OrganizationDirectory, "listOrganizations">): StatisticsCompanies {
  return { async counts(viewer) {
    for (const role of ["staff", "admin"]) {
      const list = (status?: "active") => directory.listOrganizations({ principalId: viewer, orgId: DEFAULT_OPERATOR_ORG_IDS[0]!, role, ...(status ? { filters: { status } } : {}), page: 1 });
      const all = await list();
      if (all.kind !== "found") continue;
      const active = await list("active");
      if (active.kind !== "found") return undefined;
      return { activeClients: active.directory.total, companies: all.directory.total };
    }
    return undefined;
  } };
}

/** Staff messages, the per-person email delivery log, the morning summary page and ID cards as production composes them: StudentHub staff (operator staff or admin grant) only, except a person's own ID card. */
export function wireStaffMessages(options: { readonly connectionString: string; readonly authzStore: Pick<AuthzStore, "listGrantsForPrincipal">; readonly env?: NodeJS.ProcessEnv; readonly idCardVerifyKey?: Buffer; readonly warn?: (line: string) => void; readonly organizations?: Pick<OrganizationDirectory, "listOrganizations"> }): { readonly http: StaffMessagesHttpService; close(): Promise<void> } {
  // One pool for every store here; none owns it, so close ends it once.
  const pool = new pg.Pool({ connectionString: options.connectionString });
  const store = new PostgresStaffMessagesStore({ pool });
  const emails = new PostgresEmailOutboxStore({ pool, operatorOrgIds: DEFAULT_OPERATOR_ORG_IDS });
  const authority = { async isStaff(principalId: string) { return hasOperatorStaffGrant(await options.authzStore.listGrantsForPrincipal(principalId)); } };
  const service = new StaffMessagesService(store, authority);
  const summaryStore = new PostgresMorningSummaryStore({ pool, operatorOrgIds: DEFAULT_OPERATOR_ORG_IDS });
  const summary = new MorningSummaryService(summaryStore, authority);
  // ID card photos come from the same document storage as civil ID reads, opened on first print; each read is audited as id_card_render in staff_person_views.
  const cards = new PostgresIdCardsStore({ pool }), audit = { recordView: cards.recordPhotoRender.bind(cards) }, publicAudit = { recordPublicView: cards.recordPublicPhotoView.bind(cards) };
  let opened: ReturnType<typeof openPersonalPhotoSourceFromEnv> | undefined;
  const env = options.env;
  // Behind a load balancer without GATEWAY_TRUSTED_PROXIES every visitor would share the balancer's count on the public check.
  if (options.idCardVerifyKey && env && !env.GATEWAY_TRUSTED_PROXIES?.trim())
    (options.warn ?? (line => console.warn(line)))(JSON.stringify({ event: "id_card_verify_no_trusted_proxies", detail: "ID_CARD_VERIFY_KEY is set but GATEWAY_TRUSTED_PROXIES is empty: the public card check counts by socket address, so behind a proxy every visitor shares one limit" }));
  // A failed open (storage briefly down) is forgotten so the next read tries again; that read falls back to no photo.
  const open = async () => {
    const attempt = opened ??= openPersonalPhotoSourceFromEnv(audit, env, publicAudit);
    return attempt.catch(error => { if (opened === attempt) opened = undefined; throw error; });
  };
  const photos: IdCardPhotoSource | undefined = env && { async read(personId, viewerId) {
    return (await open())?.source.read(personId, viewerId) ?? null;
  } };
  // The public page's photo comes from the same storage; each read is recorded in id_card_public_views with the hashed client address.
  const publicPhotos: IdCardPublicPhotoSource | undefined = env && options.idCardVerifyKey && { async read(personId, view) {
    return (await open())?.publicSource?.read(personId, view) ?? null;
  } };
  const idCards = new IdCardsService(cards, authority, undefined, photos,
    options.idCardVerifyKey ? new IdCardVerifier(options.idCardVerifyKey) : undefined, publicPhotos);
  const certificates = new CertificatesService(cards, authority);
  const companies = options.organizations && directoryCompanyCounts(options.organizations);
  // Staff time is the work lane's: read through its exported store, never its table.
  const statisticsStore = new PostgresStatisticsStore({ pool, operatorOrgIds: DEFAULT_OPERATOR_ORG_IDS });
  const staffTime = new PostgresWorkStaffTimeStore(pool);
  const statistics = new StatisticsService(statisticsStore, authority, undefined, { companies, staffTime });
  const recruiters = new RecruiterActivityService(statisticsStore, authority, staffTime);
  // A-20 read-page opt-in: with "operations" in OPERATOR_READER_PAGES, a read-only admin (access lane) reads the
  // operations page too. Off by default: then this is the staff authority and no reader store is made. Only the
  // page's two reads (today's summary counters and the team's totals) use it, never the summary subscription.
  const readerPages = parseOperatorReaderPages(env?.OPERATOR_READER_PAGES);
  const readers = readerPages.has("operations") ? new PostgresAccessGrantsStore({ pool }) : undefined;
  const operationsAuthority = operatorReaderAuthority(authority, readers, readerPages, "operations");
  const operationsSummary = readers ? new MorningSummaryService(summaryStore, operationsAuthority) : summary;
  const operationsTeam = readers ? new RecruiterActivityService(statisticsStore, operationsAuthority, staffTime) : recruiters;
  const operations = new OperationsService({ summary: viewer => operationsSummary.today(viewer),
    isOperatorAdmin: async viewer => isOperatorAdmin(await options.authzStore.listGrantsForPrincipal(viewer)), team: (viewer, day) => operationsTeam.page(viewer, { from: day, to: day }) }, readers ? operationsAuthority : authority);
  const firings = new FiringHitMapService(statisticsStore, authority, undefined, new PostgresFiringSpikeStore({ pool, operatorOrgIds: DEFAULT_OPERATOR_ORG_IDS }));
  const campaigns = new CampaignsService(new PostgresCampaignsStore({ pool }), authority);
  // Revenue is for whoever the access lane lets read finance reports (operator admins and operator finance, subtree);
  // it reads the pay lane's transfer lines, never writes.
  const finance = { async mayViewRevenue(principalId: string) { return mayViewFinanceReports(await options.authzStore.listGrantsForPrincipal(principalId), DEFAULT_OPERATOR_ORG_IDS); } };
  const revenue = new RevenueService(new PostgresRevenueStore({ pool }), finance);
  // A person's own statistics read the pay lane's lines and the recruit lane's interviews, never write.
  const candidateStatistics = new CandidateStatisticsService(new PostgresCandidateStatisticsStore({ pool }));
  // A-30: the candidate evaluation question bank: StudentHub staff read it, operator admins (legacy's admin app) change it.
  const evaluationStore = new PostgresEvaluationBankStore({ pool });
  const evaluationIsAdmin = async (viewer: string) => isOperatorAdmin(await options.authzStore.listGrantsForPrincipal(viewer));
  const evaluationBank = new EvaluationBankService(evaluationStore, { isStaff: authority.isStaff, isAdmin: evaluationIsAdmin });
  // Staff evaluate candidates against the bank (legacy's staff app).
  const evaluations = new CandidateEvaluationsService(evaluationStore, authority);
  // Operator admins see every evaluation written (legacy's admin app reports list).
  const evaluationReports = new CandidateEvaluationReportsService(evaluationStore, { isAdmin: evaluationIsAdmin });
  // A-23: webhooks, for operator admins only (legacy's "Manage Webhook as Admin"). The annotation checks the db store against the service's store type.
  const webhookStore: WebhooksStore = new PostgresWebhooksStore({ pool });
  // The signing key only shows keys and allows test calls here; the worker sends. Unset (staging) means nothing is sent.
  // A malformed key leaves the gateway up with no key (none shown, test calls refused), like an unset one; the value is never logged.
  let webhookMaster: Buffer | undefined;
  try { webhookMaster = options.env ? webhookSigningKey(options.env) : undefined; }
  catch (error) { (options.warn ?? (line => console.warn(line)))(JSON.stringify({ event: "webhook_signing_key_invalid", detail: (error as Error).message })); }
  const webhooks = new WebhooksService(webhookStore, { isAdmin: evaluationIsAdmin }, undefined, webhookMaster);
  return { http: { isStaff: authority.isStaff, send: (sender, input) => service.send(sender, input),
    deliveryLog: (person, offset, limit) => emails.deliveryLog(person, offset, limit),
    morningSummary: { today: viewer => summary.today(viewer), subscribe: (viewer, on) => summary.subscribe(viewer, on) },
    idCards: { isStaff: authority.isStaff, list: (viewer, view, name, page) => idCards.list(viewer, view, name, page), write: (viewer, action, people) => idCards.write(viewer, action, people), own: person => idCards.own(person),
      ownPdf: (person, origin) => idCards.ownPdf(person, origin), staffPdf: (viewer, people, origin) => idCards.staffPdf(viewer, people, origin), check: token => idCards.check(token),
      certificates: { own: person => certificates.own(person), staffList: (viewer, person) => certificates.staffList(viewer, person), pdf: (viewer, assignment) => certificates.pdf(viewer, assignment) },
      statistics: { page: viewer => statistics.page(viewer), firingHitMap: viewer => firings.page(viewer), firingSpikeEmail: (viewer, on) => firings.subscribe(viewer, on),
        recruiters: (viewer, range) => recruiters.page(viewer, range), operations: viewer => operations.page(viewer),
        ...(readers ? { operationsReaderOnly: (viewer: string) => operationsAuthority.isReaderOnly(viewer) } : {}) },
      webhooks: { mayManage: viewer => webhooks.mayManage(viewer), page: viewer => webhooks.page(viewer), create: (viewer, input) => webhooks.create(viewer, input),
        update: (viewer, id, version, input) => webhooks.update(viewer, id, version, input), remove: (viewer, id, version) => webhooks.remove(viewer, id, version),
        test: (viewer, id) => webhooks.test(viewer, id) },
      campaigns: { campaignClick: link => campaigns.click(link), campaignsPage: viewer => campaigns.page(viewer), campaignCreate: (viewer, input) => campaigns.create(viewer, input),
        campaignUpdate: (viewer, id, input) => campaigns.update(viewer, id, input), campaignRetire: (viewer, id) => campaigns.retire(viewer, id) },
      revenue: { mayViewRevenue: viewer => finance.mayViewRevenue(viewer), page: viewer => revenue.page(viewer) }, candidateStatistics: { own: person => candidateStatistics.own(person) }, candidateEvaluations: { bank: viewer => evaluationBank.page(viewer), mayManage: viewer => evaluationBank.mayManage(viewer),
        create: (viewer, input) => evaluationBank.create(viewer, input), update: (viewer, id, version, input) => evaluationBank.update(viewer, id, version, input), retire: (viewer, id, version) => evaluationBank.retire(viewer, id, version),
        forPerson: (viewer, person) => evaluations.forPerson(viewer, person), form: (viewer, person, department) => evaluations.form(viewer, person, department),
        evaluation: (viewer, id) => evaluations.get(viewer, id), createEvaluation: (viewer, person, input) => evaluations.create(viewer, person, input),
        reports: (viewer, query) => evaluationReports.page(viewer, query) }, publicPhoto: (token, key, client) => idCards.publicPhoto(token, key, client),
      // The public check is limited per client address, read behind the same trusted proxies as the abuse gate.
      publicLimit: options.idCardVerifyKey && env ? publicCheckLimit({ trustedProxies: blockListOf(parseTrustedProxies(env.GATEWAY_TRUSTED_PROXIES)),
        // A key derived from the verification key, so the recorded client hash is the same across gateway processes and restarts.
        key: createHmac("sha256", options.idCardVerifyKey).update("studenthub.id-card.client.v1").digest() }) : undefined } }, close: async () => { await (await opened?.catch(() => undefined))?.close(); await pool.end(); } };
}
