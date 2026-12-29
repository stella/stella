import { reducesSkillAccess } from "@stll/api-contract/skill-access";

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

export type AccessConflict = {
  change: StagedChange;
  current: Tier | null;
  name: string | null;
};

/** Only a direct grant can supply the previous value checked by the server. */
export const changedSkillAccess = (
  changes: readonly StagedChange[],
  saved: readonly ListedGrant[],
): AccessConflict[] => {
  const conflicts: AccessConflict[] = [];
  const direct = new Map(
    saved
      .filter((grant) => grant.skillId !== null)
      .map((grant) => [recipient(grant), grant]),
  );
  for (const change of changes) {
    const held = direct.get(recipient(change));
    const current = held?.tier ?? null;
    if (change.previous !== current) {
      conflicts.push({ change, current, name: held?.granteeName ?? null });
    }
  }
  return conflicts;
};

export const reconcileSkillAccess = (
  changes: readonly StagedChange[],
  { change, current }: AccessConflict,
  choice: "mine" | "current",
): StagedChange[] =>
  changes.flatMap((item) => {
    if (recipient(item) !== recipient(change)) {
      return [item];
    }
    return choice === "mine" && change.tier !== current
      ? [{ ...change, previous: current }]
      : [];
  });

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

/** Group settings list many skills for one recipient. Review only the
 * selected skill, using its own grant even when the group inherits more. */
export const groupSkillReview = (
  saved: readonly ListedGrant[],
  command: GrantCommand,
) => {
  if (command.type !== "set" || command.grant.skillId === null) {
    return null;
  }
  const { skillId } = command.grant;
  const direct = saved.filter((row) => row.skillId === skillId);
  const changes = stageSkillAccess([], direct, command);
  return changes.every(reducesSkillAccess) ? null : { skillId, changes };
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
