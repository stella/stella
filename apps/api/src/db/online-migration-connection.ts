import { panic } from "better-result";

import type { Signal } from "@stll/db-load-gate/health";
import { isStoppedByBusyWindow } from "@stll/db-load-gate/indicators";

import type { RdsFreeStorageReading } from "../lib/db/ebs-balance-reader";
import type { RequiredMigrationIndex } from "../lib/db/required-migration-index";
import type { OnlineTableGate } from "./online-ddl";

/**
 * The connection the online phase of a migration runs on, and the shape of a
 * data repair registered with it. Separate from `online-migrations.ts` so a
 * repair module can name these without importing the registry that names it.
 */

/**
 * A bound parameter. Scalars only: the migrate entrypoint binds through Bun
 * SQL's `unsafe`, which sends a JavaScript array as comma-joined text rather
 * than a PostgreSQL array, while the test database accepts it, so an array
 * parameter would pass every test and fail the deploy. Bind a list as one
 * joined string and split it in SQL (`string_to_array($1, ',')::uuid[]`).
 */
export type OnlineMigrationParam =
  string | number | bigint | boolean | Date | null;

const isOnlineMigrationParam = (
  value: unknown,
): value is OnlineMigrationParam =>
  value === null ||
  value instanceof Date ||
  ["string", "number", "bigint", "boolean"].includes(typeof value);

/**
 * Parameters a query builder rendered, checked for the one shape the
 * migrate connection cannot bind: an array (or any other object) fails here,
 * in tests and deploys alike, instead of reaching the driver.
 */
export const onlineMigrationParams = (
  params: readonly unknown[],
): OnlineMigrationParam[] =>
  params.map((param, index) =>
    isOnlineMigrationParam(param)
      ? param
      : panic(
          `Online migration parameter ${String(index + 1)} is not a scalar; bind lists as a joined string`,
        ),
  );

export type OnlineMigrationConnection = {
  execute: (
    query: string,
    params?: readonly OnlineMigrationParam[],
  ) => Promise<void>;
  query: (
    query: string,
    params?: readonly OnlineMigrationParam[],
  ) => Promise<readonly unknown[]>;
  release: () => void | Promise<void>;
  /** Closes this physical session immediately, including an active statement. */
  terminate?: () => Promise<void>;
};

export type OnlineMigrationPool = {
  reserve: () => Promise<OnlineMigrationConnection>;
};

/** Whether a repair's postcondition already holds, and why it does not. */
export type OnlineRepairCompletion =
  | {
      cause?: unknown;
      reason: string;
      type: "incomplete";
    }
  | {
      type: "pending";
      reason: string;
      cursor: string | null;
      holdUntil: number | null;
      heldSince: number | null;
      /** The admission signals that held the walk, when a verdict held it. */
      heldBy?: readonly Signal[];
    }
  | { type: "complete" };

/**
 * Where an online step stopped. A step whose table-locking work the gate held
 * or cancelled defers the phase at that step: every later step may depend on
 * it, so none of them runs, and the caller runs the phase again after
 * `retryAfterMs`.
 */
export type OnlineMigrationOutcome =
  | { type: "complete" }
  | ({
      type: "deferred";
      step: string;
      retryAfterMs: number;
      reason?: string;
    } & OnlineDeferredAttempt);

/**
 * What became of the work a deferral names. `stopped` work began and was
 * cancelled, so a retry repeats it from the start; the drain bounds those
 * retries. `not_started` work was held before it began, or at a durable
 * checkpoint it resumes from, so waiting costs nothing and is never counted;
 * a statement certain to have lost only its lock wait is such work.
 * `statistics_stopped` names the ANALYZE of a table whose expression indexes
 * are built: no work of the step itself was lost, so only the ANALYZE is
 * counted, under its table.
 */
export const ONLINE_DEFERRED_ATTEMPT = {
  stopped: "stopped",
  notStarted: "not_started",
  statisticsStopped: "statistics_stopped",
} as const;
type OnlineDeferredAttempt =
  | {
      attempt: typeof ONLINE_DEFERRED_ATTEMPT.stopped;
    }
  | {
      attempt: typeof ONLINE_DEFERRED_ATTEMPT.notStarted;
      /** A configured busy window held the work back, whatever else did. */
      inBusyWindow?: true;
    }
  | {
      attempt: typeof ONLINE_DEFERRED_ATTEMPT.statisticsStopped;
      tableName: string;
    };

/** The attempt of work these admission signals held at its checkpoint. */
export const attemptHeldBy = (
  heldBy: readonly Signal[] = [],
): Extract<OnlineDeferredAttempt, { attempt: "not_started" }> =>
  isStoppedByBusyWindow(heldBy)
    ? { attempt: ONLINE_DEFERRED_ATTEMPT.notStarted, inBusyWindow: true }
    : { attempt: ONLINE_DEFERRED_ATTEMPT.notStarted };

