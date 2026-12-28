import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { IDEMPOTENCY_KEY_REUSED_CODE } from "@stll/api-contract";
import {
  desktopTimeEntryBatchStatusRequestSchema,
  desktopTimeEntryBatchStatusSchema,
} from "@stll/api-contract/desktop-time-entries";
import { MEMBER_ACCESS_LOST_CODE } from "@stll/api-contract/refusal-constants";

import { abortableTx, abortTransaction } from "@/api/db/safe-db";
import { desktopTimeEntryBatches } from "@/api/db/schema";
import {
  ACCOUNT_ACCESS,
  createSafeBoundedPublicHandler,
  safePublicHandlerResponseSchemasWithStatusText,
} from "@/api/lib/api-handlers";
import { authorizeDesktopAccount } from "@/api/lib/business-registries/desktop/auth";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { hasMemberPermission } from "@/api/lib/permission-authorization";

import { authorizeDesktopTimeEntries } from "./authorize";
import {
  desktopBatchFingerprint,
  loadBatchMatters,
  removedBatchReply,
} from "./batch";

export const createDesktopTimeEntryBatchStatusEndpoint = (
  authorizeAccount: typeof authorizeDesktopAccount = authorizeDesktopAccount,
) =>
  createSafeBoundedPublicHandler(
    {
      effect: "write",
      contract: "patch",
      accountAccess: ACCOUNT_ACCESS.sandbox,
      mcp: { type: "internal", reason: "auth_plumbing" },
      cache: { kind: "none" },
      body: desktopTimeEntryBatchStatusRequestSchema,
      response: safePublicHandlerResponseSchemasWithStatusText(
        desktopTimeEntryBatchStatusSchema,
      ),
      aggregateMutation: {
        type: "aggregate",
        aggregates: ["desktopBatch"],
      },
    },
    async function* ({ request, body: { idempotencyKey, entries } }) {
      const account = yield* Result.await(
        authorizeDesktopTimeEntries(request, authorizeAccount),
      );
      const fingerprint =
        entries === undefined
          ? undefined
          : desktopBatchFingerprint({ idempotencyKey, entries });
      const response = yield* Result.await(
        abortableTx(account.safeDb, async (tx) => {
          await withAggregateLock({
            aggregate: "desktopBatch",
            tx,
            id: {
              organizationId: account.organizationId,
              userId: account.userId,
              idempotencyKey,
            },
          });
          const [receipt] = await tx
            .select()
            .from(desktopTimeEntryBatches)
            .where(
              and(
                eq(
                  desktopTimeEntryBatches.organizationId,
                  account.organizationId,
                ),
                eq(desktopTimeEntryBatches.userId, account.userId),
                eq(desktopTimeEntryBatches.idempotencyKey, idempotencyKey),
              ),
            )
            .limit(1);
          if (receipt?.status === "cancelled") {
            return { type: "cancelled" } as const;
          }
          if (receipt) {
            if (!receipt.result) {
              panic("Committed batch receipt has no result");
            }
            const saved = receipt.result.entries;
            const removed = removedBatchReply(receipt.result);
            if (fingerprint === undefined && removed) {
              return {
                ...removed,
                remaining: removed.remaining.map(({ id, matterId, index }) => ({
                  id,
                  matterId,
                  index,
                })),
              };
            }
            if (fingerprint === undefined) {
              // Older clients recover only the IDs from their own request.
              return {
                type: "committed",
                entries: saved.map(({ id, matterId }) => ({ id, matterId })),
              } as const;
            }
            if (
              !hasMemberPermission(account.memberRole, {
                timeEntry: ["create"],
              })
            ) {
              return abortTransaction(
                new HandlerError({
                  status: 403,
                  code: MEMBER_ACCESS_LOST_CODE.role,
                  message: "Time entry creation is not permitted",
                }),
              );
            }
            const matterIds = [
              ...new Set(saved.map((entry) => entry.matterId)),
            ];
            const matters = await loadBatchMatters(
              tx,
              account.organizationId,
              matterIds,
            );
            if (matters.length !== matterIds.length) {
              return abortTransaction(
                new HandlerError({
                  status: 404,
                  code: MEMBER_ACCESS_LOST_CODE.matter,
                  message: "Matter not found",
                }),
              );
            }
            if (receipt.requestFingerprint !== fingerprint) {
              return abortTransaction(
                new HandlerError({
                  status: 409,
                  code: IDEMPOTENCY_KEY_REUSED_CODE,
                  message: "Idempotency key was used for a different batch",
                }),
              );
            }
            if (removed) {
              return removed;
            }
            return {
              type: "committed",
              entries: saved,
              verification: "entries_matched",
            } as const;
          }
          // Absence alone cannot rule out a delayed original request. The same
          // lock and a durable cancellation receipt fence it before local release.
          const result = { type: "cancelled" } as const;
          // audit: skip - Idempotency cancellation bookkeeping creates no time entries.
          await tx.insert(desktopTimeEntryBatches).values({
            organizationId: account.organizationId,
            userId: account.userId,
            idempotencyKey,
            requestFingerprint: null,
            status: result.type,
            result: null,
          });
          return result;
        }),
      );
      return Result.ok(response);
    },
  );

const desktopTimeEntryBatchStatusEndpoint =
  createDesktopTimeEntryBatchStatusEndpoint();

// Status reads and cancellation fencing serialize on the same desktopBatch
// aggregate lock as the batch submission.

export default desktopTimeEntryBatchStatusEndpoint;
