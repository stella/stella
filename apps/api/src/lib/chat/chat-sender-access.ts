import type { Result } from "better-result";

import { ROLE_GRANTS, roleAllows } from "@stll/permissions/role-grants";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import type { SafeId } from "@/api/lib/branded-types";
import { readMemberStanding } from "@/api/lib/db/member-authority";
import type { MemberRole } from "@/api/lib/member-roles";

/** The member a turn answers, as they stood when it started. */
export type ChatTurnSender = {
  organizationId: SafeId<"organization">;
  role: MemberRole;
};

type ChatSenderAccessLookup = {
  safeDb: SafeDb;
  sender: ChatTurnSender;
  userId: SafeId<"user">;
  /** The chat's matter, or null for a chat outside any. */
  workspaceId: SafeId<"workspace"> | null;
};

/**
 * Whether a turn's sender still has what the turn started with: membership in
 * the organization, the chat's matter, and every right of their role then. A
 * role that allows more keeps the turn.
 */
export const readChatSenderAccess = async ({
  safeDb,
  sender: { organizationId, role },
  userId,
  workspaceId,
}: ChatSenderAccessLookup): Promise<Result<"kept" | "ended", SafeDbError>> =>
  await safeDb(async (tx) => {
    const standing = await readMemberStanding(
      { organizationId, userId, workspaceId },
      tx,
    );
    return standing !== null &&
      standing.reachesMatter &&
      roleAllows(standing.role, ROLE_GRANTS[role])
      ? "kept"
      : "ended";
  });
