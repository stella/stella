import { Result, TaggedError } from "better-result";
import { and, asc, eq, lte, sql } from "drizzle-orm";
import * as v from "valibot";

import { rootDb } from "@/api/db/root";
import type { Transaction } from "@/api/db/root";
import { owedWork, type OwedWorkKind } from "@/api/db/schema";
import { detached } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { afterCommit } from "@/api/lib/idempotency/commit-effects";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import type { SchedulerDb } from "@/api/lib/scheduler/types";

/**
 * Work a write owes once it has committed.
 *
 * The write records the work in its own transaction (`oweWork`) and starts it
 * after the commit (`startOwedWork`). The row leaves when the work is done. A
 * start that never happened, or failed, is found by `owedWork.run`, which
 * does the same work from the same row, so the work has to come out the same
 * when it is repeated.
 */

/** The first start owns the row this long; also the length of a later claim. */
const CLAIM_MINUTES = 10;
const RETRY_BASE_MINUTES = 1;
const RETRY_MAX_MINUTES = 6 * 60;
/** Claims of one row before it is dropped, claims whose process ended included. */
export const OWED_WORK_MAX_ATTEMPTS = 8;

const encryptedSchema = v.nullable(v.pipe(v.string(), v.base64()));

/** What each kind needs to do its work later, ids rather than content. */
const OWED_WORK_PAYLOADS = {
  upload_flows: v.strictObject({
    entityId: resourceIdSchema("entity"),
    workspaceId: resourceIdSchema("workspace"),
    fileName: v.string(),
  }),
  version_diff: v.strictObject({
    entityId: resourceIdSchema("entity"),
    versionId: resourceIdSchema("entityVersion"),
    workspaceId: resourceIdSchema("workspace"),
    userId: v.nullable(resourceIdSchema("user")),
  }),
  list_comment_mention: v.strictObject({
    commentId: resourceIdSchema("legalListItemComment"),
    workspaceId: resourceIdSchema("workspace"),
  }),
  /** Still encrypted, as the removed connection stored them. */
  mcp_token_revocation: v.strictObject({
    userId: resourceIdSchema("user"),
    connectionId: resourceIdSchema("mcpUserConnection"),
    connectorId: resourceIdSchema("mcpConnector"),
    accessTokenEncrypted: encryptedSchema,
    accessTokenIv: encryptedSchema,
    refreshTokenEncrypted: encryptedSchema,
    refreshTokenIv: encryptedSchema,
    resourceUrl: v.nullable(v.string()),
    authorizationServerUrl: v.nullable(v.string()),
  }),
} satisfies Record<OwedWorkKind, v.GenericSchema>;

type Payloads = typeof OWED_WORK_PAYLOADS;
export type OwedWorkPayload<K extends OwedWorkKind> = v.InferOutput<
  Payloads[K]
>;

type OwedWorkInput = {
  [K in OwedWorkKind]: {
    kind: K;
    /** The row the work follows; a kind owes one piece of work per source. */
    sourceId: string;
    organizationId: SafeId<"organization">;
    payload: OwedWorkPayload<K>;
  };
}[OwedWorkKind];

/** Records the work in the transaction that causes it. */
export const oweWork = async (
  tx: Pick<Transaction, "insert">,
  { kind, sourceId, organizationId, payload }: OwedWorkInput,
): Promise<void> => {
  // audit: skip - internal coordination; the write that owes the work is audited.
  await tx.insert(owedWork).values({
    kind,
    sourceId,
    organizationId,
    payload,
    runAt: sql`now() + make_interval(mins => ${CLAIM_MINUTES}::int)`,
  });
};

type OwedWorkRow = typeof owedWork.$inferSelect;

class OwedWorkUnreadableError extends TaggedError("OwedWorkUnreadableError")<{
  message: string;
}> {}

/** One kind's work, reading its own payload from the row. */
export type OwedWork = {
  kind: OwedWorkKind;
  attempt: (
    row: OwedWorkRow,
    db: SchedulerDb,
  ) => Promise<Result<void, unknown>>;
};

export const defineOwedWork = <const K extends OwedWorkKind>(
  kind: K,
  work: (
    owed: {
      organizationId: SafeId<"organization">;
      payload: OwedWorkPayload<K>;
    },
    db: SchedulerDb,
  ) => Promise<Result<void, unknown>>,
): OwedWork => ({
  kind,
  attempt: async (row, db) => {
    const payload = v.safeParse(OWED_WORK_PAYLOADS[kind], row.payload);
    if (!payload.success) {
      return Result.err(
        new OwedWorkUnreadableError({
          message: `The recorded ${kind} work does not match its schema`,
        }),
      );
    }
    return Result.flatten(
      await Result.tryPromise(
        async () =>
          await work(
            { organizationId: row.organizationId, payload: payload.output },
            db,
          ),
      ),
    );
  },
});

const ATTEMPT_FAILED = failureSink({
  event: "owed_work.attempt_failed",
  expected: [],
});
const DROPPED = failureSink({ event: "owed_work.dropped", expected: [] });

