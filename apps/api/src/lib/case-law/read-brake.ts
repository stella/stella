import { panic, TaggedError } from "better-result";

import { backoffDelay } from "@stll/concurrency/backoff-delay";
import type {
  HealthConfig,
  Verdict,
  VerdictKind,
} from "@stll/db-load-gate/health";

import { LoadIndicatorsDeniedError } from "@/api/db/indicator-query";
import { contextStore } from "@/api/lib/async-context/context-stores";
import { CASE_LAW_MAINTENANCE_LANE } from "@/api/lib/db/case-law-maintenance-lane-key";
import {
  type PayloadDeadlineWaitError,
  refusePayloadDeadlineWait,
} from "@/api/lib/legal-search/payload-deadline";

/**
 * How a script reads the case-law tables. Its transactions wait for the
 * database-load verdict, run one at a time and end by a statement timeout, all
 * by this one word.
 */
export const CASE_LAW_READ_KINDS = {
  /** Walks a table page by page: it can wait for hours, and yields between pages. */
  paged: {
    statementTimeoutMs: 60_000,
    maxHeldMs: "config",
    runsWhen: ["normal"],
    pauses: true,
    keepsLane: null,
  },
  /**
   * Reads inside a run that writes under the maintenance lane. It waits like
   * `paged`, since an unfinished run is worse than a late one, and does not
   * rest: the run's own writes set its pace. While it is held, everything that
   * queues for the lane waits behind it, so each hold names the lane.
   */
  "write-paced": {
    statementTimeoutMs: 60_000,
    maxHeldMs: "config",
    runsWhen: ["normal"],
    pauses: false,
    keepsLane: `${CASE_LAW_MAINTENANCE_LANE.domain}/${CASE_LAW_MAINTENANCE_LANE.lane}`,
  },
  /** A few short reads somebody waits for: a long hold ends it instead. */
  interactive: {
    statementTimeoutMs: 30_000,
    maxHeldMs: 60_000,
    runsWhen: ["normal", "degraded"],
    pauses: false,
    keepsLane: null,
  },
  /** One statement over a large table. */
  "whole-table": {
    statementTimeoutMs: 4 * 60_000,
    maxHeldMs: "config",
    runsWhen: ["normal"],
    pauses: false,
    keepsLane: null,
  },
  /**
   * No brake here, for one of two reasons. The script asks the verdict itself
   * before each page. Or it can lead back from a flip: that way must stand open
   * exactly when the database is under load, so it is never held.
   */
  "self-governed": null,
} as const satisfies Record<
  string,
  {
    statementTimeoutMs: number;
    maxHeldMs: number | "config";
    runsWhen: readonly VerdictKind[];
    pauses: boolean;
    /** The lane the run around these reads holds, and keeps while they wait. */
    keepsLane: string | null;
  } | null
>;

/**
 * How long all reads of one turn may be held together. A worker gives a turn
 * 45 minutes, so a held one ends by its own word long before that.
 */
export const CASE_LAW_TURN_MAX_HELD_MS = 5 * 60_000;

const BRAKES = {
  ...CASE_LAW_READ_KINDS,
  /** One turn of a process that lives on; only `withCaseLawReadTurn` reads so. */
  turn: {
    statementTimeoutMs: 4 * 60_000,
    maxHeldMs: CASE_LAW_TURN_MAX_HELD_MS,
    runsWhen: ["normal"],
    pauses: false,
    keepsLane: null,
  },
} as const;

export const CASE_LAW_TURN_STATEMENT_TIMEOUT_MS =
  BRAKES.turn.statementTimeoutMs;

export type CaseLawReadKind = keyof typeof CASE_LAW_READ_KINDS;

/** The kinds any script may choose. The others are given out by the list below. */
type OpenReadKind = "paged" | "interactive";

/**
 * Every script that reads by one of the other kinds, by its path in this
 * package. A session takes such a kind only from here, so a new script that
 * needs one is a new line in this list.
 */
