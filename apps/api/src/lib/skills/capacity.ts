import { sql } from "drizzle-orm";
import * as v from "valibot";

import type { AgentSkillScope } from "@/api/db/schema";
import type { ExecuteTransaction } from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { LIMITS } from "@/api/lib/limits";

/** Counts include skills the caller cannot see. Only the decision leaves
 * the database. Repeat under the capacity lock before committing a write. */
export const skillCapacity = async (
  tx: ExecuteTransaction,
  scope: AgentSkillScope,
  candidates: readonly string[] = [],
  command: string | null = null,
) => {
  const result = await tx.execute(sql`
   SELECT user_full, team_full, available_slug, command_taken FROM public.agent_skill_capacity(
   ${LIMITS.agentSkillsPerUser},${LIMITS.agentSkillsTeamPerOrganization},${scope === "team"},ARRAY[${sql.join(
     candidates.map((candidate) => sql`${candidate}`),
     sql`,`,
   )}]::text[],${command})
 `);
  const [decision] = v.parse(
    v.array(
      v.object({
        user_full: v.boolean(),
        team_full: v.boolean(),
        available_slug: v.nullable(v.string()),
        command_taken: v.boolean(),
      }),
    ),
    executedRows(result),
  );
  return (
    decision ?? {
      user_full: true,
      team_full: true,
      available_slug: null,
      command_taken: true,
    }
  );
};
