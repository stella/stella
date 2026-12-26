import { panic, Result } from "better-result";
import { and, eq, inArray, sql } from "drizzle-orm";

import { renderMatterReference } from "@stll/api-contract";
import { WORKSPACES_PER_ORGANIZATION_MAX } from "@stll/api-contract/limits";

import { abortTransaction, withResultSavepoint } from "@/api/db/safe-db";
import {
  documentReferenceCounters,
  matterCounters,
  workspaces,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  toNumberPatternScopeKey,
  validateNumberPattern,
} from "@/api/lib/billing/number-pattern";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { isPgConstraintError, PG_ERROR } from "@/api/lib/pg-error";
import { createWorkspaceInTransaction } from "@/api/lib/workspaces/create-workspace-row";

const MATTER_REFERENCE_BATCH_SIZE = 100;
const MAX_MATTER_REFERENCE_ALLOCATION_ROUNDS =
  1 + Math.ceil(WORKSPACES_PER_ORGANIZATION_MAX / MATTER_REFERENCE_BATCH_SIZE);
export const MAX_MATTER_REFERENCE_ALLOCATION_ATTEMPTS =
  MATTER_REFERENCE_BATCH_SIZE * MAX_MATTER_REFERENCE_ALLOCATION_ROUNDS;

export const validatePattern = (pattern: string, padding: number) =>
  validateNumberPattern({ pattern, padding, sequenceDigitsBudget: 6 });

export const toScopeKey = (pattern: string, now: Date) =>
  toNumberPatternScopeKey({ pattern, now });

export {
  DEFAULT_MATTER_NUMBER_PADDING,
  DEFAULT_MATTER_NUMBER_PATTERN,
} from "@stll/api-contract";

type AllocateMatterReferenceOptions = {
  workspace: Omit<
    Parameters<typeof createWorkspaceInTransaction>[1],
    "reference"
  >;
  tx: Transaction;
  organizationId: SafeId<"organization">;
  pattern: string;
  padding: number;
  now: Date;
};

/** Claim a reference by inserting the new matter under the counter lock. */
export const allocateMatterReference = async ({
  workspace,
  tx,
  organizationId,
  pattern,
  padding,
  now,
}: AllocateMatterReferenceOptions): Promise<Result<string, HandlerError>> => {
  const scopeKey = toScopeKey(pattern, now);
  // Reserve the bounded search range under one counter lock. Keep that lock
  // until the chosen sequence is committed, returning unused numbers to it.
  const counters = await tx
    .insert(matterCounters)
    .values({
      id: createSafeId<"matterCounter">(),
      organizationId,
      scopeKey,
      lastValue: MAX_MATTER_REFERENCE_ALLOCATION_ATTEMPTS,
    })
    .onConflictDoUpdate({
      target: [matterCounters.organizationId, matterCounters.scopeKey],
      set: {
        lastValue: sql`${matterCounters.lastValue} + ${MAX_MATTER_REFERENCE_ALLOCATION_ATTEMPTS}`,
      },
    })
    .returning({ lastValue: matterCounters.lastValue });
  const counter = counters.at(0);
  if (!counter) {
    panic("Failed to create matter counter");
  }
  const candidates = Array.from(
    { length: MAX_MATTER_REFERENCE_ALLOCATION_ATTEMPTS },
    (_, index) => {
      const sequence =
        counter.lastValue -
        MAX_MATTER_REFERENCE_ALLOCATION_ATTEMPTS +
        index +
        1;
      return {
        sequence,
        reference: renderMatterReference({
          pattern,
          now,
          seq: sequence,
          padding,
        }),
      };
    },
  );
  let selected: (typeof candidates)[number] | undefined;
  for (let round = 0; round < MAX_MATTER_REFERENCE_ALLOCATION_ROUNDS; round++) {
    const batch = candidates.slice(
      round * MATTER_REFERENCE_BATCH_SIZE,
      (round + 1) * MATTER_REFERENCE_BATCH_SIZE,
    );
    // db-await-in-loop: Lock one bounded page in order and stop at the first available reference.
    const ledger = await tx
      .select({ reference: documentReferenceCounters.reference })
      .from(documentReferenceCounters)
      .where(
        and(
          eq(documentReferenceCounters.organizationId, organizationId),
          inArray(
            documentReferenceCounters.reference,
            batch.map(({ reference }) => reference),
          ),
        ),
      )
      .orderBy(documentReferenceCounters.reference)
      .limit(MATTER_REFERENCE_BATCH_SIZE)
      .for("update");
    const unavailable = new Set(ledger.map(({ reference }) => reference));
    let checkedVisible = false;
    // The visible list is only an optimization. The organization-wide unique
    // constraint also covers concurrent inserts and matters outside this scope.
    for (const candidate of batch) {
      if (unavailable.has(candidate.reference)) {
        continue;
      }
      // db-await-in-loop: Ordered inserts stop on the first successful reference under the unique constraint.
      const insert = await withResultSavepoint(tx, async (savepoint) => {
        await createWorkspaceInTransaction(savepoint, {
          ...workspace,
          reference: candidate.reference,
        });
        return Result.ok(undefined);
      });
      if (insert.isOk()) {
        selected = candidate;
        break;
      }
      if (
        !isPgConstraintError(
          insert.error,
          PG_ERROR.UNIQUE_VIOLATION,
          "workspaces_org_reference_uidx",
        )
      ) {
        abortTransaction(insert.error);
      }
      // Only a collision warrants reading visible references. Skip all other
      // occupied candidates in this page without paying for a read on every creation.
      if (!checkedVisible) {
        checkedVisible = true;
        // db-await-in-loop: Resolve all visible collisions in the current bounded page in one query.
        const occupied = await tx
          .select({ reference: workspaces.reference })
          .from(workspaces)
          .where(
            and(
              eq(workspaces.organizationId, organizationId),
              inArray(
                workspaces.reference,
                batch.map((item) => item.reference),
              ),
            ),
          );
        for (const row of occupied) {
          unavailable.add(row.reference);
        }
      }
    }
    if (selected !== undefined) {
      break;
    }
  }
  if (selected !== undefined) {
    await tx
      .update(matterCounters)
      .set({ lastValue: selected.sequence })
      .where(
        and(
          eq(matterCounters.organizationId, organizationId),
          eq(matterCounters.scopeKey, scopeKey),
        ),
      );
    return Result.ok(selected.reference);
  }
  return Result.err(
    new HandlerError({
      status: 409,
      code: "MATTER_REFERENCE_ALLOCATION_EXHAUSTED",
      message:
        "Could not allocate a matter reference. Choose a different matter numbering pattern and try again.",
    }),
  );
};
