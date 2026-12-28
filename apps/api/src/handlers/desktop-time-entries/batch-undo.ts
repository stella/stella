import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import {
  desktopTimeEntryBatchSchema,
  desktopTimeEntryBatchUndoResponseSchema,
} from "@stll/api-contract/desktop-time-entries";

import { resultTx, safeDbFromScoped } from "@/api/db/safe-db";
import { BILLING_STATUS, desktopTimeEntryBatches } from "@/api/db/schema";
import { timeEntryRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import {
  ACCOUNT_ACCESS,
  createSafeBoundedPublicHandler,
  safePublicHandlerResponseSchemasWithStatusText,
} from "@/api/lib/api-handlers";
import { createAuditRecorder } from "@/api/lib/audit-log";
import {
  prepareTimeEntryDeletion,
  timeEntryNotFound,
} from "@/api/lib/billing/delete-time-entry";
import { timeEntryChanged } from "@/api/lib/billing/time-entry-version";
import { authorizeDesktopAccount } from "@/api/lib/business-registries/desktop/auth";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { hasMemberPermission } from "@/api/lib/permission-authorization";
import { announceResourceSetUpdates } from "@/api/lib/resource-set-realtime";

import { authorizeDesktopTimeEntries } from "./authorize";
import { loadBatchMatters } from "./batch";

const announcementFailure = failureSink({
  event: "desktop-batch-undo.announce",
  expected: [],
});

export const createDesktopBatchUndoEndpoint = (
  authorizeAccount: typeof authorizeDesktopAccount = authorizeDesktopAccount,
  announce = announceResourceSetUpdates,
) =>
  createSafeBoundedPublicHandler(
    {
      effect: "write",
      featureAccess: { type: "required", featureId: "time-billing" },
      contract: "patch",
      accountAccess: ACCOUNT_ACCESS.sandbox,
      mcp: { type: "internal", reason: "auth_plumbing" },
      cache: { kind: "none" },
      body: v.strictObject({
        idempotencyKey: desktopTimeEntryBatchSchema.entries.idempotencyKey,
        entryId: resourceIdSchema("timeEntry"),
      }),
      response: safePublicHandlerResponseSchemasWithStatusText(
        desktopTimeEntryBatchUndoResponseSchema,
      ),
      aggregateMutation: { type: "aggregate", aggregates: ["desktopBatch"] },
    },
    async function* ({ request, body: { idempotencyKey, entryId } }) {
      const account = yield* Result.await(
        authorizeDesktopTimeEntries(request, authorizeAccount),
      );
      const { organizationId, userId, memberRole } = account;
      if (!hasMemberPermission(memberRole, { timeEntry: ["delete"] })) {
        return Result.err(
          new HandlerError({
            status: 403,
            message: "Time entry deletion is not permitted",
          }),
        );
      }
      const outcome = yield* Result.await(
        resultTx(account.safeDb, async (tx) => {
          await withAggregateLock({
            aggregate: "desktopBatch",
            tx,
            id: { organizationId, userId, idempotencyKey },
          });
          return await Result.gen(async function* () {
            const ownReceipt = and(
              eq(desktopTimeEntryBatches.organizationId, organizationId),
              eq(desktopTimeEntryBatches.userId, userId),
              eq(desktopTimeEntryBatches.idempotencyKey, idempotencyKey),
            );
            const [receipt] = await tx
              .select()
              .from(desktopTimeEntryBatches)
              .where(ownReceipt)
              .limit(1);
            const entries = receipt?.result?.entries;
            const original = entries?.find((entry) => entry.id === entryId);
            if (!entries || !original) {
              return Result.err(timeEntryNotFound());
            }
            const [matter] = await loadBatchMatters(tx, organizationId, [
              original.matterId,
            ]);
            if (!matter) {
              return Result.err(timeEntryNotFound());
            }
            if (original.undo === "removed") {
              return Result.ok({ type: "already_removed" } as const);
            }
            if (original.undo !== "available" || !original.updatedAt) {
              return Result.err(timeEntryChanged());
            }
            // The shared delete holds the billing source lock through the version
            // comparison, deletion, audit and acknowledgement on this transaction.
            const workspaceId = matter.id;
            const recordAuditEvent = createAuditRecorder({
              organizationId,
              userId,
              workspaceId,
              request,
              server: null,
            });
            const deletion = yield* Result.await(
              Result.gen(() =>
                prepareTimeEntryDeletion({
                  safeDb: safeDbFromScoped(async (run) => await run(tx)),
                  workspaceId,
                  actor: { userId, memberRole },
                  recordAuditEvent,
                  intent: {
                    type: "activityUndo",
                    recordRemoval: async (event) => {
                      const updated = entries.map((entry) =>
                        entry.id === entryId
                          ? { ...entry, undo: "removed" as const }
                          : entry,
                      );
                      const [saved] = await tx
                        .update(desktopTimeEntryBatches)
                        .set({ result: { entries: updated } })
                        .where(ownReceipt)
                        .returning({
                          key: desktopTimeEntryBatches.idempotencyKey,
                        });
                      if (!saved) {
                        return timeEntryNotFound();
                      }
                      await recordAuditEvent(tx, event);
                      return undefined;
                    },
                  },
                  body: {
                    id: entryId,
                    expectedStatus: BILLING_STATUS.DRAFT,
                    expectedUpdatedAt: original.updatedAt,
                  },
                }),
              ),
            );
            if (deletion.type !== "ready") {
              return Result.err(timeEntryChanged());
            }
            const removed = yield* Result.await(Result.gen(deletion.remove));
            if (!removed.deleted) {
              return Result.err(timeEntryChanged());
            }
            return Result.ok({ type: "removed", workspaceId } as const);
          });
        }),
      );
      if (outcome.type === "already_removed") {
        return Result.ok(outcome);
      }
      const result = { type: "removed" } as const;
      const announcement = Result.try(() =>
        announce({
          realtime: timeEntryRealtimeUpdates,
          organizationId,
          workspaceId: outcome.workspaceId,
          result,
        }),
      );
      if (Result.isError(announcement)) {
        observeFailure(announcement.error, { sink: announcementFailure });
      }
      return Result.ok(result);
    },
  );
const undoDesktopBatchEntry = createDesktopBatchUndoEndpoint();
export default undoDesktopBatchEntry;
