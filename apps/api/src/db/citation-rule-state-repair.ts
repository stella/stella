/**
 * Binds a citation's resolution rule to its state: a rule names the arm that
 * drew a resolved edge, so an unresolved row carries none. Every writer keeps
 * that already; the repair proves it for stored rows and then makes the
 * database refuse anything else, in three phases that run in order inside
 * one unit:
 *
 * 1. clear any rule an unresolved row still carries, in bounded windows of
 *    the primary key, each under the citation graph lock and recorded with
 *    its count; a finished walk is marked on its checkpoint, so a later pass
 *    resumes at the next phase instead of walking again;
 * 2. after the full walk, install the CHECK as NOT VALID through the gate's
 *    writer-blocking ladder, so new writes are held to it;
 * 3. validate it, which proves every stored row satisfies it. A row the walk
 *    could not have seen fails the validation once: with every new write now
 *    held to the CHECK, one more walk is a fixed point, so the unit walks
 *    again and validates again, and only a second failure blocks it.
 *
 * Nothing is enforced before the stored rows are clear, and no statement
 * waits on the table's ACCESS EXCLUSIVE lock past the ladder's bound. A load
 * hold or a lost lock wait during the walk defers the unit to its next pass.
 */
import { panic, Result } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import {
  BackfillHeldError,
  BackfillLockWaitError,
  runBackfillPass,
} from "@stll/db-load-gate/backfill-pass";
import type { Verdict } from "@stll/db-load-gate/health";
import { Temporal } from "@stll/time";

