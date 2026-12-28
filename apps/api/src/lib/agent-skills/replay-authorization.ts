import { panic, Result } from "better-result";
import * as v from "valibot";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { loadVisibleSkill } from "@/api/lib/agent-skills/access";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { authorizeOrganizationReplayWith } from "@/api/lib/idempotency/organization-replay-authorization";

type SkillReplayAuthorizationOptions = {
  params: { skillId: SafeId<"agentSkill"> };
  scopedDb: ScopedDb;
  session: { activeOrganizationId: SafeId<"organization"> };
};

/** A write under a skill answers its repeat only while the caller sees that skill. */
const authorizeSkillReplay = async ({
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

/** Runs before the receipt is looked up, for a write whose request names its skill. */
export const authorizeSkillWrite = authorizeOrganizationReplayWith(
  async (
    context: SkillReplayAuthorizationOptions & { user: { id: SafeId<"user"> } },
  ) => await authorizeSkillReplay(context),
);

const createdSkill = v.object({ id: resourceIdSchema("agentSkill") });
const createdSkillAnswer = v.union([
  v.pipe(
    v.object({ skill: createdSkill }),
    v.transform(({ skill }) => skill),
  ),
  createdSkill,
]);

/** A create answers its repeat only while the caller sees the skill it made. */
export const authorizeCreatedSkillReplay = async (
  { scopedDb, session }: Omit<SkillReplayAuthorizationOptions, "params">,
  stored: unknown,
) => {
  const answer = v.safeParse(createdSkillAnswer, stored);
  if (!answer.success) {
    return panic("A stored skill create must name its skill");
  }
  return await authorizeSkillReplay({
    params: { skillId: answer.output.id },
    scopedDb,
    session,
  });
};
