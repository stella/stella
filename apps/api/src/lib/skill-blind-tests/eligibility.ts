import { Result } from "better-result";
import { and, eq, or, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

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
import { readSkillSnapshot } from "@/api/lib/agent-skills/skill-snapshot";
import { admitsWorkspaceStatus } from "@/api/lib/auth/accessible-workspace";
import type { SafeId } from "@/api/lib/branded-types";
import { hasCurrentReadableWorkspaceMemberPermission } from "@/api/lib/db/member-authority";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { FrozenSkill } from "@/api/lib/skill-blind-tests/contract";
import { requireNoHold } from "@/api/lib/workspaces/legal-holds/holds";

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
export const isNamedMatterMember = ({
  userId,
  workspaceId,
}: {
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | PgColumn;
}) =>
  sql<boolean>`EXISTS (SELECT 1 FROM ${workspaceMembers} WHERE ${workspaceMembers.workspaceId} = ${workspaceId} AND ${workspaceMembers.userId} = ${userId})`;

export const matterRefusal = async (
  tx: Transaction,
  matter: BlindTestMatter,
): Promise<SkillBlindTestRefusal | null> => {
  const row = (
    await tx
      .select({
        named: isNamedMatterMember(matter),
        status: workspaces.status,
      })
      .from(workspaces)
      .where(
        and(
          eq(workspaces.id, matter.workspaceId),
          eq(workspaces.organizationId, matter.organizationId),
        ),
      )
      .limit(1)
  ).at(0);
  if (row === undefined || !row.named) {
    return "not_matter_member";
  }
  // A test is run on how a matter ended, so an archived one is as good.
  if (!admitsWorkspaceStatus(row.status, "active-or-archived")) {
    return "matter_deleting";
  }
  const permitted = await hasCurrentReadableWorkspaceMemberPermission({
    db: tx,
    ...matter,
    permissions: BLIND_TEST_PERMISSIONS,
  });
  if (!permitted) {
    return "not_matter_member";
  }
  const hold = await requireNoHold({
    tx,
    organizationId: matter.organizationId,
    target: { type: "matter", workspaceId: matter.workspaceId },
  });
  return Result.isError(hold) ? "legal_hold" : null;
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
  const snapshot = await readSkillSnapshot(safeDb, {
    organizationId,
    skillId,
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
