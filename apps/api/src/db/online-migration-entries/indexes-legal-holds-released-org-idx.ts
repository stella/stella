import type { OnlineMigrationEntry } from "../online-migration-entry";

const INTRODUCED_BY = "20261227210531_account_deletion_remainders";

export default {
  id: "indexes-legal-holds-released-org-idx",
  introducedBy: INTRODUCED_BY,
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      createSql:
        'CREATE INDEX CONCURRENTLY "legal_holds_released_org_idx" ON public."legal_holds" USING btree ("organization_id", "released_at") WHERE "released_at" IS NOT NULL',
      definitionBody:
        "ON public.legal_holds USING btree (organization_id, released_at) WHERE (released_at IS NOT NULL)",
      introducedBy: INTRODUCED_BY,
      isUnique: false,
      name: "legal_holds_released_org_idx",
      tableName: "legal_holds",
    },
  ],
} satisfies OnlineMigrationEntry;