import { caseLawCitations } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { runExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import {
  CITATION_RESOLUTION_STATUS,
  CITATION_RULE_REQUIRES_RESOLVED,
} from "@/api/lib/case-law/citation-resolution-status";
import { replayRawWrite } from "@/api/lib/case-law/replay-write";
import { isLockWaitRefusal } from "@/api/lib/pg-error";
import { recordSystemAudit } from "@/api/lib/system-audit/record";
import { isRecord } from "@/api/lib/type-guards";

import { loadGateHealthConfig } from "../env-online-index";
import {
  BACKFILL_SEED_SQL,
  backfillSeedParams,
  createBackfillRuntime,
} from "./backfill-runtime";
import {
  readBackfillCheckpointCompletion,
  readConstraintPresence,
} from "./online-constraint-completion";
import {
  ensureCheckConstraintNotValid,
  OnlineConstraintViolatedError,
  validateOnlineConstraints,
} from "./online-ddl";
import type { OnlineCheckConstraint, OnlineTableGate } from "./online-ddl";
import {
  attemptHeldBy,
  ONLINE_DEFERRED_ATTEMPT,
  onlineMigrationParams,
} from "./online-migration-connection";
import type {
  MigrationOwnedOnlineRepair,
  OnlineMigrationConnection,
  OnlineMigrationOutcome,
  OnlineRepairCompletion,
} from "./online-migration-connection";

const REPAIR_NAME = "case-law-citation-rule-state";
const TABLE_NAME = "case_law_citations";
/** Primary-key window per batch: the walk's cost per batch, cleared or not. */
const WINDOW = 1000;
/** The walk checkpoint's cursor once a full walk has finished. */
const WALK_COMPLETE = "walked";
/** The floor before a deferred walk is tried again. */
const RETRY_FLOOR_MS = 1000;

const CITATION_RULE_STATE_CONSTRAINT = {
  tableName: TABLE_NAME,
  ...CITATION_RULE_REQUIRES_RESOLVED,
} as const satisfies OnlineCheckConstraint;

const READ_WALK_SQL =
  "SELECT cursor FROM public.database_backfill_states WHERE name = $1";
const SET_WALK_CURSOR_SQL =
  "UPDATE public.database_backfill_states SET cursor = $1 WHERE name = $2";

const dialect = new PgDialect();

/** A drizzle fragment rendered onto the reserved connection's session. */
const bindTo = (connection: Pick<OnlineMigrationConnection, "query">) => ({
  execute: async (query: SQL): Promise<unknown> => {
    const { sql: text, params } = dialect.sqlToQuery(query);
    return await connection.query(text, onlineMigrationParams(params));
  },
});

type RepairRuntimeOptions = {
  readVerdict?: () => Promise<Verdict>;
  sleep?: (milliseconds: number) => Promise<void>;
  clock?: () => number;
  log?: (record: unknown) => void;
  /** Rows per window; tests walk several windows over a few rows. */
  window?: number;
};

const countOf = (row: Record<string, unknown>, key: string): number => {
  const value = row[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    return panic(`Online repair ${REPAIR_NAME}: invalid ${key} in a batch`);
  }
  return value;
};

/** One batch's summary; a miss is a bug, never an empty window. */
const summaryOf = (rows: unknown) => {
  const row: unknown = Array.isArray(rows) ? rows.at(0) : undefined;
  if (
    !isRecord(row) ||
    !(row["last"] === null || typeof row["last"] === "string")
  ) {
    return panic(`Online repair ${REPAIR_NAME}: invalid batch summary`);
  }
  return {
    scanned: countOf(row, "scanned"),
    cleared: countOf(row, "cleared"),
    last: row["last"],
  };
};

/** Phase 1: one full walk of the primary key from its checkpoint. */
const clearStrayRules = async (
  connection: OnlineMigrationConnection,
  {
    readVerdict,
    sleep = Bun.sleep,
    clock,
    log,
    window = WINDOW,
  }: RepairRuntimeOptions,
) => {
  const runtime = createBackfillRuntime({
    slotPriority: { kind: "backfill" },
    name: REPAIR_NAME,
    tableName: TABLE_NAME,
    initialSize: window,
    config: loadGateHealthConfig(),
    connection,
    readVerdict,
    clock,
    log,
  });
  const subject = createSafeId<"systemScriptRun">();
  try {
    return await runBackfillPass({
      holdPolicy: "propagate",
      sleep,
      ...(clock === undefined ? {} : { clock }),
      step: async () =>
        await runtime.step(async ({ tx, size, cursor }) => {
          const page = Math.min(size, window);
          const batch = await runExclusiveCitationGraphTransaction(
            async (run) => await run(bindTo(tx)),
            async (graphTx) => {
              const summary = summaryOf(
                await replayRawWrite({
                  table: caseLawCitations,
                  values: { resolutionRuleId: null },
                  predicate: sql`${caseLawCitations.id} = "page".id
                    AND ${caseLawCitations.resolutionStatus} <> ${CITATION_RESOLUTION_STATUS.RESOLVED}`,
                  operation: { kind: "update", from: sql`"page"` },
                  ctes: [
                    {
                      name: "page",
                      query: sql`SELECT ${caseLawCitations.id} AS id
                        FROM ${caseLawCitations}
                        WHERE ${caseLawCitations.id} > coalesce(${cursor}::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
                        ORDER BY ${caseLawCitations.id}
                        LIMIT ${page}`,
                    },
                  ],
                  result: {
                    kind: "query",
                    name: "cleared",
                    columns: sql`1`,
                    query: sql`SELECT
                      (SELECT count(*) FROM "page")::int AS scanned,
                      (SELECT id::text FROM "page" ORDER BY id DESC LIMIT 1) AS last,
                      (SELECT count(*) FROM "cleared")::int AS cleared`,
                  },
                }).execute({ kind: "session", connection: tx }),
              );
              await recordSystemAudit(
                graphTx,
                "system:case-law-citation-rule-clear",
                { subject, counts: { clearedRules: summary.cleared } },
              );
              return summary;
            },
          );
          return {
            cursor: batch.last,
            done: batch.scanned < page,
            value: batch.cleared,
          };
        }),
    });
  } finally {
    await runtime.close();
  }
};

type WalkState = "none" | "partial" | "walked";

const readWalk = async (
  connection: Pick<OnlineMigrationConnection, "query">,
): Promise<WalkState> => {
  const row = (await connection.query(READ_WALK_SQL, [REPAIR_NAME])).at(0);
  if (row === undefined) {
    return "none";
  }
  if (
    !isRecord(row) ||
    !(row["cursor"] === null || typeof row["cursor"] === "string")
  ) {
    return panic(`Online repair ${REPAIR_NAME}: invalid walk checkpoint`);
  }
  return row["cursor"] === WALK_COMPLETE ? "walked" : "partial";
};

const nowMs = () => Temporal.Now.instant().epochMilliseconds;

/** A lost lock wait moved nothing; the next pass tries again. */
const LOCK_WAIT_DEFERRAL = {
  type: "deferred",
  step: REPAIR_NAME,
  attempt: ONLINE_DEFERRED_ATTEMPT.notStarted,
  retryAfterMs: RETRY_FLOOR_MS,
} as const satisfies OnlineMigrationOutcome;

/**
 * Walks the rest of the table and marks the walk finished, or defers on a
 * load hold or a lost lock wait; either leaves its checkpoint to resume from.
 */
const walk = async (
  connection: OnlineMigrationConnection,
  options: RepairRuntimeOptions,
): Promise<OnlineMigrationOutcome | null> => {
  const pass = await clearStrayRules(connection, options);
  if (pass.isErr()) {
    const { error } = pass;
    if (error instanceof BackfillHeldError) {
      return {
        type: "deferred",
        step: REPAIR_NAME,
        ...attemptHeldBy(error.heldBy),
        retryAfterMs: Math.max(
          RETRY_FLOOR_MS,
          (error.holdUntil ?? 0) - (options.clock ?? nowMs)(),
        ),
      };
    }
    if (error instanceof BackfillLockWaitError) {
      return LOCK_WAIT_DEFERRAL;
    }
    throw error;
  }
  // A run stopped before this line walks again from its checkpoint.
  await connection.execute(SET_WALK_CURSOR_SQL, [WALK_COMPLETE, REPAIR_NAME]);
  return null;
};

const presenceOf = async (
  connection: Pick<OnlineMigrationConnection, "query">,
) =>
  await readConstraintPresence({
    connection,
    constraintName: CITATION_RULE_STATE_CONSTRAINT.constraintName,
    tableName: TABLE_NAME,
    reader: `Online repair ${REPAIR_NAME}`,
  });

const readCompletion = async (
  connection: OnlineMigrationConnection,
): Promise<OnlineRepairCompletion> => {
  if ((await presenceOf(connection)) === "valid") {
    return { type: "complete" };
  }
  // The walk's checkpoint is the durable pending work until validation.
  return await readBackfillCheckpointCompletion({
    connection,
    repairName: REPAIR_NAME,
    backfillName: REPAIR_NAME,
    reason: `constraint ${CITATION_RULE_STATE_CONSTRAINT.constraintName} is not validated`,
  });
};

const validate = async (
  connection: OnlineMigrationConnection,
  tables: OnlineTableGate,
) =>
  await validateOnlineConstraints({
    connection,
    tables,
    constraints: [CITATION_RULE_STATE_CONSTRAINT],
  });

export const createCitationRuleStateRepair = (
  options: RepairRuntimeOptions = {},
): MigrationOwnedOnlineRepair => ({
  introducedBy: "20261207140000_case_law_citation_rule_state",
  name: REPAIR_NAME,
  needsIndexes: [],
  readCompletion,
  repair: async (connection, tables) => {
    if ((await presenceOf(connection)) === "valid") {
      return { type: "complete" };
    }
    // Phase 1, unless a walk already finished. A database that never held a
    // citation has nothing to walk (and no load source to gate a walk on).
    const walkState = await readWalk(connection);
    let walked = walkState === "walked";
    if (walkState === "none") {
      // ACCESS SHARE behind a queued DDL request can lose its lock wait;
      // nothing is durable yet, so that is a deferral, not a failure.
      const probe = await Result.tryPromise({
        try: async () =>
          await connection.query(`SELECT 1 FROM public.${TABLE_NAME} LIMIT 1`),
        catch: (cause: unknown) => cause,
      });
      if (Result.isError(probe)) {
        if (isLockWaitRefusal(probe.error)) {
          return LOCK_WAIT_DEFERRAL;
        }
        throw probe.error;
      }
      if (probe.value.length === 0) {
        // Recorded as walked, so a later deferral reads pending, as it
        // does after a walk over rows.
        await connection.execute(
          BACKFILL_SEED_SQL,
          backfillSeedParams({
            name: REPAIR_NAME,
            initialCursor: WALK_COMPLETE,
            config: loadGateHealthConfig(),
            initialSize: options.window ?? WINDOW,
          }),
        );
        walked = true;
      }
    }
    if (!walked) {
      const stopped = await walk(connection, options);
      if (stopped !== null) {
        return stopped;
      }
    }
    // Phase 2: only now are new writes held to the rule.
    const installed = await ensureCheckConstraintNotValid({
      connection,
      tables,
      constraint: CITATION_RULE_STATE_CONSTRAINT,
      step: REPAIR_NAME,
    });
    if (installed.type === "deferred") {
      return installed;
    }
    // Phase 3: prove the stored rows.
    const validated = await Result.tryPromise({
      try: async () => await validate(connection, tables),
      catch: (cause: unknown) => cause,
    });
    if (Result.isOk(validated)) {
      return validated.value;
    }
    if (!(validated.error instanceof OnlineConstraintViolatedError)) {
      throw validated.error;
    }
    // A row no walk saw: every new write is now held to the CHECK, so one
    // more walk clears what is left for good. A second violation means the
    // walk and the CHECK disagree, a bug: the unit blocks, and each retry
    // of the blocked unit repeats this walk.
    await connection.execute(SET_WALK_CURSOR_SQL, [null, REPAIR_NAME]);
    const stopped = await walk(connection, options);
    if (stopped !== null) {
      return stopped;
    }
    return await validate(connection, tables);
  },
});

export const CITATION_RULE_STATE_REPAIR = createCitationRuleStateRepair();
