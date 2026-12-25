import { Result } from "better-result";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { loadVisibleSkill } from "@/api/lib/agent-skills/access";
import type { SafeId } from "@/api/lib/branded-types";

type SkillReplayAuthorizationOptions = {
  params: { skillId: SafeId<"agentSkill"> };
  scopedDb: ScopedDb;
  session: { activeOrganizationId: SafeId<"organization"> };
};

/** A write under a skill answers its repeat only while the caller sees that skill. */
export const authorizeSkillReplay = async ({
  params,
  scopedDb,
  session,
}: SkillReplayAuthorizationOptions) =>
  await scopedDb(async (tx) =>
    Result.map(
      await loadVisibleSkill(tx, {
        skillId: params.skillId,
        organizationId: session.activeOrganizationId,
      }),
      () => undefined,
    ),
  );
