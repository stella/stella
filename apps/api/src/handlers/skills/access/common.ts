import * as v from "valibot";

import {
  SKILL_GRANTEE_TYPES,
  SKILL_REVIEW_POLICIES,
  SKILL_TIERS,
} from "@/api/db/schema";
import {
  authProviderIdSchema,
  resourceIdSchema,
} from "@/api/lib/custom-schema";

const grantTarget = v.strictObject({
  skillId: v.nullable(resourceIdSchema("agentSkill")),
  granteeType: v.picklist(SKILL_GRANTEE_TYPES),
  granteeGroupId: v.nullable(resourceIdSchema("organizationGroup")),
  granteeUserId: v.nullable(authProviderIdSchema),
});

type GrantTarget = v.InferOutput<typeof grantTarget>;

const matchesGrantee = ({
  granteeType,
  granteeGroupId,
  granteeUserId,
}: GrantTarget) =>
  (granteeType === "group") === (granteeGroupId !== null) &&
  (granteeType === "user") === (granteeUserId !== null);
const granteeHint =
  "Supply the ID matching granteeType and set unused IDs to null. For organization, set both IDs to null.";

export const removeAccessBody = v.pipe(
  grantTarget,
  v.check(matchesGrantee, granteeHint),
);
const setGrantBody = v.pipe(
  v.strictObject({ ...grantTarget.entries, tier: v.picklist(SKILL_TIERS) }),
  v.check((grant) => matchesGrantee(grant), granteeHint),
);

export const setAccessBody = v.union([
  setGrantBody,
  v.strictObject({
    skillId: resourceIdSchema("agentSkill"),
    reviewPolicy: v.picklist(SKILL_REVIEW_POLICIES),
  }),
]);
