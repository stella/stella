import { panic, Result } from "better-result";
import {
  and,
  asc,
  eq,
  inArray,
  lt,
  or,
  sql,
  TransactionRollbackError,
} from "drizzle-orm";

import {
  IDEMPOTENCY_IN_PROGRESS_CODE,
  IDEMPOTENCY_KEY_REUSED_CODE,
} from "@stll/api-contract";
import { createSha256, sha256Hex } from "@stll/sha256/bun";
import { stableStringify } from "@stll/stable-stringify";
import { DAY_IN_MS } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { requestIdempotencyReceipts as receipts } from "@/api/db/schema";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import {
  setSharedLockTimeout,
  setSharedStatementTimeout,
} from "@/api/db/shared-pool-timeouts";
import type { Transaction } from "@/api/db/types";
import { isHttpStatusResponse } from "@/api/http/status";
import { detached } from "@/api/lib/analytics/capture";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import {
  withAggregateLock,
  withAggregateSavepoint,
  withSkipLockedBatch,
} from "@/api/lib/db/aggregate-lock";
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import { transitionScopedCount } from "@/api/lib/db/transitions";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { withDeferredCommitEffects } from "@/api/lib/idempotency/commit-effects";
import { REQUEST_IDEMPOTENCY_RECEIPT_TRANSITIONS } from "@/api/lib/idempotency/request-receipt-transition-spec";
import { toJsonValue } from "@/api/lib/json-value";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import type { SchedulerDb } from "@/api/lib/scheduler/types";

type FingerprintRequestOptions = {
  method: string;
  route: string;
  body: unknown;
  params: unknown;
  query: unknown;
};

// Canonicalize only after JSON serialization: dates and omitted undefined fields
// must have the same representation as the body that crossed the HTTP boundary.
export const fingerprintRequest = (
  input: FingerprintRequestOptions,
): string => {
  const encoded = JSON.stringify(input);
  const jsonInput: unknown = JSON.parse(encoded);
  return sha256Hex(stableStringify(toJsonValue(jsonInput)));
};

const normalizeHttpFingerprintValue = async (
  value: unknown,
): Promise<unknown> => {
  if (value instanceof Blob) {
    const hash = createSha256();
    for await (const chunk of value.stream()) {
      hash.update(chunk);
    }
    return {
      type: value instanceof File ? "file" : "blob",
      name: value instanceof File ? value.name : null,
      contentType: value.type,
      size: value.size,
      sha256: hash.digest("hex"),
    };
  }
  if (value instanceof Date || value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return await Promise.all(value.map(normalizeHttpFingerprintValue));
  }
  return Object.fromEntries(
    await Promise.all(
      Object.entries(value).map(
        async ([key, entry]) =>
          [key, await normalizeHttpFingerprintValue(entry)] as const,
      ),
    ),
  );
};

/** Multipart file identity includes bytes; JSON requests retain the same fingerprint. */
export const fingerprintHttpRequest = async (
  input: FingerprintRequestOptions,
): Promise<string> => {
  const [body, params, query] = await Promise.all([
    normalizeHttpFingerprintValue(input.body),
    normalizeHttpFingerprintValue(input.params),
    normalizeHttpFingerprintValue(input.query),
  ]);
  return fingerprintRequest({
    method: input.method,
    route: input.route,
    body,
    params,
    query,
  });
};

type ClaimRequestReceiptOptions = {
  scopedDb: ScopedDb;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  key: string;
  route: string;
  fingerprint: string;
  now?: Date;
};

export type RequestReceiptClaim =
  | { type: "claimed"; id: SafeId<"requestIdempotencyReceipt"> }
  | { type: "replay"; status: number; body: unknown }
  | { type: "in_progress" }
  | { type: "key_reused" }
  | { type: "invalid_key" };

