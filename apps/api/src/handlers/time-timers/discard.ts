import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { resultTx } from "@/api/db/safe-db";
import { timeEntries, timeTimers } from "@/api/db/schema";
import { timerRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  deleteLegacyTimerDraft,
  ownedTimers,
  readOwnedTimer,
  timerNotFound,
  timerParams,
} from "@/api/lib/billing/time-timers";
import { announceTimerChange } from "@/api/lib/billing/timer-changes";
import { lockTimerOwner } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { broadcastOrganizationResourceSetUpdated } from "@/api/lib/resource-realtime";

const discardTimer = createSafeRootHandler(
  {
    effect: "write",
    contract: "patch",
    description:
      "Discard your timer and its unconfirmed time. This creates no time entry.",
    permissions: { timeEntry: ["delete"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    featureAccess: { featureId: "time-billing", type: "required" },
    realtime: timerRealtimeUpdates,
    mcp: {
      type: "capability",
      reason: "billing_admin",
      consumesServices: false,
    },
    params: timerParams,
  },
  async function* ({ safeDb, session, user, params, recordAuditEvent }) {
    const owner = {
      organizationId: session.activeOrganizationId,
      userId: user.id,
    };
    const outcome = yield* Result.await(
      resultTx(safeDb, async (tx) => {
        await lockTimerOwner(tx, owner);
        const timer = await readOwnedTimer({ tx, owner, id: params.id });
        if (!timer) {
          return Result.err(timerNotFound());
        }
        const legacy = timer.legacyTimeEntryId
          ? (
              await tx
                .select()
                .from(timeEntries)
                .where(
                  and(
                    eq(timeEntries.id, timer.legacyTimeEntryId),
                    eq(timeEntries.organizationId, owner.organizationId),
                    eq(timeEntries.userId, owner.userId),
                  ),
                )
                .limit(1)
                .for("update")
            ).at(0)
          : undefined;
        if (timer.legacyTimeEntryId && !legacy) {
          return Result.err(
            new HandlerError({
              status: 404,
              message: "Original timer entry is not accessible",
              hint: "Restore access to the original matter before discarding this migrated timer.",
            }),
          );
        }
        const [deleted] = await tx
          .delete(timeTimers)
          .where(and(ownedTimers(owner), eq(timeTimers.id, timer.id)))
          .returning({
            id: timeTimers.id,
            workspaceId: timeTimers.workspaceId,
            state: timeTimers.state,
          });
        if (!deleted) {
          return Result.err(timerNotFound());
        }
        if (legacy) {
          await deleteLegacyTimerDraft({
            tx,
            owner,
            entry: legacy,
            timerId: deleted.id,
            recordAuditEvent,
          });
        }
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.DELETE,
          resourceType: AUDIT_RESOURCE_TYPE.TIME_TIMER,
          resourceId: deleted.id,
          workspaceId: deleted.workspaceId,
          changes: { discarded: { old: deleted.state, new: null } },
        });
        return Result.ok({
          id: deleted.id,
          removedDraft: legacy !== undefined,
        });
      }),
    );
    announceTimerChange(owner);
    // Only a migrated timer has a draft entry, which its lists drop.
    if (outcome.removedDraft) {
      broadcastOrganizationResourceSetUpdated(
        owner.organizationId,
        RESOURCE_TYPE.TIME_ENTRY,
      );
    }
    return Result.ok({ id: outcome.id });
  },
);
export default discardTimer;
