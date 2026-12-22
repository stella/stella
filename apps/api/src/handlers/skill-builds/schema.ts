import * as v from "valibot";

import {
  skillBuildChangesFields,
  skillBuildRelocationSchema,
} from "@stll/api-contract/skill-build";

import { resourceIdSchema } from "@/api/lib/custom-schema";
import { expectedUpdatedAtSchema } from "@/api/lib/optimistic-concurrency";

export const skillBuildThreadParamsSchema = v.object({
  threadId: resourceIdSchema("chatThread"),
});
export const skillBuildSkillParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
});
export const skillBuildParamsSchema = v.object({
  skillBuildId: resourceIdSchema("skillBuild"),
});

const startFields = {
  country: skillBuildChangesFields.country,
  language: skillBuildChangesFields.language,
};

export const createSkillBuildBodySchema = v.variant("mode", [
  v.strictObject({
    mode: v.literal("stella"),
    threadId: resourceIdSchema("chatThread"),
    ...startFields,
  }),
  v.strictObject({
    mode: v.literal("own_files"),
    skillId: resourceIdSchema("agentSkill"),
    /** The chat an optional check runs in; null when none is on. */
    threadId: v.nullable(resourceIdSchema("chatThread")),
    ...startFields,
  }),
]);

/**
 * What the page changes: the fields the author fills in, the sources they
 * remove and the proposed files they move. Checks are the chat's to write.
 */
export const updateSkillBuildBodySchema = v.strictObject({
  expectedUpdatedAt: expectedUpdatedAtSchema,
  ...startFields,
  bookUse: skillBuildChangesFields.bookUse,
  sources: skillBuildChangesFields.sources,
  /** One proposed file or folder renamed or moved, with its checks. */
  relocation: v.optional(skillBuildRelocationSchema),
});
