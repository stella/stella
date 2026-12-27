import type {
  GrantCommand,
  GrantTarget,
  ListedGrant,
  SkillGrant,
} from "@/lib/knowledge/skill-access";

type Tier = SkillGrant["tier"];
type StagedChange = Omit<GrantTarget, "skillId"> & {
  previous: Tier | null;
  tier: Tier | null;
};
const recipient = (target: GrantTarget | StagedChange) =>
  JSON.stringify([
    target.granteeType,
    target.granteeGroupId,
    target.granteeUserId,
  ]);

/** Retain the original direct grant for conflict detection, even across a
 * trip to a file. Inherited access is read again and never staged. */
export const stageSkillAccess = (
  changes: readonly StagedChange[],
  saved: readonly SkillGrant[],
  command: GrantCommand,
): StagedChange[] => {
  const target = command.type === "set" ? command.grant : command.target;
  const key = recipient(target);
  const existing = changes.find((item) => recipient(item) === key);
  const previous = existing
    ? existing.previous
    : (saved.find((grant) => grant.skillId !== null && recipient(grant) === key)
        ?.tier ?? null);
  const tier = command.type === "set" ? command.grant.tier : null;
  const kept = changes.filter((item) => recipient(item) !== key);
  if (tier !== previous) {
    const { granteeType, granteeGroupId, granteeUserId } = target;
    kept.push({ granteeType, granteeGroupId, granteeUserId, previous, tier });
  }
  return kept;
};

export const pendingSkillAccess = (
  skillId: NonNullable<SkillGrant["skillId"]>,
  saved: readonly ListedGrant[],
  changes: readonly StagedChange[],
) => {
  const edits = new Map(changes.map((item) => [recipient(item), item]));
  const rows: ListedGrant[] = [];
  for (const grant of saved) {
    const key = recipient(grant);
    const edit = grant.skillId === null ? undefined : edits.get(key);
    if (!edit) {
      rows.push(grant);
      continue;
    }
    edits.delete(key);
    if (edit.tier !== null) {
      rows.push({ ...grant, tier: edit.tier });
    }
  }
  for (const { tier, previous: _previous, ...target } of edits.values()) {
    if (tier !== null) {
      rows.push({
        ...target,
        skillId,
        tier,
        granteeName: null,
        skillName: null,
      });
    }
  }
  return rows;
};