export const claimRequestReceipt = async ({
  scopedDb,
  organizationId,
  userId,
  key,
  route,
  fingerprint,
  now = new Date(),
}: ClaimRequestReceiptOptions): Promise<RequestReceiptClaim> => {
  if (key.length === 0 || key.length > 128) {
    return { type: "invalid_key" };
  }
  return await scopedDb(async (tx) => {
    const match = and(
      eq(receipts.organizationId, organizationId),
      eq(receipts.userId, userId),
      eq(receipts.idempotencyKey, key),
    );
    const visible = (await tx.select().from(receipts).where(match).limit(1)).at(
      0,
    );
    if (!visible) {
      const id = createSafeId<"requestIdempotencyReceipt">();
      // audit: skip - Request coordination; the create handler audits its resource mutation.
      const inserted = await tx
        .insert(receipts)
        .values({
          id,
          organizationId,
          userId,
          idempotencyKey: key,
          route,
          requestFingerprint: fingerprint,
          state: "pending",
          claimedAt: now,
        })
        .onConflictDoNothing({
          target: [
            receipts.organizationId,
            receipts.userId,
            receipts.idempotencyKey,
          ],
        })
        .returning({ id: receipts.id });
      if (inserted.length > 0) {
        return { type: "claimed", id };
      }
    }
    // Never run without observing ownership, even if the conflicting row
    // disappears between insertion and readback.
    const existing =
      visible ?? (await tx.select().from(receipts).where(match).limit(1)).at(0);
    if (!existing) {
      return { type: "in_progress" };
    }
    if (existing.requestFingerprint !== fingerprint) {
      return { type: "key_reused" };
    }
    if (existing.state === "completed") {
      if (existing.responseCode === null) {
        panic("Completed receipt has no response status");
      }
      return {
        type: "replay",
        status: existing.responseCode,
        body: existing.responseBody,
      };
    }
    // An active owner holds this row until its resource and response commit
    // together. Only retention may remove an abandoned, unlocked pending row.
    return { type: "in_progress" };
  });
};

type ReceiptIdentity = {
  scopedDb: ScopedDb;
  id: SafeId<"requestIdempotencyReceipt">;
};

type CompleteRequestReceiptOptions = ReceiptIdentity & {
  status: number;
  body: unknown;
};

const completePendingReceipt = async (
  tx: Transaction,
  { id, status, body }: Omit<CompleteRequestReceiptOptions, "scopedDb">,
) =>
  await transitionScopedCount({
    tx,
    spec: REQUEST_IDEMPOTENCY_RECEIPT_TRANSITIONS,
    where: eq(receipts.id, id),
    options: {
      from: ["pending"],
      to: "completed",
      set: {
        responseCode: status,
        responseBody: body,
        completedAt: new Date(),
      },
    },
    // audit: skip - Completion caches an already audited create response for replay.
    recordTransitionAuditEvent: () => undefined,
  });

export const completeRequestReceipt = async ({
  scopedDb,
  id,
  status,
  body,
}: CompleteRequestReceiptOptions): Promise<void> => {
  await scopedDb(async (tx) => {
    const completed = await completePendingReceipt(tx, { id, status, body });
    if (completed !== 1) {
      panic("Receipt completion must update its owned pending row");
    }
  });
};

/**
 * The receipt of a handler that commits its own work, for work too long for
 * one transaction (copying a matter's files). The handler completes it as the
 * last statement of the transaction that writes its result.
 */
export type HandlerRequestReceipt = {
  /** An error means another request owns the key now: the write must not commit. */
  complete: (
    tx: Transaction,
    body: unknown,
  ) => Promise<Result<void, HandlerError>>;
  /** The answer goes out and its key is free again: nothing was stored. */
  skip: () => void;
};

type CompleteHandlerReceiptOptions = {
  requestReceipt: HandlerRequestReceipt | undefined;
  body: unknown;
};

/** Completes the receipt of a keyed request; one without a key has none. */
export const completeHandlerReceipt = async (
  tx: Transaction,
  { requestReceipt, body }: CompleteHandlerReceiptOptions,
): Promise<Result<void, HandlerError>> =>
  requestReceipt === undefined
    ? Result.ok(undefined)
    : await requestReceipt.complete(tx, body);

/** For a success that stored nothing: a repeat runs again. */
export const skipHandlerReceipt = (
  requestReceipt: HandlerRequestReceipt | undefined,
): void => requestReceipt?.skip();

/** Well inside the two minutes after which an unlocked claim counts as abandoned. */
const CLAIM_RENEWAL_MS = 30 * 1000;

const receiptInProgress = () =>
  new HandlerError({
    status: 409,
    code: IDEMPOTENCY_IN_PROGRESS_CODE,
    message: "This request is still in progress.",
  });

