import type { EffectiveGrant } from "@studenthub/contracts";
import { DEFAULT_OPERATOR_ORG_IDS } from "@studenthub/organizations";
import type { WorkspaceContext } from "../context-navigation.js";
import type { GatewayRouteLogin } from "../routes/context.js";

/**
 * U-01: the tools the home page links to. A tool is listed only for a role whose page answers it and only where this
 * deployment serves it, so nothing is offered that would end in "not found" or "unavailable". This is a menu, never
 * authority: every page checks the caller's grants itself, on each request.
 *
 * Tools the side menu already carries (People, Companies, My requests, Access, Team, Platform, My stores) are not
 * repeated here.
 */
type Served = (login: GatewayRouteLogin, catalogueServed: boolean) => unknown;
type Tool = { readonly label: string; readonly href: string; readonly served: Served; readonly roles?: readonly string[]; readonly inherited?: readonly string[]; readonly here?: true };
type Group = { readonly title: string; readonly tools: readonly Tool[] };
/** The active context's grant: its scope, and the organization it is attached to. */
export type WorkspaceGrant = Pick<EffectiveGrant, "scope" | "grantedByOrgId">;

const work: Served = login => login.work;
const cards: Served = login => login.staffMessages?.idCards;
const invoices: Served = login => login.invoices;

/** Pages about the signed-in person; everyone who is signed in may open them, with or without a role. */
const OWN: readonly Group[] = [
  { title: "Finding work", tools: [
    { label: "Jobs", href: "/recruit/jobs", served: login => login.recruitJobs, roles: ["candidate"] },
    { label: "Open positions", href: "/recruit/open-requests", served: login => login.recruitRequestApplications, roles: ["candidate"] },
    { label: "Invitations", href: "/recruit/invitations", served: login => login.recruitInvitations },
    { label: "My interviews", href: "/recruit/my-interviews", served: login => login.recruitInterviews },
  ] },
  { title: "My work", tools: [
    { label: "My placement", href: "/work/assignment", served: work },
    { label: "Track my hours", href: "/work/track", served: work },
    { label: "Hours history", href: "/work/history", served: work },
    { label: "My appeals", href: "/work/appeals", served: work },
  ] },
  { title: "Pay and records", tools: [
    { label: "My pay", href: "/pay", served: login => login.payHistory },
    { label: "Experience certificates", href: "/profile/certificates", served: login => login.staffMessages?.idCards?.certificates },
    { label: "My ID card", href: "/profile/id-card", served: cards },
    { label: "My statistics", href: "/profile/statistics", served: login => login.staffMessages?.idCards?.candidateStatistics },
  ] },
];

const STAFF = ["staff", "admin"], HIRING = ["staff", "admin", "recruiter"], ADMIN = ["admin"], FINANCE = ["finance"];

/** StudentHub's own organization. Its pages ask for a grant that covers the companies too, except those marked `here`. */
const OPERATOR: readonly Group[] = [
  { title: "Hiring", tools: [
    { label: "All requests", href: "/recruit/staff/requests", served: login => login.recruitRequests, roles: STAFF },
    { label: "Find people", href: "/recruit/staff/people", served: login => login.recruitPeopleSearch, roles: HIRING },
    { label: "Matches", href: "/recruit/staff/matches", served: login => login.recruitInvitations, roles: HIRING },
    { label: "Interviews", href: "/recruit/staff/interviews", served: login => login.recruitInterviews, roles: STAFF },
    { label: "Jobs", href: "/recruit/staff/jobs", served: login => login.recruitJobs, roles: STAFF },
    { label: "Full-timers", href: "/recruit/staff/fulltimers", served: login => login.recruitFulltimers, roles: HIRING },
    { label: "Candidate evaluations", href: "/candidate-evaluations", served: login => login.staffMessages?.idCards?.candidateEvaluations, roles: STAFF },
  ] },
  { title: "Work and hours", tools: [
    { label: "Placements", href: "/work/assignments", served: work, roles: STAFF },
    { label: "Work logs", href: "/work/logs", served: work, roles: STAFF },
    { label: "Appeals", href: "/work/appeals?as=staff", served: work, roles: STAFF },
    { label: "Staff time", href: "/work/staff-time", served: login => login.work?.staffTime, roles: ADMIN },
    { label: "Stand-up", href: "/work/standup", served: login => login.work?.standup, roles: ADMIN },
  ] },
  { title: "Pay", tools: [
    { label: "Contracts", href: "/finance/contracts", served: login => login.financeContracts, roles: FINANCE },
    { label: "Transfers", href: "/finance/transfers", served: login => login.financeTransfers, roles: FINANCE },
    { label: "Generate a transfer", href: "/finance/generate", served: login => login.financeGenerate, roles: FINANCE },
    { label: "Bank files", href: "/finance/bank-files", served: login => login.financeTransfers, roles: FINANCE },
    { label: "Bank result files", href: "/finance/bank-results", served: login => login.bankResults, roles: FINANCE },
    { label: "Settled", href: "/finance/settled", served: login => login.financeSettled, roles: FINANCE },
  ] },
  { title: "Reports and messages", tools: [
    { label: "Today’s operations", href: "/reports/operations", served: login => login.staffMessages?.idCards?.statistics, roles: STAFF },
    { label: "Statistics", href: "/workspace/statistics", served: login => login.staffMessages?.idCards?.statistics, roles: STAFF },
    { label: "Revenue", href: "/reports/revenue", served: login => login.staffMessages?.idCards?.revenue, roles: ["admin", "finance"] },
    { label: "Lists", href: "/workspace/lists", served: login => login.staffMessages, roles: STAFF },
    { label: "Campaigns", href: "/communications/campaigns", served: login => login.staffMessages?.idCards?.campaigns, roles: STAFF },
    { label: "Webhooks", href: "/communications/webhooks", served: login => login.staffMessages?.idCards?.webhooks, roles: ADMIN },
  ] },
  { title: "Records", tools: [
    { label: "Company sign-ups", href: "/admin/access/registrations", served: login => login.registrations, roles: STAFF },
    { label: "ID cards", href: "/workspace/id-cards", served: cards, roles: STAFF },
    { label: "Reference data", href: "/reference-data", served: (_, catalogueServed) => catalogueServed, roles: STAFF, here: true },
    { label: "Blocked addresses", href: "/admin/ip-blocks", served: login => login.abuse, roles: ADMIN },
  ] },
  { title: "My work", tools: [
    { label: "My work day", href: "/me/work", served: login => login.work?.staffTime, roles: STAFF },
    { label: "My leave", href: "/me/work/leave", served: login => login.work?.staffRequests, roles: STAFF },
    { label: "My expenses", href: "/me/work/expenses", served: login => login.work?.staffRequests, roles: [...STAFF, "finance"] },
  ] },
];

