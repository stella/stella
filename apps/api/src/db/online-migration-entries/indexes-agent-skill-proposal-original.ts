import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "indexes-agent-skill-proposal-original",
  introducedBy: "20261217220218_agent_skill_review_policy",
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      introducedBy: "20261217220218_agent_skill_review_policy",
      createSql:
        'CREATE INDEX CONCURRENTLY "agent_skill_proposals_original_idx" ON public."agent_skill_proposals" (original_s3_key) WHERE original_s3_key IS NOT NULL',
      definitionBody:
        "ON public.agent_skill_proposals USING btree (original_s3_key) WHERE (original_s3_key IS NOT NULL)",
      isUnique: false,
      name: "agent_skill_proposals_original_idx",
      tableName: "agent_skill_proposals",
    },
  ],
} satisfies OnlineMigrationEntry;