/** Keep a pending claim young, or give its key back. A finished one stays. */
const changePendingClaim = async (
  { scopedDb, id }: ReceiptIdentity,
  change: "renew" | "release",
) => {
  await scopedDb(async (tx) => {
    // audit: skip - A claim is request coordination; the handler audits its own write.
    const pending = and(eq(receipts.id, id), eq(receipts.state, "pending"));
    if (change === "release") {
      await tx.delete(receipts).where(pending);
      return;
    }
    const write = replayWrite(receipts, { claimedAt: new Date() });
    await tx
      .update(receipts)
      .set(write.set)
      .where(and(pending, write.setWhere));
  });
};

/** The body and the status a handler's result is answered with. */
const answerOf = (result: unknown, routeStatus: number) => {
  let body = result;
  let status = routeStatus;
  while (isHttpStatusResponse(body)) {
    status = body.code;
    body = body.response;
  }
  return { body, status };
};

type HandlerCommittedOptions<T> = ReceiptIdentity & {
  claimRenewalMs: number;
  run: (scopedDb: ScopedDb, receipt: HandlerRequestReceipt) => Promise<T>;
  responseStatus: () => number;
};

type HandlerCommittedOutcome<T> = {
  result: T;
  body: unknown;
  outcome: "refused" | "stored" | "skipped";
};

const runHandlerCommitted = async <T>({
  scopedDb,
  id,
  claimRenewalMs,
  run,
  responseStatus,
}: HandlerCommittedOptions<T>): Promise<HandlerCommittedOutcome<T>> => {
  // The claim holds no row lock while the handler works, so its age is what
  // keeps retention from taking it for abandoned.
  const renewal = setInterval(() => {
    detached(
      async () => await changePendingClaim({ scopedDb, id }, "renew"),
      "request-receipts.renew-claim",
    );
  }, claimRenewalMs);
  const claim: { state: "open" | "completed" | "skipped" } = { state: "open" };
  let storedStatus: number | undefined;
  /**
   * A receipt is completed or skipped, never both: a skip after a completion
   * would report a stored write as none. The same outcome may come again,
   * since a retried transaction completes its receipt once more.
   */
  const assertNotSettledAs = (other: "completed" | "skipped") => {
    if (claim.state === other) {
      panic(`A request receipt is already ${other}`);
    }
  };
  try {
    const result = await run(scopedDb, {
      complete: async (tx, answered) => {
        assertNotSettledAs("skipped");
        const answer = answerOf(answered, responseStatus());
        const count = await completePendingReceipt(tx, { id, ...answer });
        if (count !== 1) {
          return Result.err(receiptInProgress());
        }
        claim.state = "completed";
        storedStatus = answer.status;
        return Result.ok(undefined);
      },
      skip: () => {
        assertNotSettledAs("completed");
        claim.state = "skipped";
      },
    });
    const { body, status } = answerOf(result, responseStatus());
    if (status < 200 || status >= 300) {
      return { result, body, outcome: "refused" };
    }
    switch (claim.state) {
      case "completed":
        return storedStatus === status
          ? { result, body, outcome: "stored" }
          : panic("A handler must answer with the status of its receipt");
      case "skipped":
        return { result, body, outcome: "skipped" };
      case "open":
        return panic("A handler that commits its own receipt must complete it");
      default:
        claim.state satisfies never;
        return panic("Unhandled receipt claim state");
    }
  } finally {
    clearInterval(renewal);
    // A no-op once the completing transaction has committed.
    await changePendingClaim({ scopedDb, id }, "release");
  }
};

type ReplayRequestOptions<T, E> = ClaimRequestReceiptOptions & {
  /** Who commits: one transaction around the handler, or the handler itself. */
  commit?: "receipt" | "handler";
  claimRenewalMs?: number;
  authorize?: () => Promise<Result<void, E>>;
  /** Checked against the stored body before it is replayed. */
  authorizeReplay?: (body: unknown) => Promise<Result<void, HandlerError>>;
  /** Await idempotent convergence after commit and again on authorized retries. */
  reconcileReceipt?: (body: unknown) => Promise<void>;
  checkResponse?: (body: unknown) => Result<void, HandlerError>;
  run: (scopedDb: ScopedDb, receipt?: HandlerRequestReceipt) => Promise<T>;
  responseStatus: () => number;
};

