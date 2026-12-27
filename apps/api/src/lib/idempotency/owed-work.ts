import { panic, Result, TaggedError } from "better-result";
import { and, eq, getColumns, isNull, lte, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import * as v from "valibot";

import { workspaceAcceptsWrites } from "@stll/api-contract/workspace-status";

import { runOwnerOwedWork } from "@/api/db/root";
import type { Transaction } from "@/api/db/root";
import { owedWork, type OwedWorkKind, workspaces } from "@/api/db/schema";
import { detached } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { errorTag } from "@/api/lib/errors/utils";
import { afterCommit } from "@/api/lib/idempotency/commit-effects";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import { typedPgArray } from "@/api/lib/search/sql";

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
/** The longest wait of work that is tried until its row's last moment. */
const RETRY_UNTIL_EXPIRY_MAX_MINUTES = 60;
/** Claims of one row before it is dropped, claims whose process ended included. */
export const OWED_WORK_MAX_ATTEMPTS = 8;

const encryptedSchema = v.pipe(v.string(), v.base64());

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
  /**
   * The tokens still encrypted, as the removed connection stored them, with
   * the authorization as it stood then: the connector may be gone since.
   */
  mcp_token_revocation: v.strictObject({
    userId: resourceIdSchema("user"),
    connectionId: resourceIdSchema("mcpUserConnection"),
    connectorId: resourceIdSchema("mcpConnector"),
    accessTokenEncrypted: encryptedSchema,
    accessTokenIv: encryptedSchema,
    refreshTokenEncrypted: v.nullable(encryptedSchema),
    refreshTokenIv: v.nullable(encryptedSchema),
    authorization: v.strictObject({
      connectorUrl: v.string(),
      authorizationServerUrl: v.string(),
      connectorIssuer: v.nullable(v.string()),
      connectorConfirmedEndpointOrigins: v.nullable(v.array(v.string())),
      reviewApprovedIssuer: v.nullable(v.string()),
      reviewApprovedEndpointOrigins: v.nullable(v.array(v.string())),
      clientId: v.string(),
      clientSecretEncrypted: v.nullable(encryptedSchema),
      clientSecretIv: v.nullable(encryptedSchema),
    }),
  }),
  task_assigned: v.strictObject({
    /** Tells one write's news from the next one about the same assignment. */
    writeId: v.pipe(v.string(), v.uuid()),
    actorUserId: resourceIdSchema("user"),
    workspaceId: resourceIdSchema("workspace"),
    assignmentIds: v.array(resourceIdSchema("taskAssignee")),
  }),
  task_comment_mention: v.strictObject({
    /** One write of the comment: an edit that names more people owes its own. */
    writeId: v.pipe(v.string(), v.uuid()),
    commentId: resourceIdSchema("comment"),
    workspaceId: resourceIdSchema("workspace"),
    userIds: v.array(resourceIdSchema("user")),
  }),
  task_comment: v.strictObject({
    commentId: resourceIdSchema("comment"),
    workspaceId: resourceIdSchema("workspace"),
  }),
  // The three below name no matter: a chat may have none, and who may still
  // read the chat is asked when the work runs.
  chat_comment_mention: v.strictObject({
    /** One write of the comment: an edit that names more people owes its own. */
    writeId: v.pipe(v.string(), v.uuid()),
    commentId: resourceIdSchema("comment"),
    userIds: v.array(resourceIdSchema("user")),
  }),
  chat_comment: v.strictObject({ commentId: resourceIdSchema("comment") }),
  chat_shared: v.strictObject({ shareId: resourceIdSchema("chatThreadShare") }),
  signal_event: v.strictObject({
    signalEventId: resourceIdSchema("signalEvent"),
    /** Null for an item outside any matter. */
    workspaceId: v.nullable(resourceIdSchema("workspace")),
  }),
  document_comment_mention: v.strictObject({
    entityId: resourceIdSchema("entity"),
    propertyId: resourceIdSchema("property"),
    versionId: resourceIdSchema("entityVersion"),
    /** The version the edit started from: its comments were there before. */
    startedFromVersionId: resourceIdSchema("entityVersion"),
    workspaceId: resourceIdSchema("workspace"),
    roomId: v.nullable(resourceIdSchema("folioCollabRoom")),
    mentions: v.array(
      v.strictObject({
        authorId: resourceIdSchema("user"),
        commentId: v.number(),
        id: resourceIdSchema("documentCommentMention"),
        /** The written `@Name`, to find in the stored comment. */
        label: v.string(),
        userId: resourceIdSchema("user"),
        writtenAs: v.nullable(v.string()),
      }),
    ),
  }),
  // Names no matter: a hold keeps the uploads of an archived one too.
  held_upload: v.strictObject({
    uploadId: resourceIdSchema("pendingUpload"),
    /** The deletion it owes, one however often the work is repeated. */
    cleanupId: resourceIdSchema("pendingUpload"),
  }),
} satisfies Record<OwedWorkKind, v.GenericSchema>;

