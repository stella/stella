import { panic, Result } from "better-result";
import { and, eq, isNull, ne } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  NOTIFICATION_ENTITY_TYPE,
  NOTIFICATION_KIND,
} from "@stll/api-contract/notifications";

import { member, user } from "@/api/db/auth-schema";
import { desktopEditSessions } from "@/api/db/schema";
import {
  recoveryDraftExpiresAt,
  retainedRecoveryDraft,
} from "@/api/lib/entities/retained-drafts";
import { defineOwedWork } from "@/api/lib/idempotency/owed-work";
import { fanOutNotifications } from "@/api/lib/notifications/notifications";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { memberReachesMatterSql } from "@/api/lib/workspaces/authorized-workspace-ids";

/**
 * Tells the author of an edit that somebody ended it and until when its saved
 * text is kept. Read when the work runs: a draft gone since is no news, and
 * neither is one whose matter its author can no longer open. The news names
 * who acted, so one who has left the organization since announces nothing.
 */
export const draftKeptWork = defineOwedWork("draft_kept", async (owed, db) => {
  const {
    organizationId,
    payload: { actorUserId, sessionId },
  } = owed;
  const actor = alias(user, "actor");
  const actorMember = alias(member, "actor_member");
  const [kept] = await db
    .select({
      actorName: actor.name,
      closedAt: desktopEditSessions.closedAt,
      userId: member.userId,
      workspaceId: desktopEditSessions.workspaceId,
    })
    .from(desktopEditSessions)
    .innerJoin(actor, eq(actor.id, actorUserId))
    .innerJoin(
      actorMember,
      and(
        eq(actorMember.userId, actor.id),
        eq(actorMember.organizationId, organizationId),
      ),
    )
    .innerJoin(
      member,
      and(
        eq(member.userId, desktopEditSessions.createdBy),
        eq(member.organizationId, organizationId),
      ),
    )
    .innerJoin(user, eq(user.id, member.userId))
    .where(
      and(
        eq(desktopEditSessions.id, sessionId),
        isNull(user.deletedAt),
        ne(member.userId, actor.id),
        retainedRecoveryDraft(),
        memberReachesMatterSql(
          { organizationId, userId: member.userId },
          desktopEditSessions.workspaceId,
        ),
      ),
    )
    .limit(1);
  if (kept === undefined) {
    return Result.ok();
  }
  const closedAt = kept.closedAt ?? panic("A kept draft has a closing time");
  await fanOutNotifications(
    [
      {
        kind: NOTIFICATION_KIND.DRAFT_KEPT,
        metadata: {
          actorName: kept.actorName,
          keptUntil: recoveryDraftExpiresAt(closedAt).getTime(),
        },
        entityType: NOTIFICATION_ENTITY_TYPE.RECOVERY_DRAFT,
        entityId: sessionId,
        workspaceId: kept.workspaceId,
        organizationId,
        userId: brandPersistedUserId(kept.userId),
        idempotencyKey: `draft-kept:${sessionId}`,
      },
    ],
    db,
  );
  return Result.ok();
});
