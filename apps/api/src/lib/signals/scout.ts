import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import type { ScoutKey } from "@stll/api-contract/signals";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { SCOUT_RUN_STATUS, scoutRuns } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { captureError } from "@/api/lib/analytics/capture";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { errorTag } from "@/api/lib/errors/error-tag";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { emitSignals } from "@/api/lib/signals/emit";
import type { EmitSignalsResult, NewSignal } from "@/api/lib/signals/emit";

export const SCOUT_REFUSAL = {
  CLAIM_LOST: "claim_lost",
  NOT_PERMITTED: "not_permitted",
  SOURCE_SUPERSEDED: "source_superseded",
} as const;
export type ScoutRefusal = (typeof SCOUT_REFUSAL)[keyof typeof SCOUT_REFUSAL];

export type RunScoutArgs = {
  db: ScopedDb;
  /** Opens the transaction that stores the observation; `db` when omitted. */
  storeDb?: ScopedDb;
  organizationId: SafeId<"organization">;
  scoutKey: ScoutKey;
  /** Produces signals outside the short transaction that stores them. */
  observe: () => NewSignal[] | Promise<NewSignal[]>;
  /**
   * Why the whole observation may no longer be stored, read in the transaction
   * that stores it; null stores it. A refused run is recorded as failed with
   * its reason, so it never reads as one that found nothing.
   */
  refusal?: (tx: Transaction) => Promise<ScoutRefusal | null>;
  /**
   * Drop the individual signals whose source stopped qualifying between the
   * observation and this transaction. `refusal` accepts or rejects a whole
   * observation of one source; this keeps the still-warranted signals of an
   * observation that spans many independent ones.
   */
  screen?: (tx: Transaction, proposed: NewSignal[]) => Promise<NewSignal[]>;
};

export type RunScoutResult = EmitSignalsResult & {
  runId: SafeId<"scoutRun">;
};

/**
 * Execute one scout for one organization and record the run in the census,
 * so "no signals" and "never ran" stay distinguishable. The run row is
 * opened in its own transaction and closed after the observe+emit
 * transaction settles, so a failed observation still leaves a `failed` row.
 */
export const runScout = async ({
  db,
  storeDb = db,
  organizationId,
  scoutKey,
  observe,
  refusal,
  screen,
}: RunScoutArgs): Promise<RunScoutResult> => {
  const runId = createSafeId<"scoutRun">();
  await db((tx) =>
    tx.insert(scoutRuns).values({
      id: runId,
      organizationId,
      scoutKey,
      status: SCOUT_RUN_STATUS.RUNNING,
    }),
  );

  let result: EmitSignalsResult;
  try {
    const proposed = await observe();
    result = await storeDb(async (tx) => {
      const refused = refusal === undefined ? null : await refusal(tx);
      let admitted = refused === null ? proposed : [];
      if (screen && admitted.length > 0) {
        admitted = await screen(tx, admitted);
      }
      const emitted = await emitSignals({
        tx,
        organizationId,
        signals: admitted,
      });
      await tx
        .update(scoutRuns)
        .set({
          status:
            refused === null
              ? SCOUT_RUN_STATUS.SUCCEEDED
              : SCOUT_RUN_STATUS.FAILED,
          error: refused,
          emittedCount: emitted.emittedCount,
          insertedCount: emitted.insertedIds.length,
          finishedAt: new Date(),
        })
        .where(
          and(
            eq(scoutRuns.id, runId),
            eq(scoutRuns.status, SCOUT_RUN_STATUS.RUNNING),
          ),
        );
      return emitted;
    });
  } catch (error) {
    const recorded = await Result.tryPromise(
      async () =>
        await db((tx) =>
          tx
            .update(scoutRuns)
            .set({
              status: SCOUT_RUN_STATUS.FAILED,
              // The structural name only: an observation's message can
              // quote model output or document text.
              error: errorTag(error),
              finishedAt: new Date(),
            })
            .where(
              and(
                eq(scoutRuns.id, runId),
                eq(scoutRuns.status, SCOUT_RUN_STATUS.RUNNING),
              ),
            ),
        ),
    );
    if (Result.isError(recorded)) {
      captureError(
        recorded.error,
        handlerErrorContext("signals.runScout.recorded_error", {
          operation: "signals.scout.record-failure",
          runId,
        }),
      );
    }
    throw error;
  }

  return { ...result, runId };
};
