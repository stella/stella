import type { OnlineMigrationEntry } from "../online-migration-entry";
import { FIRM_BILLING_CODE_UNIQUE_INDEXES } from "../online-unique-indexes";

export default {
  id: "indexes-rate-card-owner-indexes",
  revision: 1615,
  lifecycle: "pending",
  type: "indexes",
  values: [
    ...FIRM_BILLING_CODE_UNIQUE_INDEXES,
    {
      createSql:
        'CREATE INDEX CONCURRENTLY "rate_tables_org_client_default_idx" ON public."rate_tables" USING btree ("organization_id", "client_id", "is_default") WHERE "workspace_id" IS NULL',
      definitionBody:
        "ON public.rate_tables USING btree (organization_id, client_id, is_default) WHERE (workspace_id IS NULL)",
      introducedBy: "20261129130000_firm_client_rate_cards",
      isUnique: false,
      name: "rate_tables_org_client_default_idx",
      tableName: "rate_tables",
    },
  ],
} satisfies OnlineMigrationEntry;
