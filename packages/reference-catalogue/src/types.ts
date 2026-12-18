import type { Role } from "@studenthub/contracts";
import type { BankPaymentDetails } from "./bank-payment-details.js";
import type { CurrencyDetails } from "./currency-details.js";

export const CATALOGUE_TYPES = [
  "country", "currency", "bank", "tag", "brand", "mall",
  "university", "major", "degree", "degree-group", "area",
] as const;
export type CatalogueType = typeof CATALOGUE_TYPES[number];

export const SUBMITTABLE_CATALOGUE_TYPES = ["university", "major"] as const;
export type SubmittableCatalogueType = typeof SUBMITTABLE_CATALOGUE_TYPES[number];

export interface CatalogueActor {
  readonly principalRef: string;
  readonly orgId: string;
  readonly role: Role;
}

export interface CatalogueItem {
  readonly id: string;
  readonly type: CatalogueType;
  readonly name: string;
  readonly code?: string;
  readonly status: "active" | "deleted";
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly deletedAt?: string;
}

export interface CatalogueSubmission {
  readonly id: string;
  readonly type: SubmittableCatalogueType;
  readonly name: string;
  readonly code?: string;
  readonly status: "pending" | "approved" | "rejected";
  readonly submittedAt: string;
  readonly moderatedAt?: string;
  readonly createdItemId?: string;
}

export interface CataloguePage<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}

export interface CatalogueItemInput {
  readonly name: string;
  readonly code?: string;
}

export interface CatalogueSortKey {
  readonly sortKey: string;
  readonly id: string;
}

/**
 * The version a details write was reviewed at: null when the review saw no details, else the details' updatedAt.
 * Left out, the write goes ahead whatever is there (the JSON catalogue routes).
 */
export interface DetailsWriteOptions { readonly expectedUpdatedAt?: string | null }

export interface CatalogueStore {
  listActive(type: CatalogueType, after: CatalogueSortKey | undefined, limit: number): Promise<readonly CatalogueItem[]>;
  resolveById(type: CatalogueType, id: string): Promise<CatalogueItem | undefined>;
  createItem(input: CatalogueItem & { readonly actorRef: string }): Promise<CatalogueItem>;
  /** With expectedUpdatedAt, writes only while the active entry still carries that version, in the same statement as the write. */
  updateItem(type: CatalogueType, id: string, input: CatalogueItemInput & { readonly actorRef: string; readonly now: string; readonly expectedUpdatedAt?: string }): Promise<CatalogueItem | undefined>;
  softDeleteItem(type: CatalogueType, id: string, actorRef: string, now: string, expectedUpdatedAt?: string): Promise<CatalogueItem | undefined>;
  readBankPaymentDetails(bankId: string): Promise<BankPaymentDetails | undefined>;
  /** With a reviewed version (DetailsWriteOptions), writes only while the details are still at it, in the same statement. */
  writeBankPaymentDetails(bankId: string, details: Omit<BankPaymentDetails, "bankId" | "updatedAt"> & { readonly actorRef: string; readonly now: string }, options?: DetailsWriteOptions): Promise<BankPaymentDetails | undefined>;
  readCurrencyDetails(currencyId: string): Promise<CurrencyDetails | undefined>;
  writeCurrencyDetails(currencyId: string, details: Omit<CurrencyDetails, "currencyId" | "updatedAt"> & { readonly actorRef: string; readonly now: string }, options?: DetailsWriteOptions): Promise<CurrencyDetails | undefined>;
  createSubmission(input: CatalogueSubmission & { readonly actorRef: string; readonly orgId: string }): Promise<CatalogueSubmission>;
  readSubmission(id: string): Promise<CatalogueSubmission | undefined>;
  listSubmissions(status: CatalogueSubmission["status"], type: SubmittableCatalogueType | undefined, after: CatalogueSortKey | undefined, limit: number): Promise<readonly CatalogueSubmission[]>;
  moderateSubmission(id: string, decision: "approved" | "rejected", actorRef: string, now: string, itemId: string): Promise<CatalogueSubmission | undefined>;
}

export function isCatalogueType(value: unknown): value is CatalogueType {
  return typeof value === "string" && (CATALOGUE_TYPES as readonly string[]).includes(value);
}

export function isSubmittableCatalogueType(value: unknown): value is SubmittableCatalogueType {
  return typeof value === "string" && (SUBMITTABLE_CATALOGUE_TYPES as readonly string[]).includes(value);
}
