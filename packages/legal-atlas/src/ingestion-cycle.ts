// parser-output-unchanged: held checkpoint metadata reports cycle progress without changing parsed decisions.
// parser-output-unchanged: Stop dispositions classify cycle failures; parsed decision output is unchanged.
// parser-output-unchanged: a cycle may name the walk it read to its end; parsed decision output is unchanged.
import type { UnusableAnswer } from "./unusable-answer";

/**
 * The page reader's verdict on an answer: its type, and the check that grades
 * it by whether the mint made it. The verdict is made elsewhere.
 */
export { isUnusableAnswer, type UnusableAnswer } from "./unusable-answer";

export const INGESTION_STOP_KIND = {
  SOURCE_UNREACHABLE: "source_unreachable",
  PUBLISHER_REFUSAL: "publisher_refusal",
  DETAIL_IDENTITY_FAILURE: "detail_identity_failure",
  ADAPTER_ERROR: "adapter_error",
  DEADLINE: "deadline",
  INTERNAL_ERROR: "internal_error",
} as const;

export type IngestionStopKind =
  (typeof INGESTION_STOP_KIND)[keyof typeof INGESTION_STOP_KIND];

export const CYCLE_OUTCOMES = [
  "completed",
  "paused",
  "failed",
  "timeout",
] as const;
type CycleOutcome = (typeof CYCLE_OUTCOMES)[number];

export const CYCLE_OUTCOME = {
  COMPLETED: "completed",
  PAUSED: "paused",
  FAILED: "failed",
  TIMEOUT: "timeout",
} as const satisfies {
  [Outcome in CycleOutcome as Uppercase<Outcome>]: Outcome;
};

export const INGESTION_PAUSE_REASON = {
  DECISION_ALLOWANCE_EXHAUSTED: "decision_allowance_exhausted",
  /**
   * The shared load governor stopped the cycle at a page boundary: our own
   * brake, not the publisher, so it neither extends nor ends a failing run.
   */
  LOAD_GOVERNOR_YIELD: "load_governor_yield",
} as const;

type IngestionPauseReason =
  (typeof INGESTION_PAUSE_REASON)[keyof typeof INGESTION_PAUSE_REASON];

export type IngestionCycleTermination =
  | {
      outcome: typeof CYCLE_OUTCOME.COMPLETED;
      stopKind?: never;
      pauseReason?: never;
    }
  | {
      outcome: typeof CYCLE_OUTCOME.PAUSED;
      pauseReason: IngestionPauseReason;
      stopKind?: never;
    }
  | {
      outcome: typeof CYCLE_OUTCOME.FAILED | typeof CYCLE_OUTCOME.TIMEOUT;
      stopKind: IngestionStopKind;
      pauseReason?: never;
      /**
       * The shared page reader read the publisher's answer and found it
       * unusable, so the same answer is expected next time. Only that
       * reader's verdict makes one.
       */
      unusableAnswer?: UnusableAnswer;
    };

/** A source deferred before fetching. Held turns have no ingestion event. */
export const PUBLISHER_HELD_OUTCOME = "held";

export type PublisherHeldCycle = {
  outcome: typeof PUBLISHER_HELD_OUTCOME;
  heldUntilMs: number;
  stopKind?: never;
  pauseReason?: never;
};

/** Source availability is measured separately from defects. */
export const INGESTION_STOP_DISPOSITION = {
  [INGESTION_STOP_KIND.SOURCE_UNREACHABLE]: "source_unavailable",
  [INGESTION_STOP_KIND.PUBLISHER_REFUSAL]: "source_unavailable",
  [INGESTION_STOP_KIND.DETAIL_IDENTITY_FAILURE]: "defect",
  [INGESTION_STOP_KIND.ADAPTER_ERROR]: "defect",
  [INGESTION_STOP_KIND.DEADLINE]: "defect",
  [INGESTION_STOP_KIND.INTERNAL_ERROR]: "defect",
} as const satisfies Record<IngestionStopKind, "source_unavailable" | "defect">;

type IngestionPipelineCounts = {
  inserted: number;
  skipped: number;
  searchVectorFailures: number;
  s3UploadFailures: number;
  pagesProcessed: number;
  /** The cycle advanced only by escalating a listing with a failed document read. */
  escalatedListingStopKind?: IngestionStopKind | undefined;
  /** The walk the cycle read to its end; `nextCursor` is at its start. */
  restartedWalk?: string | undefined;
  nextCursor: string | null;
};

export type IngestionPipelineResult = IngestionPipelineCounts &
  (
    | (PublisherHeldCycle & { haltReason: null })
    | (Extract<
        IngestionCycleTermination,
        { outcome: typeof CYCLE_OUTCOME.COMPLETED }
      > & {
        haltReason: null;
        /** Retry bookkeeping was saved without settling this listing position. */
        holdCheckpoint?: {
          cursorBefore: string | null;
          stopKind: IngestionStopKind;
        };
      })
    | (Exclude<
        IngestionCycleTermination,
        { outcome: typeof CYCLE_OUTCOME.COMPLETED }
      > & { haltReason: string })
  );

export const CYCLE_HALT_REASON = {
  TIMEOUT: "Cycle timeout exceeded",
} as const;
