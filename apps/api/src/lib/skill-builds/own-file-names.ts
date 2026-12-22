import { Result } from "better-result";
import { asc, eq, sql } from "drizzle-orm";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db-types";
import { agentSkillResources, agentSkills } from "@/api/db/schema";
import {
  findSkillDraftNames,
  type SkillDraftName,
} from "@/api/lib/agent-skills/draft-names";
import type { SafeId } from "@/api/lib/branded-types";
import { readBounded } from "@/api/lib/db/read-bounded";
import { LIMITS } from "@/api/lib/limits";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

/** Characters one scan reads; a skill holding more is answered as unread. */
const SCAN_MAX_CHARS = 1_000_000;

const NAME_SCAN_SINK = failureSink({
  event: "skill_build.name_scan_failed",
  expected: [],
});

/** The names a skill's files hold, or that nobody looked for them. */
export type SkillNameScan =
  { status: "scanned"; names: SkillDraftName[] } | { status: "not_scanned" };

type ScanSavedSkillNamesArgs = {
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
  scopedDb: ScopedDb;
  skillId: SafeId<"agentSkill">;
};

/**
 * Look for names of people and organizations in files saved as they are. The
 * skill is already stored, so a scan that fails is reported to its author
 * rather than failing the save.
 */
export const scanSavedSkillNames = async ({
  organizationId,
  safeDb,
  scopedDb,
  skillId,
}: ScanSavedSkillNamesArgs): Promise<SkillNameScan> => {
  const scan = await Result.gen(async function* () {
    const texts = yield* Result.await(
      safeDb(async (tx) => {
        const [size] = await tx
          .select({
            chars: sql<number>`(length(${agentSkills.body}) + coalesce((select sum(length(${agentSkillResources.content})) from ${agentSkillResources} where ${agentSkillResources.skillId} = ${agentSkills.id}), 0))::int`,
          })
          .from(agentSkills)
          .where(eq(agentSkills.id, skillId))
          .limit(1);
        if (size === undefined || size.chars > SCAN_MAX_CHARS) {
          return null;
        }
        const bodies = await tx
          .select({ text: agentSkills.body })
          .from(agentSkills)
          .where(eq(agentSkills.id, skillId))
          .limit(1);
        const files = await readBounded(
          tx
            .select({
              path: agentSkillResources.path,
              text: agentSkillResources.content,
            })
            .from(agentSkillResources)
            .where(eq(agentSkillResources.skillId, skillId))
            .orderBy(asc(agentSkillResources.path)),
          LIMITS.agentSkillResourcesPerSkill,
        );
        if (files.type === "overflow") {
          return null;
        }
        return [
          ...bodies.map(({ text }) => text),
          ...files.rows.flatMap(({ path, text }) => [path, text]),
        ];
      }),
    );
    if (texts === null) {
      return Result.ok<SkillNameScan>({ status: "not_scanned" });
    }
    const names = yield* Result.await(
      findSkillDraftNames({
        organizationId,
        scopedDb,
        texts,
        workspaceId: null,
      }),
    );
    return Result.ok<SkillNameScan>({ status: "scanned", names });
  });
  if (Result.isError(scan)) {
    observeFailure(scan.error, {
      sink: NAME_SCAN_SINK,
      ctx: { organizationId },
    });
    return { status: "not_scanned" };
  }
  return scan.value;
};
