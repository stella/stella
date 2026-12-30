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
  "late",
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
  const objects = new Set<string>();
  const begin = async () => {
    const id = createSafeId<"pendingUpload">();
    const objectKey = `${scope.organizationId}/${scope.workspaceId}/${id}.docx`;
    (
      await safeDb(async (tx) => {
        await tx
          .insert(intents)
          .values({ ...scope, id, objectKey, status: STATUS.WRITING });
      })
    ).unwrap();
    return { id, objectKey };
  };
  const publish = async ({
    id,
    objectKey,
  }: Awaited<ReturnType<typeof begin>>) => {
    (
      await safeDb(async (tx) => {
        await lockObjectCleanupIntentsForWriter(tx, [id]);
        objects.add(objectKey);
        await retirePublishedObjectCleanupIntentsInTransaction({
          tx,
          intentIds: [id],
        });
      })
    ).unwrap();
  };
  const original = await begin();
  const { id: intentId, objectKey } = original;
  const own = eq(intents.id, intentId);
  let replacementKey: string | undefined;
  let published = false;
  let deletes = 0;
  const cleanup = async (uncertain: boolean) => {
    (
      await cleanupObjectAfterWriter({
        intentId,
        safeDb,
        writeState: uncertain ? "uncertain" : "confirmed",
        deleteObject: async () => {
          deletes++;
          if (uncertain) {
            objects.delete(objectKey);
          } else {
            // Confirmed PUT, failed DELETE.
            objects.add(objectKey);
          }
          return await Promise.resolve(uncertain);
        },
      })
    ).unwrap();
  };
  return async (op: Operation) => {
    switch (op) {
      case "publish":
        await publish(original);
        published = true;
        break;
      case "late":
        if (replacementKey === undefined) {
          const replacement = await begin();
          await publish(replacement);
          replacementKey = replacement.objectKey;
        }
        // The outstanding PUT lands after the first DELETE and a successful retry.
        objects.add(objectKey);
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
            objects.delete(key);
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
    const status = rows.at(0)?.status;
    if (status === STATUS.REPLACED_DRAFT) {
      return panic("A new file is no replaced draft");
    }
    const owner: Ownership = status ?? (published ? "published" : "retired");
    return {
      owner,
      deletes,
      originalPresent: objects.has(objectKey),
      replacementPresent:
        replacementKey !== undefined && objects.has(replacementKey),
    };
  };
};
