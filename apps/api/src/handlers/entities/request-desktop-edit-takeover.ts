import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";

import { member, user } from "@/api/db/auth-schema";
import { allOf } from "@/api/db/predicates";
import { desktopEditSessions } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { lockDesktopEditSession } from "@/api/lib/db/aggregate-lock";
import { closeSessionConnections } from "@/api/lib/desktop-edit-session-notifications";
import { liveDesktopEditSessionPredicates } from "@/api/lib/desktop-edit-session-predicates";
import {
  BROWSER_EDIT_LEASE_MS,
  canMemberStillEdit,
} from "@/api/lib/desktop-edit-sessions";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { broadcastWorkspaceResourceUpdated } from "@/api/lib/resource-realtime";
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
    body,
    safeDb,
    session: authSession,
    user: currentUser,
    workspaceId,
    recordAuditEvent,
  }) {
    const result = yield* Result.await(
      safeDb(async (tx) => {
        const editSession = await lockDesktopEditSession(
          tx,
          allOf([
            eq(desktopEditSessions.entityId, body.entityId),
            eq(desktopEditSessions.propertyId, body.propertyId),
            eq(desktopEditSessions.workspaceId, workspaceId),
            ...liveDesktopEditSessionPredicates(new Date()),
          ]),
        );
        if (!editSession) {
          return { status: "no_session" as const };
        }
        // Access may have ended while this request waited for the lock.
        if (
          !(await canMemberStillEdit(tx, {
            organizationId: authSession.activeOrganizationId,
            userId: currentUser.id,
            workspaceId,
          }))
        ) {
          return { status: "forbidden" as const };
        }

        if (
          editSession.createdBy === currentUser.id &&
          editSession.onExpiry !== "finalize"
        ) {
          return { status: "own_session" as const };
        }

        const now = new Date();
        // An open stream renews six times per lease. A live holder decides
        // whether to finish. Only an unresponsive browser can be evicted.
        if (
          editSession.onExpiry === "finalize" &&
          editSession.tokenExpiresAt.getTime() <=
            now.getTime() + BROWSER_EDIT_LEASE_MS / 2
        ) {
          const released = await tx
            .update(desktopEditSessions)
            .set({ tokenExpiresAt: now })
            .where(eq(desktopEditSessions.id, editSession.id))
            .returning({ id: desktopEditSessions.id });
          if (released.length === 0) {
            return panic("A locked edit session was not released");
          }
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.DESKTOP_EDIT_SESSION,
            resourceId: editSession.id,
            changes: {
              tokenExpiresAt: {
                old: editSession.tokenExpiresAt.toISOString(),
                new: now.toISOString(),
              },
            },
            metadata: { reason: "stale_browser_lock_released" },
          });
          return { status: "released" as const, sessionId: editSession.id };
        }

        const requested = await tx
          .update(desktopEditSessions)
          .set({
            takeoverRequestedBy: currentUser.id,
            takeoverRequestedAt: now,
          })
          .where(eq(desktopEditSessions.id, editSession.id))
          .returning({ id: desktopEditSessions.id });
        if (requested.length === 0) {
          return panic("A locked edit session did not take the request");
        }

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.DESKTOP_EDIT_SESSION,
          resourceId: editSession.id,
          changes: {
            takeoverRequestedBy: {
              old: null,
              new: currentUser.id,
            },
          },
          metadata: { reason: "takeover_requested" },
        });

        // Get the requesting user's name for the notification
        const requestingUser = await tx
          .select({ name: user.name })
          .from(member)
          .innerJoin(user, eq(member.userId, user.id))
          .where(
            and(
              eq(member.userId, currentUser.id),
              eq(member.organizationId, authSession.activeOrganizationId),
            ),
          )
          .limit(1);

        const requestedByName = requestingUser.at(0)?.name ?? currentUser.id;

        return {
          status: "requested" as const,
          onExpiry: editSession.onExpiry,
          sessionId: editSession.id,
          requestedByName,
          requestedAt: now.toISOString(),
        };
      }),
    );

    if (result.status === "no_session") {
      return Result.err(
        new HandlerError({
          status: 404,
          message: "No active desktop edit session found.",
        }),
      );
    }

    if (result.status === "forbidden") {
      return Result.err(
        new HandlerError({
          status: 403,
          code: "forbidden",
          message: "Desktop edit permission was revoked.",
        }),
      );
    }

    if (result.status === "own_session") {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Cannot request takeover of your own session.",
        }),
      );
    }

    if (result.status === "released") {
      closeSessionConnections(result.sessionId);
      broadcastWorkspaceResourceUpdated(
        workspaceId,
        resourceRef({ type: RESOURCE_TYPE.ENTITY, id: body.entityId }),
      );
    } else {
      // Push SSE event after transaction commits to avoid notifying
      // before the DB state is visible.
      broadcastSessionEvent(result.sessionId, {
        type: "takeover-requested",
        data: {
          requestedBy: result.requestedByName,
          requestedAt: result.requestedAt,
        },
      });
    }
    return Result.ok(
      result.status === "released"
        ? { status: result.status }
        : { status: result.status, onExpiry: result.onExpiry },
    );
  },
);
