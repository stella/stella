import type { SkillGrant } from "@/lib/knowledge/skill-access";

type Tier = SkillGrant["tier"];
export type SkillAccessGroup = {
  id: string;
  name: string;
  userIds: readonly string[];
};

const RANK = { view: 0, edit: 1, admin: 2 } satisfies Record<Tier, number>;

type Source =
  | { kind: "group"; name: string }
  | { kind: "organization" }
  | { kind: "allSkills" };

type DisplayTier = { tier: Tier; source?: Source };

// Display the strongest grant while the menu edits only the chosen row.
export const skillGrantLabels = (
  grants: readonly SkillGrant[],
  groups: readonly SkillAccessGroup[],
) => {
  const members = new Map(groups.map((group) => [group.id, group]));
  const allSkills = new Map<string, Tier>();
  const recipient = (grant: SkillGrant) =>
    JSON.stringify([
      grant.granteeType,
      grant.granteeUserId,
      grant.granteeGroupId,
    ]);
  const inherited = new Map<string, DisplayTier>();
  let team: DisplayTier | undefined;
  for (const grant of grants) {
    if (grant.skillId === null) {
      allSkills.set(recipient(grant), grant.tier);
    }
    if (grant.granteeType === "organization") {
      if (!team || RANK[grant.tier] > RANK[team.tier]) {
        team = { tier: grant.tier, source: { kind: "organization" } };
      }
      continue;
    }
    const group = grant.granteeGroupId && members.get(grant.granteeGroupId);
    if (!group) {
      continue;
    }
    for (const id of group.userIds) {
      const current = inherited.get(id);
      if (!current || RANK[grant.tier] > RANK[current.tier]) {
        inherited.set(id, {
          tier: grant.tier,
          source: { kind: "group", name: group.name },
        });
      }
    }
  }
  return (grant: SkillGrant, includeEqual = false): DisplayTier => {
    const applies = (candidate: Tier, current: Tier) =>
      RANK[candidate] > RANK[current] ||
      (includeEqual && candidate === current);
    let result: DisplayTier = { tier: grant.tier };
    const global = allSkills.get(recipient(grant));
    if (global && applies(global, result.tier)) {
      result = { tier: global, source: { kind: "allSkills" } };
    }
    if (grant.granteeUserId) {
      const fromGroup = inherited.get(grant.granteeUserId);
      if (fromGroup && applies(fromGroup.tier, result.tier)) {
        result = fromGroup;
      }
    }
    if (
      team &&
      grant.granteeType !== "organization" &&
      applies(team.tier, result.tier)
    ) {
      result = team;
    }
    return result;
  };
};
