import { describe, expect, test } from "bun:test";

import { SKILL_TIERS } from "@/api/db/schema";
import { skillEditAccess } from "@/api/lib/agent-skills/access";
import {
  mayWriteSkill,
  type SkillWrite,
} from "@/api/lib/agent-skills/skill-tier";
import {
  authorizedMemberRole,
  sessionMemberRole,
} from "@/api/lib/permission-authorization";
import { callerTierOf } from "@/api/tests/helpers/caller-skill-tier";

type SkillPermission = "comment" | "delete" | "update";
const ownerKey = (permissions: SkillPermission[]) =>
  authorizedMemberRole({
    role: "owner",
    credential: {
      type: "attenuated",
      permissions: { agentSkill: permissions },
    },
  });

const CREDENTIALS = [
  {
    name: "a member's session",
    memberRole: sessionMemberRole("member"),
    spends: ["edit", "delete"],
  },
  {
    name: "an intern's session",
    memberRole: sessionMemberRole("intern"),
    spends: [],
  },
  {
    name: "an owner's key that updates",
    memberRole: ownerKey(["update"]),
    spends: ["edit"],
  },
  {
    name: "an owner's key that deletes",
    memberRole: ownerKey(["delete"]),
    spends: ["delete"],
  },
  {
    name: "an owner's key that comments",
    memberRole: ownerKey(["comment"]),
    spends: [],
  },
] as const satisfies readonly {
  name: string;
  memberRole: ReturnType<typeof sessionMemberRole>;
  spends: readonly SkillWrite[];
}[];

const WRITES_OF_TIER = {
  view: [],
  edit: ["edit"],
  admin: ["edit", "delete"],
} as const satisfies Record<
  (typeof SKILL_TIERS)[number],
  readonly SkillWrite[]
>;

describe("what a tier lets a credential write", () => {
  test.each(CREDENTIALS)("$name", ({ memberRole, spends }) => {
    for (const tier of SKILL_TIERS) {
      const skill = { tier: callerTierOf(tier) };
      for (const write of ["edit", "delete"] as const) {
        expect(mayWriteSkill({ memberRole, skill, write })).toBe(
          WRITES_OF_TIER[tier].some((held) => held === write) &&
            spends.some((spent) => spent === write),
        );
      }
      const edits = mayWriteSkill({ memberRole, skill, write: "edit" });
      const access = (origin: "authored" | "bundled") =>
        skillEditAccess({ memberRole, skill: { ...skill, origin } });
      expect(access("authored")).toBe(edits ? "content" : "none");
      expect(access("bundled")).toBe(edits ? "enablement" : "none");
    }
  });
});