// A replay writes the serialized transport response of the original T. Keep
// the handler's inferred payload contract; Response is an implementation detail
// of replaying that same JSON through HTTP, not another payload schema.
export function runWithRequestReceipt<T, E = never>(
  options: ReplayRequestOptions<T, E>,
): Promise<Result<T, E | HandlerError>>;
export async function runWithRequestReceipt<T, E>({
  authorize,
  authorizeReplay,
  reconcileReceipt,
  checkResponse,
  run,
  responseStatus,
  commit = "receipt",
  claimRenewalMs = CLAIM_RENEWAL_MS,
  ...options
}: ReplayRequestOptions<T, E>): Promise<Result<unknown, E | HandlerError>> {
  if (authorize !== undefined) {
    const authorization = await authorize();
    if (authorization.isErr()) {
      return authorization;
    }
  }
  const claim = await claimRequestReceipt(options);
  switch (claim.type) {
    case "replay": {
      const checked = checkResponse?.(claim.body);
      if (checked?.isErr()) {
        return checked;
      }
      if (authorizeReplay !== undefined) {
        const replayAuthorization = await authorizeReplay(claim.body);
        if (replayAuthorization.isErr()) {
          return replayAuthorization;
        }
      }
      await reconcileReceipt?.(claim.body);
      return Result.ok(
        new Response(
          claim.status === 204 || claim.status === 205
            ? null
            : JSON.stringify(claim.body),
          {
            status: claim.status,
            headers: {
              "Content-Type": "application/json",
              "Idempotency-Replayed": "true",
            },
          },
        ),
      );
    }
    case "invalid_key":
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Idempotency-Key must contain 1 to 128 characters.",
        }),
      );
    case "in_progress":
      return Result.err(receiptInProgress());
    case "key_reused":
      return Result.err(
        new HandlerError({
          status: 422,
          code: IDEMPOTENCY_KEY_REUSED_CODE,
          message: "This key was already used for a different request.",
        }),
      );
    case "claimed": {
      if (commit === "handler") {
        const { result, body, outcome } = await runHandlerCommitted({
          scopedDb: options.scopedDb,
          id: claim.id,
          claimRenewalMs,
          run,
          responseStatus,
        });
        if (outcome === "refused") {
          return Result.ok(result);
        }
        const checked = checkResponse?.(body);
        if (checked?.isErr()) {
          return checked;
        }
        if (outcome === "stored") {
          await reconcileReceipt?.(body);
        }
        return Result.ok(result);
      }
      let refusal: Result<unknown, HandlerError> | undefined;
      let receiptState: "pending" | "completed" = "pending";
      try {
        // Effects the handler owes after commit wait for the receipt's
        // commit, not the handler savepoint's release.
        const outcome = await Result.tryPromise(
          async () =>
            await withDeferredCommitEffects(
              async () =>
                await options.scopedDb(async (tx) => {
                  const lock = await withAggregateLock({
                    tx,
                    aggregate: "requestReceipt",
                    id: {
                      id: claim.id,
                      organizationId: options.organizationId,
                      userId: options.userId,
                    },
                    mode: "update",
                    wait: "nowait",
                  });
                  switch (lock.status) {
                    case "missing":
                    case "busy":
                      return Result.err(receiptInProgress());
                    case "locked":
                      break;
                    default:
                      lock satisfies never;
                      return panic("Unhandled request receipt lock state");
                  }
                  // Every handler operation is a savepoint of the receipt-owning
                  // transaction. No resource can commit without its replay response.
                  const transactionalDb: ScopedDb = async (fn) =>
                    await withAggregateSavepoint(tx, fn);
                  const result = await run(transactionalDb);
                  const { body, status } = answerOf(result, responseStatus());
                  if (status < 200 || status >= 300) {
                    refusal = Result.ok(result);
                    return tx.rollback();
                  }
                  if (
                    body instanceof Response ||
                    body instanceof ReadableStream ||
                    body instanceof Blob ||
                    body instanceof ArrayBuffer ||
                    ArrayBuffer.isView(body)
                  ) {
                    panic("Idempotency replay requires a JSON handler");
                  }
                  const checked = checkResponse?.(body);
                  if (checked?.isErr()) {
                    refusal = checked;
                    return tx.rollback();
                  }
                  await completeRequestReceipt({
                    scopedDb: transactionalDb,
                    id: claim.id,
                    status,
                    body,
                  });
                  return Result.ok({ result, body });
                }),
              (committed) => committed.isOk(),
            ),
        );
        if (outcome.isErr()) {
          if (
            refusal !== undefined &&
            outcome.error.cause instanceof TransactionRollbackError
          ) {
            return refusal;
          }
          return abortTransaction(outcome.error.cause);
        }
        if (outcome.value.isErr()) {
          return Result.err(outcome.value.error);
        }
        receiptState = "completed";
        await reconcileReceipt?.(outcome.value.value.body);
        return Result.ok(outcome.value.value.result);
      } finally {
        if (receiptState === "pending") {
          await changePendingClaim(
            { scopedDb: options.scopedDb, id: claim.id },
            "release",
          );
        }
      }
    }
    default: {
      claim satisfies never;
      return panic("Unhandled request receipt claim state");
    }
  }
}

