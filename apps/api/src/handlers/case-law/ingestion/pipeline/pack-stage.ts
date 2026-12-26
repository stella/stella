import { Result } from "better-result";

import { detached } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import type {
  CorpusPackStageEntry,
  StagedCorpusWrite,
} from "@/api/lib/legal-search/corpus-pack-batch";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

/** A stage that failed outright; its decisions were written pending instead. */
const packStageNotStaged = failureSink({
  event: "case_law.ingestion.pack_stage_not_staged",
  expected: [],
});

type Parked<Staged> = {
  slot: number;
  entry: CorpusPackStageEntry;
  resolve: (staged: Staged | null) => void;
};

/** Where a running decision is relative to the stage. */
type Phase = "before" | "parked" | "past";

/**
 * The stage a batch's decisions share. `Staged` is what a flush hands each
 * decision back: in the pipeline always a `StagedCorpusWrite`, which only
 * the corpus stage can make.
 */
export type PackStage<Staged = StagedCorpusWrite> = {
  /**
   * Run the batch's decision at `slot` (its record index). The stage tracks
   * each running decision, so it knows when none can still join a pack.
   */
  run: <T>(slot: number, operation: () => Promise<T>) => Promise<T>;
  /**
   * Where the decision at `slot` reaches its row write: with an entry, wait
   * for its payloads to be durable; with null, it has nothing to stage and
   * passes. Either way it stops holding the stage's pack open.
   */
  stage: (
    slot: number,
    entry: CorpusPackStageEntry | null,
  ) => Promise<Staged | null>;
};

/**
 * One pack for the new decisions a batch has ready at once, transferred
 * before any of their rows.
 *
 * A decision parks here once its row is planned. The pack goes out when no
 * decision that was already running when the pack's first member parked is
 * still before this point: each of those might yet join it, and once none
 * is, waiting longer only delays the parked ones. A decision started after
 * that does not hold the pack (it joins it if it parks in time, the next
 * one otherwise), so a stream that keeps refilling its slots cannot hold a
 * pack until the batch ends. A decision already past the stage (writing its
 * row) does not hold it either, so new decisions are prepared while earlier
 * ones write; nor does one held back by an earlier record sharing its key,
 * which has not started. The check runs after the batch's stream has
 * started whatever a finished decision made room for, so a pack is not cut
 * short by a slot about to be refilled.
 */
export const openPackStage = <Staged = StagedCorpusWrite>({
  flush,
}: {
  flush: (
    entries: readonly CorpusPackStageEntry[],
  ) => Promise<Map<SafeId<"caseLawDecision">, Staged>>;
}): PackStage<Staged> => {
  const running = new Map<number, { phase: Phase; started: number }>();
  let started = 0;
  let parked: Parked<Staged>[] = [];
  // The last decision started when the open pack's first member parked.
  let cohort = 0;
  let flushing = false;
  let checkPending = false;

  const cohortStillBefore = (): boolean =>
    [...running.values()].some(
      (decision) => decision.phase === "before" && decision.started <= cohort,
    );

  const enter = (slot: number, phase: Phase): void => {
    const decision = running.get(slot);
    if (decision !== undefined) {
      decision.phase = phase;
    }
  };

  const flushParked = async (): Promise<void> => {
    if (flushing || parked.length === 0 || cohortStillBefore()) {
      return;
    }
    flushing = true;
    try {
      const taken = parked;
      parked = [];
      const staged = await Result.tryPromise({
        try: async () => await flush(taken.map(({ entry }) => entry)),
        catch: (cause) => cause,
      });
      // A stage that failed outright stages nothing: every decision it held
      // takes the pending path, which writes its payload whatever went wrong
      // here. The cause is reported, not swallowed.
      if (Result.isError(staged)) {
        observeFailure(staged.error, {
          sink: packStageNotStaged,
          ctx: { step: "openPackStage.flushParked" },
        });
      }
      for (const { slot, entry, resolve } of taken) {
        enter(slot, "past");
        resolve(
          Result.isOk(staged)
            ? (staged.value.get(entry.decisionId) ?? null)
            : null,
        );
      }
    } finally {
      flushing = false;
    }
    check();
  };

  // Deferred past the microtasks that let the stream start its next items.
  const check = (): void => {
    if (checkPending) {
      return;
    }
    checkPending = true;
    setImmediate(() => {
      checkPending = false;
      // loss-ok: the decisions waiting here have no row yet, and the source
      // position moves only after they are stored, so the next cycle reads them
      // again
      detached(flushParked, "pack-stage.flush");
    });
  };

  return {
    run: async (slot, operation) => {
      started += 1;
      running.set(slot, { phase: "before", started });
      try {
        return await operation();
      } finally {
        running.delete(slot);
        check();
      }
    },
    stage: async (slot, entry) => {
      if (entry === null) {
        enter(slot, "past");
        check();
        return null;
      }
      enter(slot, "parked");
      if (parked.length === 0) {
        cohort = started;
      }
      return await new Promise<Staged | null>((resolve) => {
        parked.push({ slot, entry, resolve });
        check();
      });
    },
  };
};
