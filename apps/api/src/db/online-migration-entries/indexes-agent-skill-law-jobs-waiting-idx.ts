import type { OnlineMigrationEntry } from "../online-migration-entry";

// The drafts of one organization that wait for a member's computer.
export default {
  id: "indexes-agent-skill-law-jobs-waiting-idx",
  introducedBy: "20261226131000_skill_law_member_computers",
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      createSql: `CREATE INDEX CONCURRENTLY "agent_skill_law_jobs_waiting_idx" ON public."agent_skill_law_jobs" USING btree ("organization_id", "waits_until") WHERE "waits_until" IS NOT NULL`,
      definitionBody:
        "ON public.agent_skill_law_jobs USING btree (organization_id, waits_until) WHERE (waits_until IS NOT NULL)",
      introducedBy: "20261226131000_skill_law_member_computers",
      isUnique: false,
      name: "agent_skill_law_jobs_waiting_idx",
      tableName: "agent_skill_law_jobs",
    },
  ],
} satisfies OnlineMigrationEntry;