type Payloads = typeof OWED_WORK_PAYLOADS;
export type OwedWorkPayload<K extends OwedWorkKind> = v.InferOutput<
  Payloads[K]
>;

export type OwedWorkInput = {
  [K in OwedWorkKind]: {
    kind: K;
    /** The row the work follows; a kind owes one piece of work per source. */
    sourceId: string;
    organizationId: SafeId<"organization">;
    payload: OwedWorkPayload<K>;
  };
}[OwedWorkKind];

/** Who makes the first attempt: the caller after its commit, or the next run. */
export const OWED_WORK_FIRST_TRY = { caller: "caller", task: "task" } as const;
type OwedWorkFirstTry =
  (typeof OWED_WORK_FIRST_TRY)[keyof typeof OWED_WORK_FIRST_TRY];

/** Rows per insert, far below the parameters one statement may carry. */
const OWED_WORK_INSERT_BATCH = 500;

type OwedRows =
  | { type: "values"; rows: (OwedWorkInput & { runAt: SQL })[] }
  | { type: "query"; kind: OwedWorkKind; rows: SQL };

const recordRows = async (
  tx: Pick<Transaction, "insert">,
  owed: OwedRows,
): Promise<void> => {
  // audit: skip - internal coordination; the write that owes the work is audited.
  const insert = tx.insert(owedWork);
  await (owed.type === "values"
    ? insert.values(owed.rows)
    : insert
        .select(
          sql`SELECT ${owed.kind}, owed.source_id, owed.organization_id, owed.payload, 0, owed.run_at, owed.keep_until FROM (${owed.rows}) owed`,
        )
        .onConflictDoNothing());
};

/**
 * Records one kind's work for every row a query answers, as `source_id`,
 * `organization_id`, `payload`, `run_at` and `keep_until`. Work a source owes
 * already stands as it is.
 */
export const oweWorkOfRows = async (
  tx: Pick<Transaction, "insert">,
  { kind, rows }: { kind: OwedWorkKind; rows: SQL },
): Promise<void> => {
  await recordRows(tx, { type: "query", kind, rows });
};

/** Records many pieces of work in the transaction that causes them. */
export const oweWorkRows = async (
  tx: Pick<Transaction, "insert">,
  rows: readonly OwedWorkInput[],
  firstTry: OwedWorkFirstTry,
): Promise<void> => {
  const runAt =
    firstTry === OWED_WORK_FIRST_TRY.task
      ? sql`now()`
      : sql`now() + make_interval(mins => ${CLAIM_MINUTES}::int)`;
  for (let at = 0; at < rows.length; at += OWED_WORK_INSERT_BATCH) {
    // db-await-in-loop: one insert per batch, below what one statement may carry
    await recordRows(tx, {
      type: "values",
      rows: rows
        .slice(at, at + OWED_WORK_INSERT_BATCH)
        .map((row) => ({ ...row, runAt })),
    });
  }
};

/** Records the work in the transaction that causes it. */
export const oweWork = async (
  tx: Pick<Transaction, "insert">,
  work: OwedWorkInput,
): Promise<void> => {
  await oweWorkRows(tx, [work], OWED_WORK_FIRST_TRY.caller);
};

type OwedWorkRow = typeof owedWork.$inferSelect;

class OwedWorkUnreadableError extends TaggedError("OwedWorkUnreadableError")<{
  message: string;
}> {}

