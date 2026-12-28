import { expect, test } from "bun:test";

import type {
  GrantTarget,
  ListedGrant,
  SkillGrant,
} from "@/lib/knowledge/skill-access";
import { toSafeId } from "@/lib/safe-id";

import {
  groupSkillReview,
  pendingSkillAccess,
  stageSkillAccess,
} from "./skill-access-selection.logic";

const skillId = toSafeId<"agentSkill">("61da9413-02a6-44d8-9d36-244ed8aab222");
const group = {
  skillId,
  granteeType: "group",
  granteeGroupId: toSafeId<"organizationGroup">(
    "dea99010-c239-4bd0-89df-cfac1ba1f570",
  ),
  granteeUserId: null,
} satisfies GrantTarget;
const direct = {
  ...group,
  tier: "view",
  granteeName: "Partners",
  skillName: null,
} satisfies ListedGrant;
const inherited = {
  ...direct,
  skillId: null,
  tier: "admin",
} satisfies ListedGrant;
const set = (tier: SkillGrant["tier"]) =>
  ({ type: "set", grant: { ...group, tier } }) as const;
const remove = { type: "remove", target: group } as const;

test("group settings review additions and increases on just the selected skill", () => {
  const other = {
    ...direct,
    skillId: toSafeId<"agentSkill">("3b079a27-6b80-40ea-b731-2246737e37bc"),
    tier: "admin" as const,
  };
  const grants = [inherited, other, direct];
  expect(groupSkillReview(grants, set("edit"))?.changes).toMatchObject([
    { previous: "view", tier: "edit" },
  ]);
  expect(groupSkillReview([other], set("view"))?.changes).toMatchObject([
    { previous: null, tier: "view" },
  ]);
  expect(groupSkillReview(grants, remove)).toBeNull();
  expect(
    groupSkillReview([{ ...direct, tier: "admin" }], set("edit")),
  ).toBeNull();
  expect(
    groupSkillReview(grants, {
      type: "set",
      grant: { ...inherited, tier: "edit" },
    }),
  ).toBeNull();
});

test("changing a direct grant keeps the original comparison after returning from a file", () => {
  const edits = stageSkillAccess([], [direct], set("edit"));
  const refreshed = [inherited, { ...direct, tier: "edit" as const }];
  const next = stageSkillAccess(edits, refreshed, set("admin"));
  expect(next).toMatchObject([{ previous: "view", tier: "admin" }]);
  expect(pendingSkillAccess(skillId, refreshed, next)).toEqual([
    inherited,
    { ...direct, tier: "admin" },
  ]);
  expect(stageSkillAccess(edits, [direct], set("view"))).toEqual([]);
});

test("removing a direct grant leaves all-skills access intact", () => {
  const saved = [inherited, direct];
  const edits = stageSkillAccess([], saved, remove);
  expect(edits).toMatchObject([{ previous: "view", tier: null }]);
  expect(pendingSkillAccess(skillId, saved, edits)).toEqual([inherited]);
});

test("adding then removing a recipient cancels the unsaved change", () => {
  const edits = stageSkillAccess([], [inherited], set("view"));
  expect(edits).toMatchObject([{ previous: null, tier: "view" }]);
  expect(pendingSkillAccess(skillId, [inherited], edits)).toEqual([
    inherited,
    { ...direct, granteeName: null },
  ]);
  expect(stageSkillAccess(edits, [inherited], remove)).toEqual([]);
});