export const LISTED_SCRIPT_READS = {
  "src/scripts/backfill-legislation-corpus-storage.ts": "self-governed",
  "src/scripts/backfill-legislation-version-changes.ts": "self-governed",
  "src/scripts/backfill-legislation-work-names.ts": "self-governed",
  "src/scripts/corpus-generation.ts": "self-governed",
  "src/scripts/eu-ecj-maintenance.ts": "self-governed",
  "src/scripts/link-source-twins.ts": "self-governed",
  "src/scripts/link-superseded-index-decisions.ts": "self-governed",
  "src/scripts/load-bulk-case-law-part.ts": "self-governed",
  "scripts/ingestion-status.ts": "whole-table",
  "src/scripts/adapter-health.ts": "whole-table",
  "src/scripts/case-law-held-attachment-census.ts": "whole-table",
  "src/scripts/corpus-slice-census.ts": "whole-table",
  "src/scripts/export-corpus-slice.ts": "whole-table",
  "src/scripts/link-republished-decisions.ts": "whole-table",
  "src/scripts/normalize-case-numbers.ts": "whole-table",
  "src/scripts/polarity-system-one-compare.ts": "whole-table",
  "src/scripts/repair-decision-dates.ts": "whole-table",
  "src/scripts/repair-legacy-usa-court-ids.ts": "whole-table",
  "src/scripts/verify-decision-identifiers.ts": "whole-table",
  "src/scripts/case-law-source-backfill.ts": "write-paced",
  "src/scripts/replay-case-law-source.ts": "write-paced",
} as const satisfies Record<string, Exclude<CaseLawReadKind, OpenReadKind>>;

type ListedScript = keyof typeof LISTED_SCRIPT_READS;

/** How a session reads: a kind open to all, or the one listed for the script. */
export type CaseLawScriptReads = OpenReadKind | { listedFor: ListedScript };

export const caseLawReadKindOf = (
  reads: CaseLawScriptReads,
): CaseLawReadKind =>
  typeof reads === "string" ? reads : LISTED_SCRIPT_READS[reads.listedFor];
export type BrakedReadKind = Exclude<keyof typeof BRAKES, "self-governed">;

/** A read the load verdict held for as long as its kind may wait. */
class CaseLawReadHeldError extends TaggedError("CaseLawReadHeldError")<{
  message: string;
  heldMs: number;
  verdict: Verdict;
}> {}

/** Why a session answers nothing more. */
export type CaseLawReadRefusal =
  CaseLawReadHeldError | LoadIndicatorsDeniedError | PayloadDeadlineWaitError;

export type CaseLawReadHold = {
  reads: BrakedReadKind;
  heldMs: number;
  /** How long until the verdict is asked again. */
  waitMs: number;
  verdict: VerdictKind;
  signals: Verdict["signals"];
  /** The lane that stays taken meanwhile: whoever queues for it waits for this. */
  keepsLane: string | null;
};

/** One verdict answers for the short transactions that follow it. */
export const VERDICT_FRESH_MS = 5000;
/** An interactive read asks again soon: it waits a minute at most. */
const INTERACTIVE_RETRY_MS = 5000;

type CaseLawReadBrakeOptions = {
  reads: BrakedReadKind;
  readVerdict: () => Promise<Verdict>;
  config: Pick<
    HealthConfig,
    | "maxHeldMs"
    | "holdBackoffMs"
    | "holdBackoffCapMs"
    | "minSleepMs"
    | "maxSleepMs"
  >;
  clock: () => number;
  sleep: (milliseconds: number) => Promise<void>;
  onHold: (hold: CaseLawReadHold) => void;
  /** Told once, with the failure the session gives to every later read. */
  onEnded: (refusal: CaseLawReadRefusal) => void;
};

/** The brakes whose transaction the current work runs in, by their identity. */
const openTransactions = contextStore<ReadonlySet<symbol>>(
  "case-law.read-transaction",
);

const holdReasons = ({ signals }: Verdict): string =>
  signals
    .filter(({ kind }) => kind !== "normal" && kind !== "not_configured")
    .map(({ indicator, kind, reason }) => `${indicator} ${kind}: ${reason}`)
    .join("; ");

/**
 * Admits a session's transactions one at a time. The verdict is asked while no
 * transaction is open, so a held read holds nothing itself. A transaction
 * opened inside a running one could only wait for its own parent, so it is a
 * programming error and refused at once. So is one opened while a payload's
 * deadline runs, which the wait would use up.
 *
 * A session that was held too long, was refused the load reading, or asked
 * inside such a deadline, answers nothing more: a caller that takes the failure
 * for a bad payload cannot carry on past it, and `onEnded` fails the run even
 * if it was the last read.
 */
