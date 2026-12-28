import { panic } from "better-result";
import { and, eq, exists, gt, inArray, isNotNull, or, sql } from "drizzle-orm";
import * as v from "valibot";

import { DAY_IN_MS } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawDecisions,
  caseLawRemovalReconciliationItems,
  caseLawSources,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { lockCaseLawRemovalSource } from "@/api/lib/db/aggregate-lock";
import {
  REMOVAL_PENDING_REASON,
  REMOVAL_RETRY_KIND,
  REMOVAL_RETRY_KINDS,
  removalRetryKind,
  removalRetryPayloadSchema,
} from "@/api/lib/legal-search/removal-reconciliation-state";
import type {
  RemovalRetryPayload,
  RemovalStepOutcome,
} from "@/api/lib/legal-search/removal-reconciliation-state";

import type { RemovalEvidence } from "./removal-evidence";

const RETRY_DELAYS_MS = [
  60_000,
  5 * 60_000,
  60 * 60_000,
  DAY_IN_MS,
  7 * DAY_IN_MS,
] as const;

const INVALID_PAYLOAD_REASON = "invalid-payload";

export type RemovalRetryItem = {
  id: SafeId<"caseLawRemovalReconciliationItem">;
  decisionId: SafeId<"caseLawDecision">;
  attempts: number;
  payload: RemovalRetryPayload;
};

type SelectRemovalRetriesOptions = {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  now: Date;
  perKindLimit: number;
  kinds?: readonly (typeof REMOVAL_RETRY_KINDS)[number][];
  acceptedOnly?: boolean;
};

/** Persisted claims remain classifiable when a later observation restores the row. */
const acceptedErasure = (tx: Pick<Transaction, "select">) =>
  exists(
    tx
      .select({ id: caseLawDecisions.id })
      .from(caseLawDecisions)
      .where(
        and(
          eq(caseLawDecisions.id, caseLawRemovalReconciliationItems.decisionId),
          or(
            isNotNull(caseLawDecisions.redactedAt),
            sql`${caseLawRemovalReconciliationItems.payload}->>'claim' = 'accepted'`,
          ),
        ),
      ),
  );

type RemovalRetryRevision = Pick<RemovalRetryItem, "id" | "attempts">;

/** When a retry comes again should its attempt number `attempts + 1` fail. */
const timeAfterNextAttempt = (now: Date) =>
  sql`${now.toISOString()}::timestamptz + (${sql.raw(
    `ARRAY[${RETRY_DELAYS_MS.join(", ")}]::bigint[]`,
  )})[LEAST(${caseLawRemovalReconciliationItems.attempts} + 1, ${RETRY_DELAYS_MS.length})] * interval '1 millisecond'`;

/** Still due, at the revision that was read. */
const dueAtRevision = ({ id, attempts }: RemovalRetryRevision, now: Date) =>
  sql`(${eq(caseLawRemovalReconciliationItems.id, id)}
    AND ${eq(caseLawRemovalReconciliationItems.attempts, attempts)}
    AND ${caseLawRemovalReconciliationItems.nextAttemptAt} <= ${now.toISOString()}::timestamptz)`;

/**
 * Move a retry's time on as its attempt starts; false when it is no longer
 * due at the revision that was read. Committed before the attempt, so an
 * attempt that ends without a recorded outcome (a throw, a timeout, a stopped
 * process) is behind the other due retries, never in front of them. The
 * revision stays: the attempt settles at it.
 */
export const startRemovalRetryTx = async (
  tx: Pick<Transaction, "update">,
  { item, now }: { item: RemovalRetryRevision; now: Date },
): Promise<boolean> => {
  const write = replayWrite(caseLawRemovalReconciliationItems, {
    nextAttemptAt: timeAfterNextAttempt(now),
    lastAttemptAt: now,
  });
  // audit: skip — retry schedule only; the erasure's own outcome is audited.
  const started = await tx
    .update(caseLawRemovalReconciliationItems)
    .set(write.set)
    .where(and(write.setWhere, dueAtRevision(item, now)))
    .returning({ id: caseLawRemovalReconciliationItems.id });
  return started.length > 0;
};

/**
 * Move the retries whose payload is invalid behind the others, in one
 * statement. The rows stay, payload included, and stay counted as pending.
 * While two versions run side by side, the older one also counts an attempt on
 * a payload only the newer one knows: that retry comes later, never not at all.
 */
