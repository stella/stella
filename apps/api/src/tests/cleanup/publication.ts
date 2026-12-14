import { panic } from "better-result";
import { eq } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db";
import {
  BUFFER_OBJECT_CLEANUP_INTENT_STATUS as STATUS,
  bufferObjectCleanupIntents as intents,
} from "@/api/db/schema";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  BUFFER_INTENT_RECOVERY_RETIRE_AFTER_ATTEMPTS,
  cleanupObjectAfterWriter,
  lockObjectCleanupIntentsForWriter,
  reconcileBufferObjectCleanupIntents,
  retirePublishedObjectCleanupIntentsInTransaction,
} from "@/api/lib/buffer-intent-reconciliation";

export const operations = [
  "publish",
  "abandon",
  "uncertain",
  "sweep",
  "restart",
] as const;
export type Operation = (typeof operations)[number];
export type Ownership =
  "published" | "retired" | "writing" | "recovering" | "orphaned";

export const openPublication = async (
  safeDb: SafeDb,
  scope: {
    workspaceId: SafeId<"workspace">;
    organizationId: SafeId<"organization">;
  },
  sweeper: SafeDb,
) => {
  const intentId = createSafeId<"pendingUpload">();
  const objectKey = `${scope.organizationId}/${scope.workspaceId}/${intentId}.docx`;
  const own = eq(intents.id, intentId);
  let published = false;
  let deletes = 0;
  (
    await safeDb(async (tx) => {
      await tx
        .insert(intents)
        .values({ ...scope, id: intentId, objectKey, status: STATUS.WRITING });
    })
  ).unwrap();
  const cleanup = async (uncertain: boolean) => {
    (
      await cleanupObjectAfterWriter({
        intentId,
        safeDb,
        writeState: uncertain ? "uncertain" : "confirmed",
        deleteObject: async () => {
          deletes++;
          return await Promise.resolve(uncertain);
        },
      })
    ).unwrap();
  };
  return async (op: Operation) => {
    switch (op) {
      case "publish":
        (
          await safeDb(async (tx) => {
            await lockObjectCleanupIntentsForWriter(tx, [intentId]);
            await retirePublishedObjectCleanupIntentsInTransaction({
              tx,
              intentIds: [intentId],
            });
          })
        ).unwrap();
        published = true;
        break;
      case "abandon":
      case "uncertain":
        await cleanup(op === "uncertain");
        break;
      case "sweep":
      case "restart": {
        // Advance the quarantine to its final eligible sweep without sleeping.
        const due = (
          await sweeper(
            async (tx) =>
              await tx
                .update(intents)
                .set({
                  attemptCount: BUFFER_INTENT_RECOVERY_RETIRE_AFTER_ATTEMPTS,
                  nextAttemptAt: new Date(0),
                })
                .where(own)
                .returning({ id: intents.id }),
          )
        ).unwrap();
        if (due.length === 0) {
          break;
        }
        await reconcileBufferObjectCleanupIntents({
          safeDb: sweeper,
          limit: 1,
          deleteObject: async (key) => {
            if (key !== objectKey) {
              return panic("Cleanup crossed object keys");
            }
            deletes++;
            if (op === "restart") {
              await cleanup(true);
            }
            return undefined;
          },
        });
        break;
      }
      default:
        op satisfies never;
        return panic("Unknown file operation");
    }
    const rows = (
      await safeDb(
        async (tx) =>
          await tx.select({ status: intents.status }).from(intents).where(own),
      )
    ).unwrap();
    const owner: Ownership =
      rows.at(0)?.status ?? (published ? "published" : "retired");
    return { owner, deletes };
  };
};
