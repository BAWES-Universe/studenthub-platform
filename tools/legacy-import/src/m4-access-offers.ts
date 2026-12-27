// Pure M-4 access eligibility. The plan does not know the claim policy or the target id map.
// Only the write may turn a retained source into an offer. Nothing here identifies a principal.
import { createHmac } from "node:crypto";
import { emailDigest, normaliseVerifiedEmail, type LegacyAccessRow } from "@studenthub/db/import";
import { key } from "./m4-contacts.js";
import { legacyId as companyId, mapLegacyCompanies } from "./m4-organizations.js";
import { integerId, mapLegacyStores } from "./m4-stores.js";

type Row = Readonly<Record<string, unknown>>;
type Table = LegacyAccessRow["legacyTable"];
type Sources = Readonly<Record<Table | "company" | "brand" | "contact", readonly Row[]>>;
type Exclusion = "access.noCompany" | "access.noStore" | "access.personDeleted" | "access.storeDuplicate"
  | "access.badId" | "access.duplicateId";
type Issue = { legacyTable: Table; legacyId: string; rule: Exclusion };

const on = (value: unknown) => value === true || value === 1 || value === "1";
const off = (value: unknown) => value === false || value === 0 || value === "0";
const text = (value: unknown) => typeof value === "string" ? value : "";

// A duplicate id after trimming is ambiguous. Neither ordering nor the first row can
// decide who gets an offer. The shared contact import continues to run independently.
function index(rows: readonly Row[], column: string, parse = key) {
  const byId = new Map<string, Row | null>();
  for (const row of rows) {
    const id = parse(row[column]);
    if (id !== null) byId.set(id, byId.has(id) ? null : row);
  }
  return byId;
}