export const moveBackInvalidRetriesTx = async (
  tx: Pick<Transaction, "update">,
  { items, now }: { items: readonly RemovalRetryRevision[]; now: Date },
): Promise<number> => {
  if (items.length === 0) {
    return 0;
  }
  const write = replayWrite(caseLawRemovalReconciliationItems, {
    nextAttemptAt: timeAfterNextAttempt(now),
    lastAttemptAt: now,
    attempts: sql`${caseLawRemovalReconciliationItems.attempts} + 1`,
    lastError: INVALID_PAYLOAD_REASON,
  });
  const read = sql.join(
    items.map((item) => dueAtRevision(item, now)),
    sql` OR `,
  );
  // audit: skip — retry schedule only; the erasure's own outcome is audited.
  const moved = await tx
    .update(caseLawRemovalReconciliationItems)
    .set(write.set)
    .where(and(write.setWhere, sql`(${read})`))
    .returning({ id: caseLawRemovalReconciliationItems.id });
  return moved.length;
};

/** A due row whose payload is not one this version can work on. */
type InvalidRemovalRetry = RemovalRetryRevision &
  Pick<RemovalRetryItem, "decisionId"> & {
    reason: typeof INVALID_PAYLOAD_REASON;
  };

export type DueRemovalRetries = {
  items: RemovalRetryItem[];
  /** For the caller to move back and report. */
  invalid: InvalidRemovalRetry[];
};

/** Each kind uses a bounded, ordered range of the same reconciliation lane. */
export const selectDueRemovalRetries = async ({
  scopedDb,
  sourceId,
  now,
  perKindLimit,
  kinds = REMOVAL_RETRY_KINDS,
  acceptedOnly = false,
}: SelectRemovalRetriesOptions): Promise<DueRemovalRetries> => {
  const items: DueRemovalRetries["items"] = [];
  const invalid: DueRemovalRetries["invalid"] = [];
  for (const kind of kinds) {
    // db-await-in-loop: fixed kind ranges each have their own indexed limit.
    const rows = await scopedDb(
      async (tx) =>
        await tx
          .select({
            id: caseLawRemovalReconciliationItems.id,
            payload: caseLawRemovalReconciliationItems.payload,
            attempts: caseLawRemovalReconciliationItems.attempts,
            decisionId: caseLawRemovalReconciliationItems.decisionId,
          })
          .from(caseLawRemovalReconciliationItems)
          .where(
            and(
              eq(caseLawRemovalReconciliationItems.sourceId, sourceId),
              eq(caseLawRemovalReconciliationItems.kind, kind),
              acceptedOnly ? acceptedErasure(tx) : undefined,
              sql`${caseLawRemovalReconciliationItems.nextAttemptAt} <= ${now.toISOString()}::timestamptz`,
            ),
          )
          .orderBy(
            caseLawRemovalReconciliationItems.nextAttemptAt,
            caseLawRemovalReconciliationItems.id,
          )
          .limit(perKindLimit),
    );
    for (const row of rows) {
      const parsed = v.safeParse(removalRetryPayloadSchema, row.payload);
      if (
        !parsed.success ||
        removalRetryKind(parsed.output) !== kind ||
        parsed.output.decisionId !== row.decisionId
      ) {
        invalid.push({
          reason: "invalid-payload",
          id: row.id,
          attempts: row.attempts,
          decisionId: row.decisionId,
        });
        continue;
      }
      items.push({
        payload: parsed.output,
        id: row.id,
        attempts: row.attempts,
        decisionId: row.decisionId,
      });
    }
  }
  return { items, invalid };
};

type RetainClaimedErasureOptions = {
  retryItem?: RemovalRetryItem | undefined;
  decisionId: SafeId<"caseLawDecision">;
  sourceId: SafeId<"caseLawSource">;
  evidence: RemovalEvidence;
  now: Date;
};

export type ClaimedErasureRecovery =
  | { type: "external" }
  | {
      type: "owned";
      id: SafeId<"caseLawRemovalReconciliationItem">;
      attempts: number;
      sourceId: SafeId<"caseLawSource">;
    };

export type OwnedErasureRecovery = Extract<
  ClaimedErasureRecovery,
  { type: "owned" }
>;

/**
 * The decision fence has accepted this evidence. Only a newly created item
 * belongs to this caller. A foreign takeover advances the attempt revision;
 * only the worker presenting that exact revision can retain its settlement right.
 */
