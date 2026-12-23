import * as v from "valibot";

import {
  SKILL_BLIND_TEST_DECISIONS,
  SKILL_BLIND_TEST_LIMITS,
  skillBlindTestPointIdSchema,
  skillBlindTestPointsSchema,
} from "@stll/api-contract/skill-blind-test";

import { resourceIdSchema } from "@/api/lib/custom-schema";

export const skillBlindTestParamsSchema = v.object({
  testId: resourceIdSchema("skillBlindTest"),
});

export const skillBlindTestSkillParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
});

export const createSkillBlindTestBodySchema = v.strictObject({
  skillId: resourceIdSchema("agentSkill"),
  workspaceId: resourceIdSchema("workspace"),
  /** The document the matter ended in; no run sees it. */
  outcomeEntityId: resourceIdSchema("entity"),
  /** The documents the skill works from, in this order. */
  documentEntityIds: v.pipe(
    v.array(resourceIdSchema("entity")),
    v.minLength(1),
    v.maxLength(SKILL_BLIND_TEST_LIMITS.documents),
    v.check(
      (ids) => new Set(ids).size === ids.length,
      "Name each document once.",
    ),
  ),
  confirmedUnits: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
});

export const confirmSkillBlindTestPointsBodySchema = v.strictObject({
  points: skillBlindTestPointsSchema,
});

export const decideSkillBlindTestBodySchema = v.strictObject({
  pointId: skillBlindTestPointIdSchema,
  /** Null takes an earlier decision back. */
  decision: v.nullable(v.picklist(SKILL_BLIND_TEST_DECISIONS)),
});