export function mapLegacyAccess(sources: Sources, digestKey: Buffer,
  companies = mapLegacyCompanies(sources.company), stores = mapLegacyStores(sources.store, sources.brand)) {
  if (digestKey.length !== 32) throw new Error("m4.contactKeys");
  const people = index(sources.contact, "contact_uuid");
  const members = index(sources.company_contact, "company_contact_uuid");
  const managers = index(sources.store_manager, "store_manager_uuid");
  const storeRows = index(sources.store, "store_id", integerId);
  const companiesById = index(sources.company, "company_id", companyId);
  const liveCompanies = new Set(companies.organizations.filter((c) => companiesById.get(c.legacyId)).map((c) => c.legacyId));
  // Legacy manager.company_id may be the parent. Only the store determines the company.
  const liveStores = new Map(stores.stores.filter((s) => s.status === "active" && storeRows.get(s.legacyId))
    .map((s) => [s.legacyId, s.companyLegacyId]));

  const excluded: Issue[] = [];
  const retained: LegacyAccessRow[] = [];
  const pairs = new Set<string>();
  const groups = new Map<string, number>();
  const group = (r: LegacyAccessRow) => r.companyLegacyId + ":" + r.emailHmac;
  function add(legacyTable: Table, id: string | null, row: Row, unique: boolean) {
    const legacyId = id ?? "?";
    const skip = (rule: Exclusion) => { excluded.push({ rule, legacyTable, legacyId }); };
    if (id === null) return skip("access.badId");
    if (!unique) return skip("access.duplicateId");
    const storeLegacyId = legacyTable === "company_contact" ? null : integerId(row.store_id);
    const companyLegacyId = legacyTable === "company_contact" ? companyId(row.company_id) : liveStores.get(storeLegacyId ?? "");
    if (legacyTable !== "company_contact" && !companyLegacyId) return skip("access.noStore");
    if (!companyLegacyId || !liveCompanies.has(companyLegacyId)) return skip("access.noCompany");

    // m240422_190025_manager.php defines no status or soft-delete column. A manager is
    // live by row presence alone. Members and pointers require a live contact.
    const manager = legacyTable === "store_manager";
    const contactId = manager ? null : key(legacyTable === "store" ? row.store_manager_uuid : row.contact_uuid);
    const person = manager ? row : people.get(contactId ?? "");
    if (!person || (!manager && !off(person.deleted))) return skip("access.personDeleted");
    const raw = text(manager ? person.email : person.contact_email);
    const verification = manager ? person.email_verification : person.contact_email_verification;
    const normalised = on(verification) ? normaliseVerifiedEmail(raw) : null;
    const emailHmac = normalised === null ? null : emailDigest(digestKey, normalised).toString("hex");
    if (emailHmac && storeLegacyId) {
      const pair = storeLegacyId + ":" + emailHmac;
      if (legacyTable === "store" && pairs.has(pair)) return skip("access.storeDuplicate");
      if (manager) pairs.add(pair);
    }
    // A source digest is distinct from the lookup HMAC. Bind even unusable or
    // unverified addresses, never the presentation string or another person's name.
    const name = text(manager ? person.name : person.contact_name);
    const digest = createHmac("sha256", digestKey).update(JSON.stringify([
      "m4-access-source-v1", legacyTable, legacyId, companyLegacyId, storeLegacyId, contactId,
      // A pointer's row is the store: its store_updated_at moves on any store edit, so it is deliberately not
      // bound (a rename must not hold a claimed grant). The pointer is bound by store, company, contact and address.
      raw, verification, name, legacyTable === "store" ? null : row.updated_at, manager ? row.company_id : null,
    ])).digest("hex");
    const contactDisplay = [name, raw].filter(Boolean).join(" ").replaceAll("\u0000", "\ufffd");
    const entry: LegacyAccessRow = {
      legacyTable, legacyId, companyLegacyId, storeLegacyId, digest, emailHmac, contactDisplay,
      // The legacy manager app signs in as a store_manager row (manager/config/main.php identityClass), never
      // through store.store_manager_uuid: a pointer alone is weak evidence, so it always goes to staff.
      reason: !on(verification) ? "access.unverified" : !normalised ? "access.unnormalisable"
        : legacyTable === "store" ? "access.pointerOnly" : null,
    };
    retained.push(entry);
    if (emailHmac) groups.set(group(entry), (groups.get(group(entry)) ?? 0) + 1);
  }
  const unknown: string[] = [];
  for (const row of sources.company_contact) {
    const id = key(row.company_contact_uuid);
    if (!on(row.allow_access)) {
      // Reported by m4-contacts. Distinguish an unknown flag from a revocation on refresh.
      if (id !== null && !off(row.allow_access)) unknown.push(id);
      continue;
    }
    add("company_contact", id, row, members.get(id ?? "") === row);
  }
  // Managers precede pointers so the retained source of a matching pair is deterministic.
  for (const row of sources.store_manager) {
    const id = key(row.store_manager_uuid);
    add("store_manager", id, row, managers.get(id ?? "") === row);
  }
  for (const row of sources.store) {
    if (row.store_manager_uuid == null || row.store_manager_uuid === "") continue;
    const store = integerId(row.store_id), contact = key(row.store_manager_uuid);
    const id = store && contact ? key(store + ":" + contact) : null;
    add("store", id, row, storeRows.get(store ?? "") === row);
  }
  const rows = retained.map((r): LegacyAccessRow => r.reason === null && r.emailHmac && groups.get(group(r))! > 1
    ? { ...r, reason: "access.emailDuplicate" } : r);
  const order = (r: LegacyAccessRow) => r.legacyTable + ":" + r.legacyId;
  rows.sort((a, b) => order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0);
  const eligibility = rows.map(({ legacyTable, legacyId, reason }) => ({ legacyTable, legacyId, rule: reason ?? "access.eligible" }));
  const collapsed = excluded.filter((i) => i.rule === "access.storeDuplicate").map((i) => i.legacyId);
  return { rows, excluded, eligibility, legacy: rows.length + excluded.length, removed: { collapsed, unknown } };
}
