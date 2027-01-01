import type { IncomingMessage, ServerResponse } from "node:http";
import type { AuthzMiddleware } from "../authz-middleware.js";
import type { CandidateDocuments } from "../../../../packages/private-documents/src/candidate-lifecycle.js";
import type { ReferenceCatalogue } from "@studenthub/reference-catalogue";
import type { ProfileRecordsRuntime } from "../profile-records-http.js";
import type { OrganizationDocumentsRuntime } from "../organization-documents-http.js";
import type { BrowserLoginApplication } from "../web-ui.js";
import type { OrganizationProfile } from "../organization-profile.js";
import type { OrganizationStatus } from "../organization-status.js";
import type { OrganizationCommercialTerms } from "../organization-commercial-terms.js";
import type { OrganizationApprovedToHire } from "../organization-approved-to-hire.js";
import type { OrganizationNotes } from "../organization-notes.js";
import type { PayContractsCreate } from "../pay-contracts-http.js";
import type { OrganizationBrands } from "../organization-brands.js";
import type { OrganizationStores } from "../organization-stores.js";
import type { OrganizationDeletion } from "../organization-deletion.js";
import type { OrganizationCreation } from "../organization-creation.js";
import type { LegacyLinkService } from "../legacy-link-http.js";
import type { CivilIdService } from "@studenthub/profile";
import type { CivilIdSuggestionService } from "../civil-id-suggestion-http.js";
import type { CivilIdReviewHttpService } from "../civil-id-review-http.js";
import type { AreaHttp } from "../area-http.js";
import type { StaffMessagesHttpService } from "../comms/staff-messages-http.js";
import type { PeopleDirectoryPage } from "../people-directory.js";
import type { RecruitRequests } from "../recruit/requests-http.js";
import type { RecruitPipeline } from "../recruit/pipeline-http.js";
import type { RecruitChecklist } from "../recruit/checklist-http.js";
import type { RecruitPeopleSearch } from "../recruit/search-http.js";
import type { RecruitInvitations } from "../recruit/invitations-http.js";
import type { RecruitEmployerView } from "../recruit/employer-view-http.js";
import type { RecruitInterviews } from "../recruit/interviews-http.js";
import type { RecruitJobs } from "../recruit/jobs-http.js";
import type { RecruitFulltimers } from "../recruit/fulltimers-http.js";
import type { AccessPorts } from "../access/admin-access.js";
import type { CompanyTeamPorts } from "../access/company-team.js";
import type { CompanyContactsPorts } from "../access/company-contacts.js";
import type { StoreManagerPorts } from "../access/store-manager.js";
import type { AbuseGatePorts } from "../access/abuse-gate.js";
import type { RecruitRequestApplications } from "../recruit/request-applications-http.js";
import { enterProfileAvatarRequest } from "../profile-avatar.js";

export type GatewayRouteLogin = BrowserLoginApplication & {
  readonly civilId?: CivilIdService;
  readonly civilIdSuggestion?: CivilIdSuggestionService;
  readonly civilIdReview?: CivilIdReviewHttpService;
  readonly area?: AreaHttp;
  readonly people?: PeopleDirectoryPage;
  readonly lifecycle?: import("../person-lifecycle.js").PersonLifecycleHttp;
  readonly personMerge?: import("../person-merge.js").PersonMergeHttp;
  readonly organizationProfile?: OrganizationProfile;
  readonly organizationStatus?: OrganizationStatus;
  readonly organizationCommercialTerms?: OrganizationCommercialTerms;
  readonly organizationApprovedToHire?: OrganizationApprovedToHire;
  readonly organizationNotes?: OrganizationNotes;
  readonly payContracts?: PayContractsCreate;
  readonly organizationBrands?: OrganizationBrands;
  readonly organizationStores?: OrganizationStores;
  readonly organizationDeletion?: OrganizationDeletion;
  readonly organizationCreation?: OrganizationCreation;
  readonly legacyLink?: LegacyLinkService;
  readonly recruitRequests?: RecruitRequests;
  readonly recruitPipeline?: RecruitPipeline;
  readonly recruitChecklist?: RecruitChecklist;
  readonly recruitPeopleSearch?: RecruitPeopleSearch;
  readonly recruitInvitations?: RecruitInvitations;
  readonly recruitEmployerView?: RecruitEmployerView;
  readonly recruitInterviews?: RecruitInterviews;
  readonly recruitJobs?: RecruitJobs;
  readonly recruitFulltimers?: RecruitFulltimers;
  readonly access?: AccessPorts;
  readonly team?: CompanyTeamPorts;
  readonly contacts?: CompanyContactsPorts;
  readonly storeManager?: StoreManagerPorts;
  readonly abuse?: AbuseGatePorts;
  readonly staffView?: import("../access/staff-view.js").StaffViewPorts;
  readonly registrations?: import("../access/company-registration.js").CompanyRegistrationPorts;
  readonly recruitRequestApplications?: RecruitRequestApplications;
  readonly work?: import("../work/http.js").WorkHttpServices;
  readonly staffMessages?: StaffMessagesHttpService;
  readonly invoices?: import("../billing/invoices-http.js").InvoicesHttp;
  readonly payHistory?: import("../billing/pay-history-http.js").PayHistoryHttp;
  readonly bankResults?: import("../billing/bank-results-http.js").BankResultsHttp;
  readonly financeTransfers?: import("../billing/finance-transfers-http.js").FinanceTransfersHttp;
  readonly financeSettled?: import("../billing/finance-settled-http.js").FinanceSettledHttp;
  readonly financeContracts?: import("../billing/finance-contracts-http.js").FinanceContractsHttp;
  readonly financeGenerate?: import("../billing/finance-generate-http.js").FinanceGenerateHttp;
  readonly financeBankFileWrites?: import("../billing/finance-bank-file-writes-http.js").FinanceBankFileWritesHttp;
  readonly financeLateHours?: import("../billing/finance-late-hours-http.js").FinanceLateHoursHttp;
  readonly financeTransferActions?: import("../billing/finance-transfer-actions-http.js").FinanceTransferActionsHttp;
  readonly platformOperations?: import("../platform/operations-page.js").PlatformOperations;
  readonly storeDocumentViews?: import("../../../../packages/private-documents/src/store-delivery.js").StoreDocumentAuditPort;
  readonly referenceData?: import("../reference-data-page.js").ReferenceDataWrites;
  readonly platformIntegrations?: import("../platform/integrations-page.js").PlatformIntegrations;
  readonly platformEvents?: import("../platform/events-page.js").PlatformEvents;
};

export interface GatewayRouteContext {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly login: GatewayRouteLogin | undefined;
  readonly authz: AuthzMiddleware;
  readonly documents: CandidateDocuments | undefined;
  readonly catalogue: ReferenceCatalogue | undefined;
  readonly profileRecords: ProfileRecordsRuntime | undefined;
  readonly organizationDocuments: OrganizationDocumentsRuntime | undefined;
  readonly writeHtml: typeof import("../web-ui.js").writeHtml;
  readonly pageDocument: typeof import("../web-ui.js").pageDocument;
  readonly renderError: typeof import("../web-ui.js").renderError;
}

export type GatewayRoute = {
  readonly name: string;
  readonly handle: (ctx: GatewayRouteContext) => Promise<boolean>;
};

export async function runRoutes(routes: readonly GatewayRoute[], ctx: GatewayRouteContext): Promise<boolean> {
  enterProfileAvatarRequest(ctx.request);
  for (const route of routes) {
    if (await route.handle(ctx)) return true;
  }
  return false;
}
