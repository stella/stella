import { describe, expect, test } from "bun:test";

import type { AgentSkillScope, SkillTier } from "@/api/db/schema";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { callerTierOf } from "@/api/tests/helpers/caller-skill-tier";

import { requireSkillManager } from "./managed-skill";

const reader = mintAuthProviderId<"user">();
const colleague = mintAuthProviderId<"user">();

type RefusalOptions = {
  role?: "member" | "owner";
  scope: AgentSkillScope;
  tier: SkillTier;
  userId: string;
};

const refusalStatus = ({
  role = "member",
  scope,
  tier,
  userId,
}: RefusalOptions) => {
  const result = requireSkillManager({
    action: "edit",
    memberRole: sessionMemberRole(role),
    skill: { scope, tier: callerTierOf(tier), userId },
    userId: reader,
  });
  return result.isErr() ? result.error.status : null;
};

describe("a skill the person may not edit", () => {
  test("is not found while it is a colleague's private one, whatever the role", () => {
    for (const role of ["member", "owner"] as const) {
      expect(
        refusalStatus({
          role,
          scope: "private",
          tier: "admin",
          userId: colleague,
        }),
      ).toBe(404);
    }
  });

  test("is refused as such once the person can see it", () => {
    for (const [scope, userId] of [
      ["team", colleague],
      ["private", reader],
    ] as const) {
      expect(refusalStatus({ scope, tier: "view", userId })).toBe(403);
      expect(refusalStatus({ scope, tier: "edit", userId })).toBeNull();
    }
  });

  test("names who can give access to a team skill", () => {
    const refused = requireSkillManager({
      action: "edit",
      memberRole: sessionMemberRole("member"),
      skill: { scope: "team", tier: callerTierOf("view"), userId: reader },
      userId: reader,
    });
    expect(refused.isErr() ? refused.error.message : null).toBe(
      "You can view this skill but not edit it. Ask someone who administers it, or an owner or admin of the organization, for access.",
    );
  });
});