/** The row as this claim left it: a later claim counts one attempt more. */
const claimed = ({ kind, sourceId, attempts }: OwedWorkRow) =>
  and(
    eq(owedWork.kind, kind),
    eq(owedWork.sourceId, sourceId),
    eq(owedWork.attempts, attempts),
  );

/** Takes the row over from whoever read it last; undefined when another did. */
const claim = async (
  db: Pick<SchedulerDb, "update">,
  row: OwedWorkRow,
): Promise<OwedWorkRow | undefined> => {
  // audit: skip - a claim is internal coordination.
  const rows = await db
    .update(owedWork)
    .set({
      attempts: row.attempts + 1,
      runAt: sql`now() + make_interval(mins => ${CLAIM_MINUTES}::int)`,
    })
    .where(claimed(row))
    .returning();
  return rows.at(0);
};

const remove = async (
  db: Pick<SchedulerDb, "delete">,
  row: OwedWorkRow,
): Promise<void> => {
  // audit: skip - the work audits what it changes.
  await db.delete(owedWork).where(claimed(row));
};

class OwedWorkAbandonedError extends TaggedError("OwedWorkAbandonedError")<{
  message: string;
}> {}

type OwedWorkOutcome = "done" | "retried" | "dropped" | "taken";

const run = async (
  db: SchedulerDb,
  read: OwedWorkRow,
  work: OwedWork,
): Promise<OwedWorkOutcome> => {
  const ctx = { source: "owed-work", phase: read.kind };
  if (read.attempts >= OWED_WORK_MAX_ATTEMPTS) {
    // The process ended in each claim before this one.
    observeFailure(
      new OwedWorkAbandonedError({ message: "Every attempt ended unfinished" }),
      { sink: DROPPED, ctx },
    );
    await remove(db, read);
    return "dropped";
  }
  const row = await claim(db, read);
  if (row === undefined) {
    return "taken";
  }
  const outcome = await work.attempt(row, db);
  if (Result.isError(outcome) && row.attempts < OWED_WORK_MAX_ATTEMPTS) {
    observeFailure(outcome.error, { sink: ATTEMPT_FAILED, ctx });
    const minutes = Math.min(
      RETRY_BASE_MINUTES * 2 ** row.attempts,
      RETRY_MAX_MINUTES,
    );
    // audit: skip - a retry time is internal coordination.
    await db
      .update(owedWork)
      .set({ runAt: sql`now() + make_interval(mins => ${minutes}::int)` })
      .where(claimed(row));
    return "retried";
  }
  if (Result.isError(outcome)) {
    observeFailure(outcome.error, { sink: DROPPED, ctx });
  }
  await remove(db, row);
  return Result.isError(outcome) ? "dropped" : "done";
};

type OwedWorkKey = Pick<OwedWorkRow, "sourceId">;

/** The first attempt at one row; does nothing once any other was made. */
export const runOwedWork = async (
  db: SchedulerDb,
  work: OwedWork,
  { sourceId }: OwedWorkKey,
): Promise<OwedWorkOutcome> => {
  const [row] = await db
    .select()
    .from(owedWork)
    .where(
      and(
        eq(owedWork.kind, work.kind),
        eq(owedWork.sourceId, sourceId),
        eq(owedWork.attempts, 0),
      ),
    )
    .limit(1);
  return row === undefined ? "taken" : await run(db, row, work);
};

/** Starts the work the caller recorded, once that record has committed. */
export const startOwedWork = (work: OwedWork, key: OwedWorkKey): void => {
  afterCommit(() => {
    // recovered-by: owedWork.run
    detached(
      async () => await runOwedWork(rootDb, work, key),
      "owed-work.start",
    );
  });
};

type DrainOwedWorkOptions = {
  db: SchedulerDb;
  works: Readonly<Record<OwedWorkKind, OwedWork>>;
  limit: number;
  signal: AbortSignal;
};

/** Does the work that is due, the longest waiting first. */
export const drainOwedWork = async ({
  db,
  works,
  limit,
  signal,
}: DrainOwedWorkOptions): Promise<Record<OwedWorkOutcome, number>> => {
  const outcomes: OwedWorkOutcome[] = [];
  const due = await db
    .select()
    .from(owedWork)
    .where(lte(owedWork.runAt, sql`now()`))
    .orderBy(asc(owedWork.runAt), asc(owedWork.kind), asc(owedWork.sourceId))
    .limit(limit);
  for (const row of due) {
    if (signal.aborted) {
      break;
    }
    // db-await-in-loop: each row is claimed and settled on its own, one at a time
    outcomes.push(await run(db, row, works[row.kind]));
  }
  const count = (outcome: OwedWorkOutcome) =>
    outcomes.filter((other) => other === outcome).length;
  return {
    done: count("done"),
    retried: count("retried"),
    dropped: count("dropped"),
    taken: count("taken"),
  };
};
