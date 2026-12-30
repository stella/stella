import { sql } from "drizzle-orm";
import * as v from "valibot";

import type { AgentSkillScope } from "@/api/db/schema";
import type { ExecuteTransaction } from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { LIMITS } from "@/api/lib/limits";

const capacityDecisions = v.array(
  v.object({
    user_full: v.boolean(),
    team_full: v.boolean(),
    available_slug: v.nullable(v.string()),
    command_taken: v.boolean(),
  }),
);

const textArray = (values: readonly string[]) =>
  sql`ARRAY[${sql.join(
    values.map((value) => sql`${value}`),
    sql`,`,
  )}]::text[]`;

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
   ${LIMITS.agentSkillsPerUser},${LIMITS.agentSkillsTeamPerOrganization},${scope === "team"},${textArray(candidates)},${command})
 `);
  const [decision] = v.parse(capacityDecisions, executedRows(result));
  return (
    decision ?? {
      user_full: true,
      team_full: true,
      available_slug: null,
      command_taken: true,
    }
  );
};

/** Under the personal lock, probe one successively lower threshold per
 * candidate. The number of negative user_full answers is the number of
 * places we can use, independent of which candidates collide. */
export const availablePrivateSkills = async <
  T extends { slug: string; command: string },
>(
  tx: ExecuteTransaction,
  candidates: readonly T[],
) => {
  const result = await tx.execute(sql`
    SELECT decision.* FROM unnest(
      ${textArray(candidates.map(({ slug }) => slug))},
      ${textArray(candidates.map(({ command }) => command))}
    ) WITH ORDINALITY AS candidate(slug, command, position)
    CROSS JOIN LATERAL public.agent_skill_capacity(
      ${LIMITS.agentSkillsPerUser}::int - (candidate.position::int - 1),
      ${LIMITS.agentSkillsTeamPerOrganization}, false, ARRAY[candidate.slug], candidate.command
    ) AS decision
  `);
  const decisions = v.parse(capacityDecisions, executedRows(result));
  const places = decisions.filter(({ user_full }) => !user_full).length;
  const available = new Set(
    decisions
      .filter(({ command_taken }) => !command_taken)
      .map(({ available_slug }) => available_slug),
  );
  return candidates.filter(({ slug }) => available.has(slug)).slice(0, places);
};