/**
 * How long failing work is tried. `attempts`: `OWED_WORK_MAX_ATTEMPTS` times,
 * each failure reported. `until-expiry`: to the row's `keep_until`, which the
 * kind sets on every row; a failure on the way is logged, and the end is
 * reported once.
 */
type OwedWorkRetry = "attempts" | "until-expiry";

/** One kind's work, reading its own payload from the row. */
export type OwedWork = {
  kind: OwedWorkKind;
  retry: OwedWorkRetry;
  attempt: (
    row: OwedWorkRow,
    db: SchedulerDb,
  ) => Promise<Result<void, unknown>>;
};

const matterPayloadSchema = v.looseObject({
  workspaceId: resourceIdSchema("workspace"),
});

/**
 * Whether the matter a payload names, if it names one, still belongs to the
 * row's organization and takes new writes.
 */
const matterStillOpen = async (
  db: Pick<SchedulerDb, "select">,
  { organizationId, payload }: OwedWorkRow,
): Promise<boolean> => {
  const named = v.safeParse(matterPayloadSchema, payload);
  if (!named.success) {
    return true;
  }
  const [matter] = await db
    .select({ status: workspaces.status })
    .from(workspaces)
    .where(
      and(
        eq(workspaces.id, named.output.workspaceId),
        eq(workspaces.organizationId, organizationId),
      ),
    )
    .limit(1);
  return workspaceAcceptsWrites(matter?.status);
};

/**
 * One kind's work. Work of a matter that was archived or removed since is no
 * longer owed: it ends without running.
 */
export const defineOwedWork = <const K extends OwedWorkKind>(
  kind: K,
  work: (
    owed: {
      organizationId: SafeId<"organization">;
      payload: OwedWorkPayload<K>;
    },
    db: SchedulerDb,
  ) => Promise<Result<void, unknown>>,
  { retry = "attempts" }: { retry?: OwedWorkRetry } = {},
): OwedWork => ({
  kind,
  retry,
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
      await Result.tryPromise(async () =>
        (await matterStillOpen(db, row))
          ? await work(
              { organizationId: row.organizationId, payload: payload.output },
              db,
            )
          : Result.ok(),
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

type OwedRowsChange =
  | { type: "remove" }
  | { type: "set"; values: PgUpdateSetSource<typeof owedWork> };

/** The one writer of recorded rows after their insert; answers those it met. */
const settleRows = async (
  db: Pick<Transaction, "delete" | "update">,
  where: SQL | undefined,
  change: OwedRowsChange,
): Promise<OwedWorkRow[]> => {
  // Without a condition the write would reach every row.
  const rows = where ?? panic("A settlement names its rows");
  // audit: skip - claims, retry times and ends are internal; the work and what owed it are audited.
  return change.type === "remove"
    ? await db.delete(owedWork).where(rows).returning()
    : await db.update(owedWork).set(change.values).where(rows).returning();
};

/** Takes the row over from whoever read it last; undefined when another did. */
const claim = async (
  db: Pick<SchedulerDb, "delete" | "update">,
  row: OwedWorkRow,
): Promise<OwedWorkRow | undefined> => {
  const rows = await settleRows(db, claimed(row), {
    type: "set",
    values: {
      attempts: row.attempts + 1,
      runAt: sql`now() + make_interval(mins => ${CLAIM_MINUTES}::int)`,
    },
  });
  return rows.at(0);
};

class OwedWorkAbandonedError extends TaggedError("OwedWorkAbandonedError")<{
  message: string;
}> {}

export type OwedWorkOutcome = "done" | "retried" | "dropped" | "taken";

const run = async (
  db: SchedulerDb,
  read: OwedWorkRow,
  work: OwedWork,
): Promise<OwedWorkOutcome> => {
  const ctx = { source: "owed-work", phase: read.kind };
  const untilExpiry = work.retry === "until-expiry" && read.keepUntil !== null;
  if (!untilExpiry && read.attempts >= OWED_WORK_MAX_ATTEMPTS) {
    const removed = await settleRows(db, claimed(read), { type: "remove" });
    if (removed.length === 0) {
      return "taken";
    }
    // The process ended in each claim before this one.
    observeFailure(
      new OwedWorkAbandonedError({ message: "Every attempt ended unfinished" }),
      {
        sink: DROPPED,
        ctx,
      },
    );
    return "dropped";
  }
  const row = await claim(db, read);
  if (row === undefined) {
    return "taken";
  }
  const outcome = await work.attempt(row, db);
  if (
    Result.isError(outcome) &&
    (untilExpiry || row.attempts < OWED_WORK_MAX_ATTEMPTS)
  ) {
    if (untilExpiry) {
      logger.warn("owed_work.attempt_deferred", {
        "error.type": errorTag(outcome.error),
        "owed_work.kind": row.kind,
        "owed_work.attempts": row.attempts,
      });
    } else {
      observeFailure(outcome.error, { sink: ATTEMPT_FAILED, ctx });
    }
    const minutes = Math.min(
      RETRY_BASE_MINUTES * 2 ** row.attempts,
      untilExpiry ? RETRY_UNTIL_EXPIRY_MAX_MINUTES : RETRY_MAX_MINUTES,
    );
    await settleRows(db, claimed(row), {
      type: "set",
      values: { runAt: sql`now() + make_interval(mins => ${minutes}::int)` },
    });
    return "retried";
  }
  if (Result.isError(outcome)) {
    observeFailure(outcome.error, { sink: DROPPED, ctx });
  }
  await settleRows(db, claimed(row), { type: "remove" });
  return Result.isError(outcome) ? "dropped" : "done";
};

export type OwedWorkKey = Pick<OwedWorkRow, "sourceId">;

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
      async () => await runOwnerOwedWork({ work, key, runOwedWork }),
      "owed-work.start",
    );
  });
};