export const retainClaimedErasureTx = async (
  tx: Transaction,
  {
    evidence,
    now,
    decisionId,
    sourceId,
    retryItem,
  }: RetainClaimedErasureOptions,
): Promise<ClaimedErasureRecovery> => {
  await lockCaseLawRemovalSource({ tx, sourceId });
  // The worker's own attempt already moved the retry's next time on.
  const isOwnAttempt =
    retryItem === undefined
      ? sql`false`
      : sql`(${caseLawRemovalReconciliationItems.id} = ${retryItem.id} AND ${caseLawRemovalReconciliationItems.attempts} = ${retryItem.attempts})`;
  const payload = {
    type: "pending",
    operation: "erase",
    claim: "accepted",
    decisionId: evidence.decisionId,
    evidence,
    reason: REMOVAL_PENDING_REASON.STORES_PENDING,
  } as const satisfies RemovalRetryPayload;
  // audit: skip - the redaction owner records the accepted erasure; this is its durable retry obligation.
  const proposedId = createSafeId<"caseLawRemovalReconciliationItem">();
  const retained = await tx
    .insert(caseLawRemovalReconciliationItems)
    .values({
      id: proposedId,
      sourceId,
      decisionId,
      kind: REMOVAL_RETRY_KIND.ERASURE,
      payload,
      nextAttemptAt: now,
      lastAttemptAt: now,
      lastError: payload.reason,
    })
    .onConflictDoUpdate({
      target: [
        caseLawRemovalReconciliationItems.sourceId,
        caseLawRemovalReconciliationItems.decisionId,
      ],
      set: {
        kind: REMOVAL_RETRY_KIND.ERASURE,
        payload,
        attempts: sql`CASE WHEN ${isOwnAttempt} THEN ${caseLawRemovalReconciliationItems.attempts} ELSE ${caseLawRemovalReconciliationItems.attempts} + 1 END`,
        nextAttemptAt: sql`CASE WHEN ${isOwnAttempt} THEN ${caseLawRemovalReconciliationItems.nextAttemptAt} ELSE LEAST(${caseLawRemovalReconciliationItems.nextAttemptAt}, excluded.next_attempt_at) END`,
        lastError: payload.reason,
      },
    })
    .returning({
      id: caseLawRemovalReconciliationItems.id,
      attempts: caseLawRemovalReconciliationItems.attempts,
    });
  const row =
    retained.at(0) ?? panic("Accepted erasure did not retain recovery work");
  return row.id === proposedId
    ? { type: "owned", id: row.id, attempts: row.attempts, sourceId }
    : { type: "external" };
};

/**
 * Retire an erasure's own recovery item once its owner finished the work, at
 * the revision it was retained with. Two writers meet on one removal source
 * here: the owner and a retry worker that took the same due item. The worker
 * reads the item and writes its next revision under the source's lock
 * (`persistRemovalOutcomeTx`); a delete outside that lock could land between
 * its read and its write, and the write would then insert the item afresh,
 * putting settled erasure work back as due. Under the lock the delete either
 * comes first (the worker finds no item and stops) or after the worker's
 * write (the revision moved on, so the delete matches nothing and the
 * worker's revision stands). A caller that also locks decision rows takes
 * the source first, before them, as projection writers lock a source and
 * its decisions; here it is then already held.
 */
export const clearOwnedErasureRecoveryTx = async (
  tx: Transaction,
  { id, attempts, sourceId }: OwnedErasureRecovery,
): Promise<void> => {
  await lockCaseLawRemovalSource({ tx, sourceId });
  // audit: skip - retires only this erasure's completed recovery obligation.
  await tx
    .delete(caseLawRemovalReconciliationItems)
    .where(
      and(
        eq(caseLawRemovalReconciliationItems.id, id),
        eq(caseLawRemovalReconciliationItems.sourceId, sourceId),
        eq(caseLawRemovalReconciliationItems.attempts, attempts),
      ),
    );
};

type PersistRemovalOutcomeOptions = {
  sourceId: SafeId<"caseLawSource">;
  decisionId: SafeId<"caseLawDecision">;
  outcome: RemovalStepOutcome;
  now: Date;
  origin: { type: "discovery" } | { type: "retry"; item: RemovalRetryItem };
};

type RemovalPayloadOptions = Pick<
  PersistRemovalOutcomeOptions,
  "decisionId" | "origin"
