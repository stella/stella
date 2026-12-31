import { panic } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";

import { allOf } from "@/api/db/predicates";
import { desktopEditSessions } from "@/api/db/schema";
import { status } from "@/api/http/status";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { lockDesktopEditSession } from "@/api/lib/db/aggregate-lock";
import { closeSessionConnections } from "@/api/lib/desktop-edit-session-notifications";
import { liveDesktopEditSessionPredicates } from "@/api/lib/desktop-edit-session-predicates";
import {
  authorizeDesktopEditSession,
  canMemberStillEdit,
  canSessionCreatorStillEdit,
  computeTokenExpiresAt,
  createDesktopEditSessionToken,
  DESKTOP_EDIT_SESSION_TAKEN_OVER_CODE,
  DESKTOP_EDIT_SESSION_TAKEN_OVER_MESSAGE,
  hashDesktopEditSessionToken,
} from "@/api/lib/desktop-edit-sessions";
import { broadcastWorkspaceResourceUpdated } from "@/api/lib/resource-realtime";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { broadcastSessionEvent } from "@/api/lib/sse";

export const respondDesktopEditTakeoverParamsSchema = v.object({
  sessionId: resourceIdSchema("desktopEditSession"),
});

export const respondDesktopEditTakeoverBodySchema = v.object({
  sessionToken: v.pipe(v.string(), v.minLength(64), v.maxLength(64)),
  approved: v.boolean(),
});

type RespondDesktopEditTakeoverHandlerProps = {
  body: { sessionToken: string; approved: boolean };
  sessionId: SafeId<"desktopEditSession">;
  request: Request;
  server: Parameters<typeof createAuditRecorder>[0]["server"];
};

const PERMISSION_REVOKED = {
  code: "desktop_edit_session_permission_revoked",
  message: "Desktop edit permission was revoked.",
} as const;

const NO_PENDING_REQUEST = { message: "No pending takeover request." } as const;

export const respondDesktopEditTakeoverHandler = async ({
  body: { sessionToken, approved },
  sessionId,
  request,
  server,
}: RespondDesktopEditTakeoverHandlerProps) => {
  const authorizedSession = await authorizeDesktopEditSession({
    sessionId,
    sessionToken,
  });

  if (authorizedSession.status === "missing") {
    return status(404, {
      message: "Desktop edit session not found.",
    });
  }

  if (authorizedSession.status === "token-mismatch") {
    return status(409, {
      code: DESKTOP_EDIT_SESSION_TAKEN_OVER_CODE,
      message: DESKTOP_EDIT_SESSION_TAKEN_OVER_MESSAGE,
    });
  }

  if (authorizedSession.status === "token-expired") {
    return status(401, {
      code: "desktop_edit_session_token_expired",
      message: "Desktop edit session token has expired.",
    });
  }

  if (authorizedSession.status === "permission-revoked") {
    return status(403, PERMISSION_REVOKED);
  }

  const recordAuditEvent = createAuditRecorder({
    organizationId: authorizedSession.value.organizationId,
    workspaceId: authorizedSession.value.workspaceId,
    userId: brandPersistedUserId(authorizedSession.value.userId),
    request,
    server,
  });

  const txResult = await authorizedSession.value.scopedDb(async (tx) => {
    const session = await lockDesktopEditSession(
      tx,
      allOf([
        eq(desktopEditSessions.id, sessionId),
        eq(
          desktopEditSessions.sessionTokenHash,
          hashDesktopEditSessionToken(sessionToken),
        ),
        // Browser holders finish their own draft before relinquishing the lock.
        eq(desktopEditSessions.onExpiry, "expire"),
        ...liveDesktopEditSessionPredicates(new Date()),
      ]),
    );
    if (!session || !session.takeoverRequestedBy) {
      return { outcome: "not_found" as const };
    }
    // Access may have ended while this answer waited for the lock.
    if (!(await canSessionCreatorStillEdit(tx, session.id))) {
      return { outcome: "permission_revoked" as const };
    }

    // The edit goes only to somebody who can go on with it.
    const askerMayEdit =
      !approved ||
      (await canMemberStillEdit(tx, {
        organizationId: authorizedSession.value.organizationId,
        userId: brandPersistedUserId(session.takeoverRequestedBy),
        workspaceId: session.workspaceId,
      }));
    if (approved && askerMayEdit) {
      const newToken = createDesktopEditSessionToken({
        userId: session.takeoverRequestedBy,
      });
      const newTokenHash = hashDesktopEditSessionToken(newToken);

      const transferred = await tx
        .update(desktopEditSessions)
        .set({
          createdBy: session.takeoverRequestedBy,
          sessionTokenHash: newTokenHash,
          tokenExpiresAt: computeTokenExpiresAt(
            authorizedSession.value.onExpiry,
          ),
          takeoverRequestedBy: null,
          takeoverRequestedAt: null,
        })
        .where(eq(desktopEditSessions.id, session.id))
        .returning({ id: desktopEditSessions.id });
      if (transferred.length === 0) {
        return panic("A locked edit session was not transferred");
      }

      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.DESKTOP_EDIT_SESSION,
        resourceId: session.id,
        changes: {
          createdBy: {
            old: authorizedSession.value.userId,
            new: session.takeoverRequestedBy,
          },
          takeoverRequestedBy: {
            old: session.takeoverRequestedBy,
            new: null,
          },
        },
        metadata: { reason: "takeover_approved" },
      });

      return {
        outcome: "transferred" as const,
        sessionId: session.id,
        workspaceId: session.workspaceId,
      };
    }

    const cleared = await tx
      .update(desktopEditSessions)
      .set({
        takeoverRequestedBy: null,
        takeoverRequestedAt: null,
      })
      .where(eq(desktopEditSessions.id, session.id))
      .returning({ id: desktopEditSessions.id });
    if (cleared.length === 0) {
      return panic("A locked edit session kept its takeover request");
    }

    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.DESKTOP_EDIT_SESSION,
      resourceId: session.id,
      changes: {
        takeoverRequestedBy: {
          old: session.takeoverRequestedBy,
          new: null,
        },
      },
      metadata: {
        reason: askerMayEdit ? "takeover_denied" : "takeover_asker_lost_access",
      },
    });

    return {
      outcome: askerMayEdit ? ("denied" as const) : ("lapsed" as const),
      workspaceId: session.workspaceId,
    };
  });

  if (txResult.outcome === "not_found") {
    return status(404, NO_PENDING_REQUEST);
  }
  if (txResult.outcome === "permission_revoked") {
    return status(403, PERMISSION_REVOKED);
  }

  // Side effects after transaction commits
  if (txResult.outcome === "transferred") {
    broadcastSessionEvent(txResult.sessionId, {
      type: "session-taken-over",
      data: { message: DESKTOP_EDIT_SESSION_TAKEN_OVER_MESSAGE },
    });
    closeSessionConnections(txResult.sessionId);
  }

  broadcastWorkspaceResourceUpdated(
    txResult.workspaceId,
    resourceRef({
      type: RESOURCE_TYPE.ENTITY,
      id: authorizedSession.value.entityId,
    }),
  );

  if (txResult.outcome === "lapsed") {
    return status(404, NO_PENDING_REQUEST);
  }
  return { status: txResult.outcome };
};