/** How long a row keeps the tokens a person or a connector left, at most. */
const LEFT_TOKENS_HOURS = 24;

type TokenRevocationsLeft =
  | { by: "account"; userId: SafeId<"user"> }
  | {
      by: "member";
      userId: SafeId<"user">;
      organizationId: SafeId<"organization">;
    }
  | {
      by: "connector";
      connectorId: SafeId<"mcpConnector">;
      organizationId: SafeId<"organization">;
    };

const revocationsLeft = (left: TokenRevocationsLeft) => {
  switch (left.by) {
    case "account":
      return sql`${owedWork.payload} ->> 'userId' = ${left.userId}`;
    case "member":
      return and(
        eq(owedWork.organizationId, left.organizationId),
        sql`${owedWork.payload} ->> 'userId' = ${left.userId}`,
      );
    case "connector":
      return and(
        eq(owedWork.organizationId, left.organizationId),
        sql`${owedWork.payload} ->> 'connectorId' = ${left.connectorId}`,
      );
    default:
      left satisfies never;
      return panic("Unhandled source of token revocations");
  }
};

/** Gives the token revocations left behind a last moment. */
export const limitTokenRevocations = async (
  tx: Pick<Transaction, "delete" | "update">,
  left: TokenRevocationsLeft,
): Promise<void> => {
  await settleRows(
    tx,
    and(
      eq(owedWork.kind, "mcp_token_revocation"),
      revocationsLeft(left),
      // The first limit stands when more is removed later.
      isNull(owedWork.keepUntil),
    ),
    {
      type: "set",
      values: {
        keepUntil: sql`now() + make_interval(hours => ${LEFT_TOKENS_HOURS}::int)`,
      },
    },
  );
};

/** Takes the token revocations a deleted organization still owes out of the table. */
export const takeTokenRevocations = async (
  tx: Pick<Transaction, "delete" | "update">,
  organizationId: SafeId<"organization">,
): Promise<OwedWorkPayload<"mcp_token_revocation">[]> => {
  const waiting = await settleRows(
    tx,
    and(
      eq(owedWork.kind, "mcp_token_revocation"),
      eq(owedWork.organizationId, organizationId),
    ),
    { type: "remove" },
  );
  return waiting.flatMap(({ payload }) => {
    const read = v.safeParse(OWED_WORK_PAYLOADS.mcp_token_revocation, payload);
    if (read.success) {
      return [read.output];
    }
    observeFailure(
      new OwedWorkAbandonedError({ message: "The row could not be read" }),
      {
        sink: DROPPED,
        ctx: { source: "owed-work", phase: "mcp_token_revocation" },
      },
    );
    return [];
  });
};