/** A code-owned step follows its source's live postcondition on every boot. */
export type CodeOwnedOnlineStep = {
  type: "code";
  owner: `src/${string}.ts`;
};

export type OnlineStepIntroduction = string | CodeOwnedOnlineStep;

/**
 * A data repair that a schema migration left to the online phase.
 *
 * `repair` runs on the migrate entrypoint under the online-migrations lock,
 * with no statement budget on the session; it owns its own transactions and
 * their budgets, and must converge: every call brings the database closer to
 * `readCompletion` reporting `complete`, an interrupted call is resumed by
 * calling again, and a call on a completed database changes nothing. A
 * statement that locks a table (a validation, an ANALYZE) runs only through
 * `tables`; when the gate defers it, `repair` returns that deferral, the
 * phase defers there as it does at an index, and the next run calls `repair`
 * again.
 *
 * `readCompletion` never repairs. The phase reads it before the repair, and
 * runs no walk when the postcondition already holds, so the fixed point costs
 * one read rather than a pass over the table. Repair mode may defer a durable
 * pending backfill, and every release serves beside its durable `pending`
 * checkpoint, so the data it produces must read as not ready, never as
 * complete, until `readCompletion` says `complete`; the migrate run or the
 * repair's scheduled owner resumes it. `incomplete` work has no checkpoint to
 * resume: the migrate run refuses to finish while it remains. API startup
 * never calls `readCompletion`: it reads shared rows every running task
 * already serves, so it never decides boot, and only the migrate run and the
 * pending runner read it, under their own statement budgets. So
 * `readCompletion` must hold for every row live code writes: a writer that
 * breaks it is the defect.
 */
/**
 * The earlier repairs whose result this one reads, or that it would keep from
 * finishing: a non-empty list of repair names, or `{ none }` stating why
 * neither touches what the other does. An empty list is refused by the type.
 */
export type OnlineRepairNeeds =
  readonly [string, ...string[]] | { readonly none: string };

/** The repair names `needsRepairs` declares, empty when absent or `{ none }`. */
export const neededRepairNames = (
  needsRepairs: OnlineRepairNeeds | undefined,
): readonly string[] =>
  needsRepairs === undefined || "none" in needsRepairs ? [] : needsRepairs;

export type OnlineRepair = {
  introducedBy: OnlineStepIntroduction;
  name: string;
  /**
   * The online indexes this repair reads or installs on; an empty list states
   * that it needs none. A pending drain does not start the repair while one of
   * them is set aside, and names it as waiting for that index.
   */
  needsIndexes: readonly string[];
  /**
   * The earlier repairs whose result this one reads, or that it would keep
   * from finishing: it does not start while one of them is unfinished. Order
   * alone does not say so, because a repair that waits lets later ones pass.
   * A data repair after another one of its migration states this: a non-empty
   * list of repair names, or `{ none }` with the reason when neither touches
   * what the other does.
   */
  needsRepairs?: OnlineRepairNeeds;
  readCompletion: (
    connection: OnlineMigrationConnection,
  ) => Promise<OnlineRepairCompletion>;
  /**
   * Runs on the migrate entrypoint when `readCompletion` reads the repair
   * complete, in place of `repair`: it records that observation (a watermark
   * that keeps later reads cheap) and never changes data a reader serves.
   */
  recordComplete?: (connection: OnlineMigrationConnection) => Promise<void>;
  repair: (
    connection: OnlineMigrationConnection,
    tables: OnlineTableGate,
  ) => Promise<OnlineMigrationOutcome>;
};

/**
 * Work only an operator starts, by name. A rebuild runs to completion and
 * waits for writers' open transactions; the gate still cancels it on disk
 * health and on a snapshot wait past its watchdog.
 */
export type OnlineMaintenanceUnit = Omit<
  OnlineRepair,
  "repair" | "readCompletion" | "needsIndexes" | "needsRepairs"
> & {
  /**
   * Whether the receipt the unit last recorded (null before its first run)
   * says nothing is left. Decided from the receipt alone, so the runner and
   * the check for unstarted maintenance cannot disagree.
   */
  isComplete: (receipt: string | null) => boolean;
  repair: (
    connection: OnlineMigrationConnection,
    operations: {
      markStep: (step: string) => void;
      /** Records a step whose work committed, for a later deferral to report. */
      markCompleted: (step: string) => void;
      readFreeStorage: () => Promise<RdsFreeStorageReading>;
      reindex: (
        index: RequiredMigrationIndex,
        rebuild: boolean,
      ) => Promise<OnlineMigrationOutcome>;
      hasIndexArtifacts: (index: RequiredMigrationIndex) => Promise<boolean>;
    },
  ) => Promise<OnlineMigrationOutcome>;
};

/** A migration-owned repair keeps its ledger identity available to callers. */
export type MigrationOwnedOnlineRepair = OnlineRepair & {
  introducedBy: string;
};