const REQUEST_RECEIPT_PENDING_MS = 2 * 60 * 1000;

export const REQUEST_RECEIPT_RETENTION_BATCH_SIZE = 128;
const REQUEST_RECEIPT_RETENTION_MS = DAY_IN_MS;
export const REQUEST_RECEIPT_RETENTION_STATEMENT_BUDGET_MS = 5000;
const RETENTION_LOCK_BUDGET_MS = 1000;
/** Statements in one discovery transaction: the skip-locked read. */
const DISCOVERY_STATEMENTS = 1;
/** Statements in the delete transaction: the locking read and the delete. */
const DELETE_STATEMENTS = 2;
/**
 * The time one whole sweep reserves: both discoveries and the delete, each
 * statement at its full budget. A run shorter than this never deletes.
 */
export const REQUEST_RECEIPT_RETENTION_SWEEP_BUDGET_MS =
  (2 * DISCOVERY_STATEMENTS + DELETE_STATEMENTS) *
  REQUEST_RECEIPT_RETENTION_STATEMENT_BUDGET_MS;

type ReceiptRowLocation = Pick<typeof receipts.$inferSelect, "id"> & {
  tupleId: string;
};

// Physical locations bound heap work; logical IDs also reject a reused tuple
// between global discovery and the scoped locking read.
const receiptRowLocationPredicate = (rows: readonly ReceiptRowLocation[]) =>
  and(
    inArray(
      receipts.id,
      rows.map(({ id }) => id),
    ),
    sql`${receipts}.ctid = ANY(ARRAY[${sql.join(
      rows.map(({ tupleId }) => sql`${tupleId}::tid`),
      sql`, `,
    )}]::tid[])`,
  );

type SweepExpiredRequestReceiptsOptions = {
  db: SchedulerDb;
  now: Date;
  signal: AbortSignal;
  deadline: number;
  elapsedMs?: () => number;
};

