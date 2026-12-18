import { createHash } from "node:crypto";
import pg from "pg";
import { PostgresCatalogueStore } from "@studenthub/db/catalogue";
import { PostgresAuthzStore, PostgresLoginStore } from "@studenthub/db/access";
import { PostgresProfileRecordStore, PostgresReferenceResolver } from "@studenthub/db/profile";
import { ProfileRecords } from "@studenthub/profile-records";
import { CatalogueError, ReferenceCatalogue } from "@studenthub/reference-catalogue";
import type { ProfileRecordsRuntime } from "./profile-records-http.js";

/** Needs the platform database and the login callback origin; otherwise the routes answer 503. */
export function createRuntimeProfileRecordsFromEnv(env: NodeJS.ProcessEnv = process.env): (ProfileRecordsRuntime & { close(): Promise<void> }) | undefined {
  if (!env.DATABASE_URL || !env.OIDC_CALLBACK_URL) return undefined;
  const origin = new URL(env.OIDC_CALLBACK_URL).origin;
  const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 4 });
  const login = new PostgresLoginStore(pool);
  const catalogue = new ReferenceCatalogue(new PostgresCatalogueStore(pool));
  const authz = new PostgresAuthzStore(pool);
  return {
    service: new ProfileRecords(new PostgresProfileRecordStore(pool), new PostgresReferenceResolver(pool)),
    sessions: login.sessions,
    origin,
    options: async (type) => (await catalogue.list(type, { pageSize: 100 })).items.map((item) => ({ id: item.id, name: item.name })),
    // Only a person holding a candidate grant suggests, as that candidate; the same name already waiting is not suggested twice.
    suggestUniversity: async (personId, name) => {
      const grant = (await authz.listGrantsForPrincipal(personId)).find((g) => g.role === "candidate");
      if (!grant) return;
      try { await catalogue.submit({ principalRef: createHash("sha256").update(personId).digest("hex"), orgId: grant.orgId, role: "candidate" }, "university", { name }); }
      catch (error) { if (!(error instanceof CatalogueError && error.code === "catalogue_submission_conflict")) throw error; }
    },
    close: () => pool.end(),
  };
}
