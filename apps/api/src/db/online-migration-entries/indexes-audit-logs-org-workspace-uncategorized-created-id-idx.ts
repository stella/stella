import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "indexes-audit-logs-org-workspace-uncategorized-created-id-idx",
  introducedBy: "20261223213000_audit_log_uncategorized_index",
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      createSql: `CREATE INDEX CONCURRENTLY "audit_logs_org_workspace_uncategorized_created_id_idx" ON public."audit_logs" USING btree ("organization_id", "workspace_id", "created_at", "id") WHERE "activity_category" IS NULL`,
      definitionBody:
        "ON public.audit_logs USING btree (organization_id, workspace_id, created_at, id) WHERE (activity_category IS NULL)",
      introducedBy: "20261223213000_audit_log_uncategorized_index",
      isUnique: false,
      name: "audit_logs_org_workspace_uncategorized_created_id_idx",
      tableName: "audit_logs",
    },
  ],
} satisfies OnlineMigrationEntry;