> & {
  outcome: Exclude<RemovalStepOutcome, { type: "settled" }>;
  previousPayload?: unknown;
};
const removalOutcomePayload = ({
  decisionId,
  outcome,
  origin,
  previousPayload,
}: RemovalPayloadOptions) => {
  switch (outcome.type) {
    case "superseded":
      return {
        type: "superseded",
        reason: outcome.reason,
        evidence: outcome.evidence,
        decisionId,
        previousItemId:
          origin.type === "retry"
            ? origin.item.id
            : panic("Only a retry can supersede an erasure"),
      } as const satisfies RemovalRetryPayload;
    case "unprobeable":
      return {
        type: outcome.type,
        decisionId,
        reason: outcome.reason,
      } as const satisfies RemovalRetryPayload;
    case "pending":
      if (outcome.operation === "erase") {
        return {
          type: outcome.type,
          operation: outcome.operation,
          decisionId,
          reason: outcome.reason,
          evidence: outcome.evidence,
          claim:
            outcome.claim ??
            (v.is(v.object({ claim: v.literal("accepted") }), previousPayload)
              ? previousPayload.claim
              : undefined),
        } as const satisfies RemovalRetryPayload;
      }
      return {
        type: outcome.type,
        operation: outcome.operation,
        decisionId,
        reason: outcome.reason,
      } as const satisfies RemovalRetryPayload;
    default:
      outcome satisfies never;
      return panic("Unhandled removal retry payload");
  }
};

/** The caller holds the source row; retry revisions prevent stale attempts recreating settled work. */
export const persistRemovalOutcomeTx = async (
  tx: Transaction,
  { sourceId, decisionId, outcome, now, origin }: PersistRemovalOutcomeOptions,
): Promise<boolean> => {
  await lockCaseLawRemovalSource({ tx, sourceId });
  // audit: skip — durable reconciliation outcome for the canonical removal audit.
  const previous = (
    await tx
      .select({
        id: caseLawRemovalReconciliationItems.id,
        attempts: caseLawRemovalReconciliationItems.attempts,
        payload: caseLawRemovalReconciliationItems.payload,
      })
      .from(caseLawRemovalReconciliationItems)
      .where(
        and(
          eq(caseLawRemovalReconciliationItems.sourceId, sourceId),
          eq(caseLawRemovalReconciliationItems.decisionId, decisionId),
        ),
      )
      .limit(1)
  ).at(0);
  if (
    origin.type === "retry" &&
    (previous?.id !== origin.item.id ||
      previous.attempts !== origin.item.attempts)
  ) {
    return false;
  }
  // Enumeration must not overwrite an authorized erasure or reset its retry revision.
  if (origin.type === "discovery" && previous !== undefined) {
    return true;
  }
  if (outcome.type === "settled") {
    await tx
      .delete(caseLawRemovalReconciliationItems)
      .where(
        and(
          eq(caseLawRemovalReconciliationItems.sourceId, sourceId),
          eq(caseLawRemovalReconciliationItems.decisionId, decisionId),
        ),
      );
    return true;
  }
  const discoveryErasure =
    origin.type === "discovery" &&
    outcome.type === "pending" &&
    outcome.operation === "erase";
  const newlyAuthorizedErasure =
    outcome.type === "pending" &&
    outcome.operation === "erase" &&
    origin.type === "retry" &&
    (origin.item.payload.type !== "pending" ||
      origin.item.payload.operation === "probe");
  const attempts = (previous?.attempts ?? 0) + (discoveryErasure ? 0 : 1);
  const delay =
    RETRY_DELAYS_MS.at(
      Math.max(1, Math.min(attempts, RETRY_DELAYS_MS.length)) - 1,
    ) ?? panic("Missing removal retry delay");
  const pending = {
    kind: removalRetryKind(outcome),
    payload: removalOutcomePayload({
      decisionId,
      outcome,
      origin,
      previousPayload: previous?.payload,
    }),
    attempts,
    nextAttemptAt: new Date(
      now.getTime() + (discoveryErasure || newlyAuthorizedErasure ? 0 : delay),
    ),
    lastAttemptAt: now,
    lastError: outcome.reason,
  };
  if (outcome.type === "superseded") {
    // Close the old authorization and create a separately identified current-identity probe.
    await tx
      .delete(caseLawRemovalReconciliationItems)
      .where(
        and(
          eq(caseLawRemovalReconciliationItems.sourceId, sourceId),
          eq(caseLawRemovalReconciliationItems.decisionId, decisionId),
        ),
      );
    await tx.insert(caseLawRemovalReconciliationItems).values({
      sourceId,
      decisionId,
      ...pending,
    });
    return true;
  }
  await tx
    .insert(caseLawRemovalReconciliationItems)
    .values({ sourceId, decisionId, ...pending })
    .onConflictDoUpdate({
      target: [
        caseLawRemovalReconciliationItems.sourceId,
        caseLawRemovalReconciliationItems.decisionId,
      ],
      set: pending,
    });
  return true;
};