export const sweepExpiredRequestReceipts = async ({
  db,
  now,
  signal,
  deadline,
  elapsedMs = () => performance.now(),
}: SweepExpiredRequestReceiptsOptions): Promise<{
  deleted: number;
  hasMore: boolean;
}> => {
  // A transaction starts only when each of its statements can spend its whole
  // budget before the deadline, so reaching the deadline yields `hasMore`
  // instead of a cancelled statement. The deadline never shortens a statement.
  const shouldStop = (statements: number) =>
    signal.aborted ||
    elapsedMs() + statements * REQUEST_RECEIPT_RETENTION_STATEMENT_BUDGET_MS >
      deadline;
  if (shouldStop(DISCOVERY_STATEMENTS)) {
    return { deleted: 0, hasMore: !signal.aborted };
  }
  const completedBefore = new Date(
    now.getTime() - REQUEST_RECEIPT_RETENTION_MS,
  );
  const pendingBefore = new Date(now.getTime() - REQUEST_RECEIPT_PENDING_MS);
  const expired = or(
    and(
      eq(receipts.state, "completed"),
      lt(
        receipts.claimedAt,
        sql`${completedBefore.toISOString()}::timestamptz`,
      ),
    ),
    and(
      eq(receipts.state, "pending"),
      lt(receipts.claimedAt, sql`${pendingBefore.toISOString()}::timestamptz`),
    ),
  );
  // The scheduler reads ownership globally; every delete runs under the row's
  // organization and user policies, even when the supplied connection bypasses RLS.
  // Pending rows become eligible after two minutes; the hourly bounded sweep
  // skips live row locks regardless of age. A process crash releases its lock
  // and rolls back its resource writes before the pending row can be removed.
  // The owner-only lock policy grants UPDATE visibility, not write permission.
  // Discovery also skips live owners, so a full batch of active
  // requests cannot starve abandoned rows behind it. Each sweep handles one
  // principal's bounded set in one scoped delete; the scheduler bounds and
  // continues these rounds. Deletion locks again and rechecks eligibility.
  const prepareRetention = async (tx: Pick<Transaction, "execute">) => {
    await setSharedStatementTimeout(
      tx,
      REQUEST_RECEIPT_RETENTION_STATEMENT_BUDGET_MS,
    );
    await setSharedLockTimeout(tx, RETENTION_LOCK_BUDGET_MS);
  };
  const readCandidates = async (
    state: typeof receipts.$inferSelect.state,
    before: Date,
  ) =>
    await withSkipLockedBatch({
      database: db,
      prepare: prepareRetention,
      limit: REQUEST_RECEIPT_RETENTION_BATCH_SIZE,
      select: (tx) =>
        tx
          .select({
            id: receipts.id,
            tupleId: sql<string>`${receipts}.ctid::text`,
            organizationId: receipts.organizationId,
            userId: receipts.userId,
            claimedAt: receipts.claimedAt,
          })
          .from(receipts)
          .where(
            and(
              eq(receipts.state, state),
              lt(receipts.claimedAt, sql`${before.toISOString()}::timestamptz`),
            ),
          )
          .orderBy(asc(receipts.claimedAt))
          .limit(REQUEST_RECEIPT_RETENTION_BATCH_SIZE)
          .$dynamic(),
      run: (_tx, rows) => rows,
    });
  const completed = await readCandidates("completed", completedBefore);
  if (shouldStop(DISCOVERY_STATEMENTS)) {
    return { deleted: 0, hasMore: true };
  }
  const pending = await readCandidates("pending", pendingBefore);
  const candidates = [...completed, ...pending]
    .toSorted(
      (left, right) => left.claimedAt.getTime() - right.claimedAt.getTime(),
    )
    .slice(0, REQUEST_RECEIPT_RETENTION_BATCH_SIZE);
  const first = candidates.at(0);
  if (first === undefined) {
    return { deleted: 0, hasMore: false };
  }
  if (shouldStop(DELETE_STATEMENTS)) {
    return { deleted: 0, hasMore: true };
  }
  const group = candidates.filter(
    (row) =>
      row.organizationId === first.organizationId &&
      row.userId === first.userId,
  );
  const scopedDb = createScopedDb(
    markRlsDatabase(db),
    [],
    first.organizationId,
    brandPersistedUserId(first.userId),
  );
  const rows = await withSkipLockedBatch({
    database: { transaction: scopedDb },
    prepare: prepareRetention,
    limit: REQUEST_RECEIPT_RETENTION_BATCH_SIZE,
    select: (tx) =>
      tx
        .select({
          id: receipts.id,
          tupleId: sql<string>`${receipts}.ctid::text`,
        })
        .from(receipts)
        .where(
          and(
            eq(receipts.organizationId, first.organizationId),
            eq(receipts.userId, first.userId),
            receiptRowLocationPredicate(group),
            expired,
          ),
        ),
    run: async (tx, unlocked) => {
      if (unlocked.length === 0) {
        return [];
      }
      // audit: skip - Retention removes expired technical receipts under their tenant scope.
      return await tx
        .delete(receipts)
        .where(
          and(
            eq(receipts.organizationId, first.organizationId),
            eq(receipts.userId, first.userId),
            receiptRowLocationPredicate(unlocked),
            expired,
          ),
        )
        .returning({ id: receipts.id });
    },
  });
  return {
    deleted: rows.length,
    hasMore:
      candidates.length === REQUEST_RECEIPT_RETENTION_BATCH_SIZE ||
      group.length < candidates.length,
  };
};
