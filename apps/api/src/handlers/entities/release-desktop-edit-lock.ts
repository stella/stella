import { panic, Result } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";

import { allOf } from "@/api/db/predicates";
import { desktopEditSessions } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { lockDesktopEditSession } from "@/api/lib/db/aggregate-lock";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transition } from "@/api/lib/db/transitions";
import { closeSessionConnections } from "@/api/lib/desktop-edit-session-notifications";
import { liveOwnDesktopEditSessionTargetPredicates } from "@/api/lib/desktop-edit-session-predicates";
import { canSessionCreatorStillEdit } from "@/api/lib/desktop-edit-sessions";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { broadcastWorkspaceResourceUpdated } from "@/api/lib/resource-realtime";
import { scheduleDesktopEditCheckpointCleanup } from "@/api/lib/scheduler/tasks/desktop-edit-session-expiry-cleanup";
import { broadcastSessionEvent } from "@/api/lib/sse";

const config = {
  effect: "write",
  contract: "patch",
  permissions: { entity: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "session_token_exchange" },
  body: v.object({
    entityId: resourceIdSchema("entity"),
    propertyId: resourceIdSchema("property"),
  }),
} satisfies WorkspaceHandlerConfig;

export default createSafeHandler(
  config,
  async function* ({
    safeDb,
    session: { activeOrganizationId: organizationId },
    workspaceId,
    body,
    user,
    recordAuditEvent,
  }) {
    // Find the session ID before closing (for SSE notification)
    const result = yield* Result.await(
      safeDb(async (tx) => {
        const session = await lockDesktopEditSession(
          tx,
          allOf([
            // A browser has no local copy. Its holder must finish through
            // the editor, or let the server recover its last checkpoint.
            eq(desktopEditSessions.onExpiry, "expire"),
            ...liveOwnDesktopEditSessionTargetPredicates({
              entityId: body.entityId,
              now: new Date(),
              propertyId: body.propertyId,
              userId: user.id,
              workspaceId,
            }),
          ]),
        );
        // Access may have ended while this request waited for the lock.
        if (session && !(await canSessionCreatorStillEdit(tx, session.id))) {
          return { status: "forbidden" as const };
        }
        if (session) {
          const closedAt = new Date();
          const closed = await transition({
            tx,
            spec: TRANSITIONS.desktopEditSessions,
            id: session.id,
            options: {
              from: ["open"],
              to: "cancelled",
              set: { closedAt },
            },
            recordTransitionAuditEvent: async (auditTx) => {
              // Only an open session resumes from its checkpoint.
              await scheduleDesktopEditCheckpointCleanup(auditTx, {
                now: closedAt,
                sessions: [{ ...session, organizationId }],
              });
              await recordAuditEvent(auditTx, {
                action: AUDIT_ACTION.UPDATE,
                resourceType: AUDIT_RESOURCE_TYPE.DESKTOP_EDIT_SESSION,
                resourceId: session.id,
                changes: {
                  status: { old: "open", new: "cancelled" },
                },
                metadata: { reason: "released_by_user" },
              });
            },
          });
          switch (closed.type) {
            case "transitioned":
              break;
            case "stale":
              return panic("Locked desktop edit session failed to close");
            default:
              closed satisfies never;
              return panic("Unhandled desktop edit session transition");
          }
        }

        return { status: "settled" as const, sessionId: session?.id ?? null };
      }),
    );
    if (result.status === "forbidden") {
      return Result.err(
        new HandlerError({
          status: 403,
          code: "forbidden",
          message: "Desktop edit permission was revoked.",
        }),
      );
    }
    const releasedSessionId = result.sessionId;

    // Notify the desktop app via SSE before closing the connection
    if (releasedSessionId) {
      broadcastSessionEvent(releasedSessionId, {
        type: "session-closed",
        data: { reason: "released" },
      });
      closeSessionConnections(releasedSessionId);
      broadcastWorkspaceResourceUpdated(
        workspaceId,
        resourceRef({ type: RESOURCE_TYPE.ENTITY, id: body.entityId }),
      );
    }

    return Result.ok({ released: releasedSessionId !== null });
  },
);
