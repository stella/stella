import type { OnlineMigrationEntry } from "../online-migration-entry";
import { SHAREPOINT_CREATE_ATTEMPT_UNIQUE_INDEXES } from "../online-unique-indexes";

const INTRODUCED_BY = "20261213163027_sharepoint_push_attempt_create";

export default {
  id: "indexes-sharepoint-push-attempt-create-idx",
  introducedBy: INTRODUCED_BY,
  lifecycle: "finalized",
  type: "indexes",
  values: [
    {
      createSql: `CREATE INDEX CONCURRENTLY "sharepoint_push_attempts_workspace_entity_idx" ON public."sharepoint_push_attempts" USING btree ("workspace_id", "entity_id")`,
      definitionBody:
        "ON public.sharepoint_push_attempts USING btree (workspace_id, entity_id)",
      introducedBy: INTRODUCED_BY,
      isUnique: false,
      name: "sharepoint_push_attempts_workspace_entity_idx",
      tableName: "sharepoint_push_attempts",
    },
    ...SHAREPOINT_CREATE_ATTEMPT_UNIQUE_INDEXES,
  ],
} satisfies OnlineMigrationEntry;