/** Removes the rows kept to their last moment, whatever was left to try. */
const removeExpired = async (
  db: Pick<SchedulerDb, "delete" | "update">,
): Promise<number> => {
  const expired = await settleRows(db, lte(owedWork.keepUntil, sql`now()`), {
    type: "remove",
  });
  for (const { kind } of expired) {
    observeFailure(
      new OwedWorkAbandonedError({ message: "The row's time was up" }),
      {
        sink: DROPPED,
        ctx: { source: "owed-work", phase: kind },
      },
    );
  }
  return expired.length;
};

/**
 * The due rows one run takes, in turns: every organization's longest waiting
 * row before any organization's second. Nothing due ends it at the earliest
 * row. Otherwise the walk visits each organization that owes work, one index
 * probe each for its earliest row, and reads at most `limit` rows of those with
 * something due. Due rows alone, in time order, would not do: finding the other
 * organizations would mean reading through one organization's whole backlog.
 * Kinds this release has no work for are left alone: a newer release beside
 * it wrote them, and does them.
 */
const dueInTurns = (limit: number, works: DrainOwedWorkOptions["works"]) => {
  const isKnown = (kind: SQL) =>
    sql`${kind} = ANY(${typedPgArray(Object.keys(works), "text")})`;
  return sql`(
  WITH RECURSIVE owing (organization_id, earliest) AS (
    (
      SELECT o.organization_id, o.run_at
      FROM ${owedWork} o
      WHERE (
        SELECT first.run_at FROM ${owedWork} first WHERE ${isKnown(sql`first.kind`)} ORDER BY first.run_at LIMIT 1
      ) <= now()
        AND ${isKnown(sql`o.kind`)}
      ORDER BY o.organization_id, o.run_at
      LIMIT 1
    )
    UNION ALL
    SELECT following.organization_id, following.run_at
    FROM owing
    CROSS JOIN LATERAL (
      SELECT o.organization_id, o.run_at
      FROM ${owedWork} o
      WHERE o.organization_id > owing.organization_id
        AND ${isKnown(sql`o.kind`)}
      ORDER BY o.organization_id, o.run_at
      LIMIT 1
    ) following
  )
  SELECT ranked.kind, ranked.source_id, ranked.run_at, ranked.place
  FROM owing
  CROSS JOIN LATERAL (
    SELECT oldest.*, row_number() OVER (
      ORDER BY oldest.run_at, oldest.kind, oldest.source_id
    ) AS place
    FROM (
      SELECT o.kind, o.source_id, o.run_at
      FROM ${owedWork} o
      WHERE o.organization_id = owing.organization_id
        AND o.run_at <= now()
        AND ${isKnown(sql`o.kind`)}
      ORDER BY o.run_at, o.kind, o.source_id
      LIMIT ${limit}
    ) oldest
  ) ranked
  WHERE owing.earliest <= now()
  ORDER BY ranked.place, ranked.run_at, ranked.kind, ranked.source_id
  LIMIT ${limit}
) turn`;
};

type DrainOwedWorkOptions = {
  db: SchedulerDb;
  works: Readonly<Record<OwedWorkKind, OwedWork>>;
  limit: number;
  signal: AbortSignal;
};

/** Does the work that is due, the organizations taking turns. */
export const drainOwedWork = async ({
  db,
  works,
  limit,
  signal,
}: DrainOwedWorkOptions): Promise<Record<OwedWorkOutcome, number>> => {
  const outcomes: OwedWorkOutcome[] = [];
  const expired = await removeExpired(db);
  const due = await db
    .select(getColumns(owedWork))
    .from(owedWork)
    .innerJoin(
      dueInTurns(limit, works),
      and(
        eq(owedWork.kind, sql`turn.kind`),
        eq(owedWork.sourceId, sql`turn.source_id`),
      ),
    )
    .orderBy(
      sql`turn.place`,
      sql`turn.run_at`,
      sql`turn.kind`,
      sql`turn.source_id`,
    )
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
    dropped: count("dropped") + expired,
    taken: count("taken"),
  };
};
