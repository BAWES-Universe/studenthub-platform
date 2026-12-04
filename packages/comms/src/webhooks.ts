import { isIP } from "node:net";

/**
 * Webhooks (contract A-23, C-6; legacy `common/models/Webhook.php` and the staff app's
 * `WebhookController`, "Manage Webhook as Admin"): operator admins register an HTTPS endpoint to
 * be called when one of legacy's named events happens. Built only if the staging copy's `webhook`
 * table has rows (SHU-210, D-CM4). This slice is the list, view, create, edit and remove; signed
 * delivery, the delivery log and the test call are the next slice.
 *
 * Changes from legacy, by the rule that legacy prod is the benchmark and best practice wins:
 * - Legacy's list was open without sign-in (`except => ['list']`). Here every request, reads too,
 *   is for operator admins only; everyone else gets the same not found.
 * - The event is one of legacy's own event names (`WEBHOOK_EVENTS`), not free text, so a typo
 *   cannot register a webhook that never fires.
 * - The endpoint must be HTTPS, carry no user name or password and not name a local or private
 *   host. Delivery checks the address again when it connects.
 * - The method is POST or PUT, the two that carry the JSON body legacy sent.
 * - One live webhook per event and endpoint.
 * - Removing keeps the row (removed, never deleted), and an edit or removal names the version it
 *   was made from, so a stale form is refused instead of overwriting someone else's change.
 */

/**
 * Every event name legacy's EventManager::track was called with (studenthub @ 55119d3), the same
 * strings a legacy webhook row matched. "Staff Created v2" was also written once with two spaces;
 * that spelling is the same event here.
 */
export const WEBHOOK_EVENTS = [
  "Bank Transaction from Xero", "Campaign Created", "Candidate Application Received", "Candidate Invitation Accepted",
  "Candidate Invitation Rejected", "Candidate Invited", "Candidate Profile Completed", "Candidate Profile Created",
  "Candidate Profile Updated", "Candidate Transfer Paid", "Company Profile Created", "Company Profile Updated",
  "Company Registration Request Created", "Expense Added", "Fulltimer Created", "Fulltimer Updated", "Payable Candidates",
  "Recruitment Report", "Request Activity Added", "Request Created", "Request Updated", "Request added",
  "Request marked as delivered", "Request updated", "Staff Created v2", "Staff Updated v2", "Story Created", "Story Updated",
  "Suggestion Created", "Suggestion Updated", "Test event", "Ticket Added", "Ticket Resolved", "Ticket Started",
  "Transfer Created", "Transfer Locked", "Transfer Marked As Payment Received", "Transfer Updated",
] as const;
export type WebhookEvent = typeof WEBHOOK_EVENTS[number];
export const WEBHOOK_METHODS = ["POST", "PUT"] as const;
export type WebhookMethod = typeof WEBHOOK_METHODS[number];
export const WEBHOOK_ENDPOINT_MAX = 2048;

export interface WebhookInput { readonly event?: string | null; readonly endpoint?: string | null; readonly method?: string | null }
export interface WebhookValues { readonly event: WebhookEvent; readonly endpoint: string; readonly method: WebhookMethod }
/** A stored webhook. Event and method are strings as read back; every write goes through `webhookValues`. */
export interface WebhookRecord {
  readonly event: string; readonly endpoint: string; readonly method: string;
  readonly id: string; readonly version: number; readonly removed: boolean;
  readonly createdAt: string; readonly updatedAt: string;
  /** Display names of who set it up and who last changed it; null when not recorded or since removed. */
  readonly createdBy: string | null; readonly updatedBy: string | null;
  /** Set for a webhook brought over from legacy. */
  readonly legacyId: number | null;
}
export interface WebhooksPage { readonly webhooks: readonly WebhookRecord[]; readonly events: readonly WebhookEvent[]; readonly methods: readonly WebhookMethod[] }

export type WebhookRefusal = "invalid_event" | "invalid_endpoint" | "invalid_method" | "duplicate" | "unknown" | "removed" | "stale";

const CONTROL = /[\u0000-\u001f\u007f-\u009f\s]/u;
const LOCAL_SUFFIX = /(^|\.)(localhost|local|internal|localdomain|home\.arpa|invalid|test)$/;

/** Whether an IPv4 address (dotted, already parsed by URL) is one a webhook must not call: private, loopback, link-local, shared, reserved or multicast. */
function privateV4(host: string): boolean {
  const [a, b] = host.split(".").map(Number) as [number, number];
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
}