export const createCaseLawReadBrake = ({
  reads,
  readVerdict,
  config,
  clock,
  sleep,
  onHold,
  onEnded,
}: CaseLawReadBrakeOptions) => {
  const { maxHeldMs, runsWhen, pauses, keepsLane } = BRAKES[reads];
  const longestHoldMs = maxHeldMs === "config" ? config.maxHeldMs : maxHeldMs;
  const brake = Symbol("case-law-read-brake");
  /** Transactions that wait for the running one, in the order they came. */
  const waiting: (() => void)[] = [];
  let isTaken = false;
  let answered: { verdict: Verdict; at: number } | null = null;
  let pauseMs = 0;
  /** By the reads of this turn before the current one. */
  let turnHeldMs = 0;
  let ended: CaseLawReadRefusal | null = null;
  const end = (refusal: CaseLawReadRefusal): void => {
    if (ended === null) {
      ended = refusal;
      onEnded(refusal);
    }
  };

  const takeTurn = async (): Promise<void> => {
    if (!isTaken) {
      isTaken = true;
      return;
    }
    const { promise, resolve } = Promise.withResolvers<undefined>();
    waiting.push(() => resolve(undefined));
    await promise;
  };
  const passTurn = (): void => {
    const handOver = waiting.shift();
    if (handOver === undefined) {
      isTaken = false;
    } else {
      handOver();
    }
  };

  /** A right the database refuses stays refused: the session ends, unheld. */
  const verdictOrEnd = async (): Promise<Verdict> => {
    try {
      return await readVerdict();
    } catch (error) {
      if (LoadIndicatorsDeniedError.is(error)) {
        end(error);
      }
      throw error;
    }
  };

  const currentVerdict = async (): Promise<Verdict> => {
    if (answered !== null && clock() - answered.at < VERDICT_FRESH_MS) {
      return answered.verdict;
    }
    const verdict = await verdictOrEnd();
    answered = { verdict, at: clock() };
    return verdict;
  };

  const admit = async (): Promise<void> => {
    if (pauseMs > 0) {
      await sleep(pauseMs);
      pauseMs = 0;
    }
    const since = clock();
    for (let holds = 0; ; holds += 1) {
      const verdict = await currentVerdict();
      if (runsWhen.some((kind) => kind === verdict.kind)) {
        if (reads === "turn" && holds > 0) {
          turnHeldMs += clock() - since;
        }
        return;
      }
      const heldMs = turnHeldMs + clock() - since;
      if (heldMs >= longestHoldMs) {
        const held = new CaseLawReadHeldError({
          message: `The database-load brake held ${reads === "turn" ? "the reads of this turn" : "this read"} for ${String(Math.round(heldMs / 1000))} s; run it again later. ${holdReasons(verdict)}`,
          heldMs,
          verdict,
        });
        end(held);
        throw held;
      }
      const waitMs = Math.min(
        longestHoldMs - heldMs,
        reads === "interactive"
          ? INTERACTIVE_RETRY_MS
          : backoffDelay(Math.min(holds, 30), {
              baseMs: config.holdBackoffMs,
              maxMs: config.holdBackoffCapMs,
            }),
      );
      onHold({
        reads,
        heldMs,
        waitMs,
        verdict: verdict.kind,
        signals: verdict.signals,
        keepsLane,
      });
      await sleep(waitMs);
      answered = null;
    }
  };

  const admitted = async <T>(transaction: () => Promise<T>): Promise<T> => {
    if (ended !== null) {
      throw ended;
    }
    await admit();
    const startedAt = clock();
    try {
      return await openTransactions.run(
        new Set(openTransactions.getStore()).add(brake),
        transaction,
      );
    } finally {
      if (pauses) {
        // As long as the page took: a walk takes half of the time at most.
        pauseMs = Math.min(
          config.maxSleepMs,
          Math.max(config.minSleepMs, clock() - startedAt),
        );
      }
    }
  };

  return async <T>(transaction: () => Promise<T>): Promise<T> => {
    if (openTransactions.getStore()?.has(brake) === true) {
      return panic(
        "A read-only case-law session runs one transaction at a time: read through the open one instead of opening another inside it",
      );
    }
    const refused = refusePayloadDeadlineWait();
    if (refused !== null) {
      end(refused);
      throw refused;
    }
    await takeTurn();
    try {
      return await admitted(transaction);
    } finally {
      // A failed read is its caller's; the next one still gets its turn.
      passTurn();
    }
  };
};

export type CaseLawReadBrake = ReturnType<typeof createCaseLawReadBrake>;
