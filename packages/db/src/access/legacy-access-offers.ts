import { createHmac } from "node:crypto";
import pg from "pg";
import { accessFingerprint, emailDigest } from "./legacy-email.js";
import { transaction } from "./legacy-transaction.js";
import { accepted, grant, grantFor, live, lockAccess, lockedTerms, markClaimed, paused, type Placement } from "./legacy-grant.js";

export interface LegacyOffer {
  id: string;
  orgName: string;
  storeName: string | null;
  role: string;
  scope: string;
  version: string;
}

async function address(client: pg.PoolClient, principal: string, key: Buffer) {
  // Lock the principal first, then take a fresh snapshot of its OIDC fact.
  await client.query("SELECT id FROM principals WHERE id=$1 FOR SHARE", [principal]);
  const { rows } = await client.query<{ email: string }>(`SELECT v.email FROM principal_email_verifications v
    JOIN principals p ON p.id=v.principal_id WHERE p.id=$1 AND v.source='oidc'
      AND v.verified AND v.email=principal_email_key(p.email) FOR SHARE OF v`, [principal]);
  return rows[0] ? emailDigest(key, rows[0].email).toString("hex") : null;
}

export class PostgresLegacyAccessOffers {
  readonly #pool: pg.Pool;
  readonly #key: Buffer;
  readonly #log: (code: string) => void;

  constructor(options: { connectionString: string; key: Buffer; log: (code: string) => void }) {
    if (options.key.length !== 32) throw new TypeError("invalid digest key");
    this.#pool = new pg.Pool({ connectionString: options.connectionString });
    this.#key = Buffer.from(options.key);
    this.#log = options.log;
  }
  async close() { await this.#pool.end(); }

  async #ready(client: pg.PoolClient) {
    const { rows } = await client.query("SELECT fingerprint FROM legacy_access_key WHERE singleton FOR SHARE");
    if (!rows.length) return false;
    if (rows[0].fingerprint === accessFingerprint(this.#key)) return true;
    this.#log("access.digestKeyMismatch");
    return false;
  }

  #version(principal: string, id: string, revision: string) {
    return createHmac("sha256", this.#key).update(JSON.stringify(["legacy-offer-v1", principal, id, revision])).digest("hex");
  }

  async list(principal: string): Promise<LegacyOffer[] | null> {
    return transaction(this.#pool, async (client) => {
      if (!await accepted(client) || !await this.#ready(client)) return null;
      const terms = await lockedTerms(client);
      if (terms?.policy !== "offer" || await paused(client, principal)) return null;
      const hmac = await address(client, principal, this.#key);
      if (!hmac) return [];
      const { rows } = await client.query(`SELECT r.id,o.name AS org,s.name AS store,r.store_id
        FROM legacy_access_offers r JOIN legacy_access_current c ON c.offer_id=r.id
        JOIN organizations o ON r.org_id=o.id LEFT JOIN organization_stores s ON r.store_id=s.id
        WHERE r.state='open' AND r.expires_at > clock_timestamp() AND r.email_hmac=$1
        AND NOT EXISTS (SELECT 1 FROM organization_deletions d WHERE d.org_id=o.id)
        AND (r.store_id IS NULL OR (s.org_id=o.id AND s.status='active')) ORDER BY o.name,s.name,r.id`, [hmac]);
      return rows.map((r) => ({ id: r.id, orgName: r.org, storeName: r.store, ...grantFor(r.store_id, terms),
        version: this.#version(principal, r.id, terms.revision) }));
    });
  }

  async respond(principal: string, id: string, action: "accept" | "decline", version: string): Promise<string> {
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id) || (action !== "accept" && action !== "decline")) return "notFound";
    return transaction(this.#pool, async (client) => {
      if (!await this.#ready(client)) return "unavailable";
      const hint = (await client.query("SELECT org_id FROM legacy_access_offers WHERE id=$1", [id])).rows[0];
      if (!hint) return "notFound";
      await lockAccess(client, hint.org_id, [principal]);
      const hmac = await address(client, principal, this.#key);
      if (!hmac || await paused(client, principal)) return "notFound";
      const record = (await client.query<Placement & { state: string; claimed_by: string | null; lapsed: boolean }>(`
        SELECT r.id,r.org_id AS "orgId",r.store_id AS "storeId",r.state,r.claimed_by,r.expires_at <= clock_timestamp() AS lapsed
        FROM legacy_access_current c JOIN legacy_access_offers r ON c.offer_id=r.id
        WHERE r.id=$1 AND r.email_hmac=$2 AND r.org_id=$3 FOR UPDATE OF c,r`, [id, hmac, hint.org_id])).rows[0];
      if (!record || !await live(client, record)) return "notFound";
      if (record.state === "claimed" && record.claimed_by === principal && action === "accept") return "alreadyAccepted";
      // An expired offer can be neither accepted nor declined; the next M-4 write hands it to staff.
      if (record.state !== "open" || record.lapsed) return "notFound";
      if (!await accepted(client)) return "access.importNotAccepted";
      const terms = await lockedTerms(client);
      if (!terms || terms.policy !== "offer") return "access.notSignedOff";
      if (version !== this.#version(principal, id, terms.revision)) return "notFound";
      if (action === "decline") {
        await client.query("UPDATE legacy_access_offers SET state='declined',declined_by=$2,declined_at=clock_timestamp() WHERE id=$1", [id, principal]);
        return "declined";
      }
      const ref = await grant(client, record, terms, principal, principal);
      await markClaimed(client, record, terms, principal, ref);
      return "accepted";
    });
  }
}
