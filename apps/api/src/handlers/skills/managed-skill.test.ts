import { describe, expect, test } from "bun:test";

import type { AgentSkillScope } from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";

import { requireSkillManager } from "./managed-skill";

const reader = mintAuthProviderId<"user">();
const colleague = mintAuthProviderId<"user">();
const client = toSafeId<"contact">("00000000-0000-4000-8000-000000000001");

type RefusalOptions = {
  boundClientId?: typeof client | null;
  role?: "member" | "owner";
  scope: AgentSkillScope;
  userId: string;
};

const refusalStatus = ({
  boundClientId = null,
  role = "member",
  scope,
  userId,
}: RefusalOptions) => {
  const result = requireSkillManager({
    action: "edit",
    memberRole: sessionMemberRole(role),
    skill: {
      boundClientId,
      boundWorkspaceId: null,
      origin: "authored",
      scope,
      userId,
    },
    userId: reader,
  });
  return result.isErr() ? result.error.status : null;
};

describe("a skill the person may not edit", () => {
  test("is not found while it is a colleague's private one, whatever the role", () => {
    for (const role of ["member", "owner"] as const) {
      expect(refusalStatus({ role, scope: "private", userId: colleague })).toBe(
        404,
      );
    }
  });

  test("is refused as such once the person can see it", () => {
    expect(refusalStatus({ scope: "team", userId: colleague })).toBe(403);
    expect(
      refusalStatus({
        boundClientId: client,
        scope: "private",
        userId: reader,
      }),
    ).toBe(403);
    expect(refusalStatus({ scope: "private", userId: reader })).toBeNull();
  });
});