/** The endpoint as stored (normalized by the URL parser), or null when it is not one a webhook may call. */
export function webhookEndpoint(raw: string): string | null {
  const value = raw.trim();
  if (!value || value.length > WEBHOOK_ENDPOINT_MAX || CONTROL.test(value)) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.hash || value.includes("#") || !url.hostname) return null;
  // What the URL parser understood must be what was typed (no backslashes or other forms it rewrites).
  if (!/^https:\/\/[^/?#@\\\s]+([/?][^\s\\]*)?$/i.test(value)) return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (LOCAL_SUFFIX.test(host) || !host.includes(".") && isIP(host.replace(/^\[|\]$/g, "")) === 0) return null;
  const bare = host.replace(/^\[|\]$/g, "");
  if (isIP(bare) === 4 && privateV4(bare)) return null;
  // IPv6 literals: only global unicast (2000::/3) may be called.
  if (isIP(bare) === 6 && !/^[23][0-9a-f]{0,3}:/i.test(bare)) return null;
  // Stored as the parser writes it (host in lower case and punycode), so the same endpoint is always the same string.
  return url.href.length <= WEBHOOK_ENDPOINT_MAX ? url.href : null;
}

/** The values to store, or the first thing wrong with them. */
export function webhookValues(input: WebhookInput): WebhookValues | { readonly refused: WebhookRefusal } {
  const event = typeof input.event === "string" ? input.event.trim().replace(/ {2,}/g, " ") : "";
  if (!(WEBHOOK_EVENTS as readonly string[]).includes(event)) return { refused: "invalid_event" };
  const endpoint = typeof input.endpoint === "string" ? webhookEndpoint(input.endpoint) : null;
  if (!endpoint) return { refused: "invalid_endpoint" };
  const method = typeof input.method === "string" ? input.method.trim().toUpperCase() : "";
  if (!(WEBHOOK_METHODS as readonly string[]).includes(method)) return { refused: "invalid_method" };
  return { event: event as WebhookEvent, endpoint, method: method as WebhookMethod };
}

export interface WebhooksStore {
  /** Every webhook: live ones by event then endpoint, removed ones after. */
  list(): Promise<readonly WebhookRecord[]>;
  /** The new webhook's id, or `duplicate` when a live webhook already sends that event to that endpoint. */
  create(values: WebhookValues, by: string, at: Date): Promise<{ id: string } | { refused: "duplicate" }>;
  /** `unknown` for an id that is not a webhook, `removed` for one already removed, `stale` when it changed since `version`, `duplicate` as for create. */
  update(id: string, version: number, values: WebhookValues, by: string, at: Date): Promise<true | { refused: "unknown" | "removed" | "stale" | "duplicate" }>;
  remove(id: string, version: number, by: string, at: Date): Promise<true | { refused: "unknown" | "removed" | "stale" }>;
}

export class WebhooksService {
  readonly #store: WebhooksStore; readonly #authority: { isAdmin(principalId: string): Promise<boolean> }; readonly #now: () => Date;
  constructor(store: WebhooksStore, authority: { isAdmin(principalId: string): Promise<boolean> }, now: () => Date = () => new Date()) {
    this.#store = store; this.#authority = authority; this.#now = now;
  }
  /** Whether the viewer manages webhooks; the page and every change check this first. */
  async mayManage(viewer: string): Promise<boolean> { return this.#authority.isAdmin(viewer); }
  /** Every webhook for an operator admin; undefined for anyone else, before anything is read. */
  async page(viewer: string): Promise<WebhooksPage | undefined> {
    if (!(await this.mayManage(viewer))) return undefined;
    return { webhooks: await this.#store.list(), events: WEBHOOK_EVENTS, methods: WEBHOOK_METHODS };
  }
  async create(viewer: string, input: WebhookInput): Promise<{ id: string } | { refused: WebhookRefusal } | undefined> {
    if (!(await this.mayManage(viewer))) return undefined;
    const values = webhookValues(input);
    if ("refused" in values) return values;
    return this.#store.create(values, viewer, this.#now());
  }
  async update(viewer: string, id: string, version: number, input: WebhookInput): Promise<true | { refused: WebhookRefusal } | undefined> {
    if (!(await this.mayManage(viewer))) return undefined;
    const values = webhookValues(input);
    if ("refused" in values) return values;
    return this.#store.update(id, version, values, viewer, this.#now());
  }
  async remove(viewer: string, id: string, version: number): Promise<true | { refused: WebhookRefusal } | undefined> {
    if (!(await this.mayManage(viewer))) return undefined;
    return this.#store.remove(id, version, viewer, this.#now());
  }
}
