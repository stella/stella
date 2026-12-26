import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { timeEntries } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import {
  assertUnchangedSince,
  expectedUpdatedAtSchema,
  VERSION_CONFLICT_ERROR_CODE,
} from "@/api/lib/optimistic-concurrency";

/** The `updatedAt` a reviewer read of each entry they decide on. */
export const reviewedVersionsSchema = v.optional(
  v.pipe(
    v.array(
      v.strictObject({
        id: resourceIdSchema("timeEntry"),
        updatedAt: v.nullable(expectedUpdatedAtSchema),
      }),
    ),
    v.maxLength(LIMITS.timeEntriesApprovalBatchMax),
  ),
);

type GuardTimeEntryVersionOptions = {
  entryId: SafeId<"timeEntry">;
  workspaceId: SafeId<"workspace">;
  /** The `updatedAt` the caller read; undefined when it read none. */
  expectedUpdatedAt: string | null | undefined;
};

/** The entry is not what the caller decided on. */
export const timeEntryChanged = () =>
  new HandlerError({
    status: 409,
    code: VERSION_CONFLICT_ERROR_CODE,
    message: "Time entry changed; reload and try again",
  });

/**
 * Refuses a write decided on an older reading of the entry. Call it after
 * `guardRunningTimeEntries`, which holds the row until the transaction ends,
 * and before the write. A row that is gone is left to the write to report.
 */
export const guardTimeEntryVersion = async (
  tx: Transaction,
  { entryId, workspaceId, expectedUpdatedAt }: GuardTimeEntryVersionOptions,
): Promise<HandlerError | null> => {
  if (expectedUpdatedAt === undefined) {
    return null;
  }
  const [stored] = await tx
    .select({ updatedAt: timeEntries.updatedAt })
    .from(timeEntries)
    .where(
      and(
        eq(timeEntries.id, entryId),
        eq(timeEntries.workspaceId, workspaceId),
      ),
    )
    .limit(1);
  return stored === undefined
    ? null
    : assertUnchangedSince({
        storedUpdatedAt: stored.updatedAt,
        expectedUpdatedAt,
        resource: "Time entry",
      });
};