/** The source task schedules the retry lane independently of the weekly discovery cycle. */
export const nextRemovalRetryAt = async (
  scopedDb: ScopedDb,
  sourceId: SafeId<"caseLawSource">,
  {
    kinds = REMOVAL_RETRY_KINDS,
    acceptedOnly = false,
  }: {
    kinds?: readonly (typeof REMOVAL_RETRY_KINDS)[number][];
    acceptedOnly?: boolean;
  } = {},
): Promise<Date | null> => {
  let next: Date | null = null;
  for (const kind of kinds) {
    // db-await-in-loop: one earliest due timestamp per fixed kind, no history scan.
    const row = await scopedDb(async (tx) =>
      (
        await tx
          .select({ at: caseLawRemovalReconciliationItems.nextAttemptAt })
          .from(caseLawRemovalReconciliationItems)
          .where(
            and(
              eq(caseLawRemovalReconciliationItems.sourceId, sourceId),
              eq(caseLawRemovalReconciliationItems.kind, kind),
              acceptedOnly ? acceptedErasure(tx) : undefined,
            ),
          )
          .orderBy(
            caseLawRemovalReconciliationItems.nextAttemptAt,
            caseLawRemovalReconciliationItems.id,
          )
          .limit(1)
      ).at(0),
    );
    if (row !== undefined && (next === null || row.at < next)) {
      next = row.at;
    }
  }
  return next;
};

type DueErasureSourcesOptions = {
  scopedDb: ScopedDb;
  after: SafeId<"caseLawSource"> | null;
  now: Date;
  limit: number;
};

/** Seek sources by primary key and test each source's indexed erasure range. */
export const selectDueErasureSources = async ({
  scopedDb,
  after,
  now,
  limit,
}: DueErasureSourcesOptions) =>
  await scopedDb(
    async (tx) =>
      await tx
        .select({ id: caseLawSources.id })
        .from(caseLawSources)
        .where(
          and(
            after === null ? undefined : gt(caseLawSources.id, after),
            exists(
              tx
                .select({ id: caseLawRemovalReconciliationItems.id })
                .from(caseLawRemovalReconciliationItems)
                .where(
                  and(
                    eq(
                      caseLawRemovalReconciliationItems.sourceId,
                      caseLawSources.id,
                    ),
                    eq(
                      caseLawRemovalReconciliationItems.kind,
                      REMOVAL_RETRY_KIND.ERASURE,
                    ),
                    acceptedErasure(tx),
                    sql`${caseLawRemovalReconciliationItems.nextAttemptAt} <= ${now.toISOString()}::timestamptz`,
                  ),
                ),
            ),
          ),
        )
        .orderBy(caseLawSources.id)
        .limit(limit),
  );

/** The store owns health reads as well as durable retry transitions. */
export const removalReconciliationCountsQuery = (
  db: Transaction,
  sourceIds: SafeId<"caseLawSource">[],
) => {
  const counts = db
    .select({
      pendingRemovals: sql<number>`count(*)::int`.as("pending_removals"),
      unprobeable:
        sql<number>`count(*) filter (where ${caseLawRemovalReconciliationItems.kind} = ${REMOVAL_RETRY_KIND.UNPROBEABLE})::int`.as(
          "unprobeable",
        ),
      // An erasure item stays while its work does: its next retry is when the
      // holds it left pending are next worked (`withdrawal-hold-store.ts`).
      nextErasureRetryAt:
        sql<Date | null>`min(${caseLawRemovalReconciliationItems.nextAttemptAt}) filter (where ${caseLawRemovalReconciliationItems.kind} = ${REMOVAL_RETRY_KIND.ERASURE})`
          .mapWith(caseLawRemovalReconciliationItems.nextAttemptAt)
          .as("next_erasure_retry_at"),
    })
    .from(caseLawRemovalReconciliationItems)
    .where(eq(caseLawRemovalReconciliationItems.sourceId, caseLawSources.id))
    .as("removal_counts");
  return db
    .select({
      sourceId: caseLawSources.id,
      pendingRemovals: counts.pendingRemovals,
      unprobeable: counts.unprobeable,
      nextErasureRetryAt: counts.nextErasureRetryAt,
    })
    .from(caseLawSources)
    .innerJoinLateral(counts, sql`true`)
    .where(inArray(caseLawSources.id, sourceIds));
};