const MEMBERS = ["org-owner", "recruiter", "admin", "staff"], MONEY = ["org-owner", "finance", "admin", "staff"];

/** One company; {org} is its id. `inherited` is who may open a tool through a grant on StudentHub itself, where that differs. */
const COMPANY: readonly Group[] = [
  { title: "Company", tools: [
    { label: "Company details", href: "/organization/{org}", served: login => login.navigation, roles: MEMBERS },
    { label: "Edit company details", href: "/organization/{org}/edit", served: login => login.organizationProfile, roles: ["org-owner"] },
    { label: "Stores", href: "/organization/{org}/stores", served: login => login.organizationStores, roles: MEMBERS },
    { label: "Contacts", href: "/workspace/companies/{org}/contacts", served: login => login.contacts, roles: [...MEMBERS, "finance"] },
    { label: "Notes", href: "/organization/{org}/notes", served: login => login.organizationNotes, roles: STAFF },
  ] },
  { title: "Hiring", tools: [
    { label: "Requests", href: "/recruit/requests?org={org}", served: login => login.recruitRequests, roles: MEMBERS },
    { label: "Interviews", href: "/organization/{org}/interviews", served: login => login.recruitInterviews?.organization, roles: MEMBERS, inherited: STAFF },
  ] },
  { title: "People and hours", tools: [
    { label: "Candidates", href: "/organization/{org}/candidates", served: work, roles: MEMBERS },
    { label: "Work review", href: "/organization/{org}/work", served: work, roles: MEMBERS },
  ] },
  { title: "Pay", tools: [
    { label: "Contracts", href: "/organization/{org}/contracts", served: login => login.payContracts, roles: MONEY },
    { label: "Transfers", href: "/organization/{org}/transfers", served: invoices, roles: MONEY, inherited: STAFF },
    { label: "Statement", href: "/organization/{org}/statements", served: invoices, roles: MONEY, inherited: STAFF },
  ] },
];

export interface WorkspaceToolGroup { readonly title: string; readonly tools: readonly { readonly label: string; readonly href: string }[] }

/** The groups to show: the person's own pages with no workspace or as a candidate, else the active workspace's tools. */
export function workspaceTools(input: {
  readonly login: GatewayRouteLogin; readonly contexts: readonly WorkspaceContext[]; readonly active: WorkspaceContext | null;
  readonly grant?: WorkspaceGrant; readonly catalogueServed?: boolean;
}): readonly WorkspaceToolGroup[] {
  const { login, active, grant } = input, served = (tool: Tool) => Boolean(tool.served(login, input.catalogueServed === true));
  const keep = (groups: readonly Group[], role: (tool: Tool) => boolean): WorkspaceToolGroup[] => groups
    .map(({ title, tools }) => ({ title, tools: tools.filter(tool => role(tool) && served(tool)).map(({ label, href }) => ({ label, href })) }))
    .filter(group => group.tools.length > 0);
  if (!active || active.role === "candidate") {
    const candidate = input.contexts.some(context => context.role === "candidate");
    return keep(OWN, tool => !tool.roles || candidate);
  }
  if (!grant) return [];
  if (DEFAULT_OPERATOR_ORG_IDS.includes(active.orgId))
    return keep(OPERATOR, tool => tool.roles!.includes(active.role) && (grant.scope === "subtree" || tool.here === true));
  const viaOperator = DEFAULT_OPERATOR_ORG_IDS.includes(grant.grantedByOrgId);
  return keep(COMPANY, tool => (viaOperator && tool.inherited ? tool.inherited : tool.roles!).includes(active.role))
    .map(({ title, tools }) => ({ title, tools: tools.map(({ label, href }) => ({ label, href: href.replace("{org}", encodeURIComponent(active.orgId)) })) }));
}
