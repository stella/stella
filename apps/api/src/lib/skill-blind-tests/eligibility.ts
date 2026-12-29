import { panic, Result } from "better-result";
import { and, eq, inArray, or, sql } from "drizzle-orm";

import { shownSkillCopy } from "@stll/api-contract";
import type { SkillBlindTestRefusal } from "@stll/api-contract/skill-blind-test";
import type { PermissionInput } from "@stll/permissions";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import {
  chatThreads,
  skillBuilds,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  resolveSkillBindingScope,
  skillBindingAllows,
} from "@/api/lib/agent-skills/binding";
import { isSkillText } from "@/api/lib/agent-skills/file-changes";
import { memberSkillEditAccess } from "@/api/lib/agent-skills/member-edit-access";
import { readSkillSnapshot } from "@/api/lib/agent-skills/skill-snapshot";
import { admitsWorkspaceStatus } from "@/api/lib/auth/accessible-workspace";
import type { SafeId } from "@/api/lib/branded-types";
import { readableMattersOfMember } from "@/api/lib/db/member-authority";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { FrozenSkill } from "@/api/lib/skill-blind-tests/contract";
import {
  matterHeld,
  shareLegalHoldFences,
} from "@/api/lib/workspaces/legal-holds/holds";

/**
 * Whether a matter and a skill may be used for a blind test. Asked when a
 * test starts, when its job is claimed, before every model call and before
 * the outcome is read, so a change in between ends the test.
 */

const BLIND_TEST_PERMISSIONS = {
  workspace: ["read"],
  agentSkill: ["create"],
} as const satisfies PermissionInput;

export type BlindTestMatter = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
};

/**
 * Named on the matter, not only allowed in by a role: an administrator who can
 * open every matter does not work on every matter.
 */
const isNamedMatterMember = (userId: SafeId<"user">) =>
  sql<boolean>`EXISTS (SELECT 1 FROM ${workspaceMembers} WHERE ${workspaceMembers.workspaceId} = ${workspaces.id} AND ${workspaceMembers.userId} = ${userId})`;

export type MatterRefusals = ReadonlyMap<
  SafeId<"workspace">,
  SkillBlindTestRefusal | null
>;

/**
 * Why each of the matters may not be used, null for one that may. The one rule
 * for a test's list, its page and its runs.
 */
export const matterRefusals = async (
  tx: Transaction,
  {
    organizationId,
    userId,
    workspaceIds,
  }: Omit<BlindTestMatter, "workspaceId"> & {
    workspaceIds: readonly SafeId<"workspace">[];
  },
): Promise<MatterRefusals> => {
  const requested = [...new Set(workspaceIds)];
  if (requested.length === 0) {
    return new Map();
  }
  const readable = await readableMattersOfMember({
    db: tx,
    organizationId,
    userId,
    workspaceIds: requested,
    permissions: BLIND_TEST_PERMISSIONS,
  });
  // A hold placed from here on waits for `tx`.
  await shareLegalHoldFences({ tx, organizationIds: [organizationId] });
  const rows = await tx
    .select({
      held: matterHeld,
      id: workspaces.id,
      named: isNamedMatterMember(userId),
      status: workspaces.status,
    })
    .from(workspaces)
    .where(
      and(
        inArray(workspaces.id, requested),
        eq(workspaces.organizationId, organizationId),
      ),
    );
  const matters = new Map(rows.map((row) => [row.id, row]));
  const refusalOf = (id: SafeId<"workspace">): SkillBlindTestRefusal | null => {
    const matter = matters.get(id);
    if (matter === undefined || !matter.named) {
      return "not_matter_member";
    }
    // A test is run on how a matter ended, so an archived one is as good.
    if (!admitsWorkspaceStatus(matter.status, "active-or-archived")) {
      return "matter_deleting";
    }
    if (!readable.has(id)) {
      return "not_matter_member";
    }
    return matter.held ? "legal_hold" : null;
  };
  return new Map(requested.map((id) => [id, refusalOf(id)]));
};

/** The answer for a matter that was asked about. */
export const requireRefusal = (
  refusals: MatterRefusals,
  workspaceId: SafeId<"workspace">,
): SkillBlindTestRefusal | null => {
  const refusal = refusals.get(workspaceId);
  return refusal === undefined
    ? panic("The matter was not asked about")
    : refusal;
};

/** The rule for one matter. */
export const matterRefusal = async (
  tx: Transaction,
  { organizationId, userId, workspaceId }: BlindTestMatter,
): Promise<SkillBlindTestRefusal | null> => {
  const refusals = await matterRefusals(tx, {
    organizationId,
    userId,
    workspaceIds: [workspaceId],
  });
  return requireRefusal(refusals, workspaceId);
};

export type BlindTestSkill =
  | { type: "refused"; refusal: SkillBlindTestRefusal }
  | { type: "ready"; skill: FrozenSkill; contentHash: string };

export const loadBlindTestSkill = async (
  safeDb: SafeDb,
  {
    organizationId,
    skillId,
    userId,
    workspaceId,
  }: BlindTestMatter & { skillId: SafeId<"agentSkill"> },
): Promise<Result<BlindTestSkill, HandlerError | SafeDbError>> => {
  const scope = await resolveSkillBindingScope({
    homeWorkspaceId: workspaceId,
    otherWorkspaceIds: [],
    safeDb,
  });
  if (Result.isError(scope)) {
    return Result.err(scope.error);
  }
  const access = await safeDb(
    async (tx) =>
      await memberSkillEditAccess(tx, { organizationId, skillId, userId }),
  );
  if (Result.isError(access)) {
    return Result.err(access.error);
  }
  // Test rows require edit access even when the publication is readable.
  // Refuse before loading documents or preparing a queued run.
  if (access.value === "none") {
    return Result.ok({ type: "refused", refusal: "skill_unavailable" });
  }
  const snapshot = await readSkillSnapshot(safeDb, {
    organizationId,
    skillId,
    state: shownSkillCopy({ access: access.value, lookAtDraft: false }),
    userId,
  });
  if (Result.isError(snapshot)) {
    return HandlerError.is(snapshot.error) && snapshot.error.status === 404
      ? Result.ok({ type: "refused", refusal: "skill_unavailable" })
      : Result.err(snapshot.error);
  }
  const { files, skill } = snapshot.value;
  if (!skillBindingAllows(scope.value, skill)) {
    return Result.ok({ type: "refused", refusal: "skill_bound_elsewhere" });
  }
  return Result.ok({
    type: "ready",
    contentHash: skill.contentHash,
    skill: {
      id: skill.id,
      name: skill.name,
      description: skill.description,
      files: files
        .filter(isSkillText)
        .map(({ content, path }) => ({ content, path })),
    },
  });
};

/** Whether one of the author's build chats for the skill read the matter. */
export const buildChatReadMatter = async (
  tx: Transaction,
  {
    organizationId,
    skillId,
    userId,
    workspaceId,
  }: BlindTestMatter & { skillId: SafeId<"agentSkill"> },
): Promise<boolean> => {
  const rows = await tx
    .select({ id: chatThreads.id })
    .from(skillBuilds)
    .innerJoin(chatThreads, eq(chatThreads.id, skillBuilds.threadId))
    .where(
      and(
        eq(skillBuilds.organizationId, organizationId),
        eq(skillBuilds.userId, userId),
        eq(skillBuilds.skillId, skillId),
        or(
          eq(chatThreads.workspaceId, workspaceId),
          sql`${chatThreads.dataWorkspaceIds} @> ARRAY[${workspaceId}]::uuid[]`,
        ),
      ),
    )
    .limit(1);
  return rows.length > 0;
};
