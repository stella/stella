import { panic, Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import type { ReconciliationSlicePage } from "@stll/case-law-ingestion-core/ingestion-types";
import { PUBLISHER_BODY_MAX_BYTES } from "@stll/case-law-ingestion-core/publisher-response-limit";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawReconciliationWalkPages as pages,
  caseLawReconciliationWalks as walks,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { lockExpiredCaseLawReconciliationWalk } from "@/api/lib/db/aggregate-lock";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transitionScopedCount } from "@/api/lib/db/transitions";
import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import { logger } from "@/api/lib/observability/logger";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

import { MAX_SLICE_PAGES, type SliceListingPass } from "./slice-listing";

export type ReconciliationWalk = typeof walks.$inferSelect;
type WalkId = ReconciliationWalk["id"];

type WalkDiscardReason =
  | "expired"
  | "reader-changed"
  | "scope-changed"
  | "walk-failed"
  | "requests-spent"
  | "turn-stopped"
  | "observation-superseded"
  | "settlement-refused";

export const readReconciliationWalk = async (
  scopedDb: ScopedDb,
  sourceId: SafeId<"caseLawSource">,
): Promise<ReconciliationWalk | undefined> =>
  await scopedDb(async (tx) =>
    (
      await tx.select().from(walks).where(eq(walks.sourceId, sourceId)).limit(1)
    ).at(0),
  );

type BeginWalk = Pick<
  ReconciliationWalk,
  | "sourceId"
  | "slice"
  | "reason"
  | "readerRevision"
  | "observedAt"
  | "expiresAt"
>;

export const beginReconciliationWalk = async (
  fencedDb: ScopedDb,
  input: BeginWalk,
): Promise<ReconciliationWalk | undefined> =>
  await fencedDb(async (tx) => {
    const [walk] = await tx
      .insert(walks)
      .values({
        ...input,
        phase: "listing",
        pagesDone: 0,
        // The column outlives the reader that applied across turns; nothing
        // reads it.
        appliedThrough: 0,
      })
      .onConflictDoNothing({ target: walks.sourceId })
      .returning();
    await recordSystemAudit(tx, "system:case-law-reconciliation-continuation", {
      subject: createSafeId<"systemScriptRun">(),
      counts: { started: walk === undefined ? 0 : 1, staged: 0, removed: 0 },
    });
    return walk;
  });

export const readReconciliationWalkPage = async (
  scopedDb: ScopedDb,
  input: { walkId: WalkId; pass: SliceListingPass; page: number },
): Promise<ReconciliationSlicePage | undefined> =>
  await scopedDb(
    async (tx) =>
      (
        await tx
          .select({ payload: pages.payload })
          .from(pages)
          .where(
            and(
              eq(pages.walkId, input.walkId),
              eq(pages.pass, input.pass),
              eq(pages.page, input.page),
            ),
          )
          .limit(1)
      ).at(0)?.payload,
  );

type SavePage = {
  walk: ReconciliationWalk;
  adapterKey: string;
  pass: SliceListingPass;
  page: number;
  pageLimit: number | undefined;
  response: ReconciliationSlicePage;
};

export const saveReconciliationWalkPage = async (
  fencedDb: ScopedDb,
  { walk, adapterKey, pass, page, pageLimit, response }: SavePage,
): Promise<Result<void, AdapterFetchError>> => {
  // One walk per source and at most two passes. The page ceiling and the
  // publisher byte ceiling bound accumulated payload, including verification.
  const limit = pageLimit ?? MAX_SLICE_PAGES;
  if (
    page >= limit ||
    response.totalPages > limit ||
    Buffer.byteLength(JSON.stringify(response)) > PUBLISHER_BODY_MAX_BYTES
  ) {
    return Result.err(
      new AdapterFetchError({
        adapterKey,
        cursor: walk.slice,
        message:
          "Reconciliation listing exceeded its staged page or byte budget",
      }),
    );
  }
  await fencedDb(async (tx) => {
    await tx
      .insert(pages)
      .values({ walkId: walk.id, pass, page, payload: response });
    const set = {
      pagesDone: page + 1,
      totalPages: Math.max(1, response.totalPages),
    };
    const changed = await transitionScopedCount({
      tx,
      spec: TRANSITIONS.caseLawReconciliationWalks,
      where: sql`${walks.id} = ${walk.id}`,
      options:
        pass === "listing"
          ? { from: ["listing"], to: "listing", set }
          : { from: ["listing", "verification"], to: "verification", set },
      // Continuation metadata is private scheduler state.
      recordTransitionAuditEvent: () => undefined,
    });
    await recordSystemAudit(tx, "system:case-law-reconciliation-continuation", {
      subject: createSafeId<"systemScriptRun">(),
      counts: { started: 0, staged: changed, removed: 0 },
    });
    if (changed !== 1) {
      panic("Staging a page requires its live continuation");
    }
  });
  return Result.ok(undefined);
};

const reportDiscard = (
  walk: Pick<ReconciliationWalk, "sourceId" | "slice" | "phase">,
  reason: WalkDiscardReason,
): void => {
  logger.info("case_law.reconciliation.continuation_discarded", {
    ...walk,
    reason,
  });
};

const dropReconciliationWalk = async (
  tx: Transaction,
  condition: ReturnType<typeof eq>,
) => {
  const [removed] = await tx.delete(walks).where(condition).returning({
    sourceId: walks.sourceId,
    slice: walks.slice,
    phase: walks.phase,
  });
  await recordSystemAudit(tx, "system:case-law-reconciliation-continuation", {
    subject: createSafeId<"systemScriptRun">(),
    counts: { started: 0, staged: 0, removed: removed === undefined ? 0 : 1 },
  });
  return removed;
};

/** Called in the same transaction that writes the final coverage and census. */
export const settleReconciliationWalk = async (
  tx: Transaction,
  walkId: WalkId,
): Promise<void> => {
  await dropReconciliationWalk(tx, eq(walks.id, walkId));
};

/**
 * Credit time the shared load governor held a staged walk back: its expiry
 * moves by exactly that much, so the hold does not count towards its life.
 * One row, no page read; an expiry that only moves later is safe to write
 * beside any other owner. Returns the new expiry, or undefined when the walk
 * is gone.
 */
export const creditHeldReconciliationWalk = async (
  scopedDb: ScopedDb,
  { walkId, heldMs }: { walkId: WalkId; heldMs: number },
): Promise<Date | undefined> =>
  await scopedDb(async (tx) => {
    // audit: skip — crawl bookkeeping, not a user action
    const [row] = await tx
      .update(walks)
      .set({
        expiresAt: sql`${walks.expiresAt} + make_interval(secs => ${heldMs / 1000})`,
      })
      .where(eq(walks.id, walkId))
      .returning({ expiresAt: walks.expiresAt });
    return row?.expiresAt;
  });

export const discardReconciliationWalk = async (
  fencedDb: ScopedDb,
  { walkId, reason }: { walkId: WalkId; reason: WalkDiscardReason },
): Promise<void> => {
  await discardReconciliationWalkWith(
    fencedDb,
    { walkId, reason },
    () => undefined,
  );
};

/**
 * Discard a walk, when there is one, in the transaction of the write that
 * ends it, so the slot is free exactly when that write is visible.
 */
export const discardReconciliationWalkWith = async <T>(
  fencedDb: ScopedDb,
  { walkId, reason }: { walkId: WalkId | undefined; reason: WalkDiscardReason },
  alongside: (tx: Transaction) => Promise<T> | T,
): Promise<T> => {
  const { removed, result } = await fencedDb(async (tx) => ({
    removed:
      walkId === undefined
        ? undefined
        : await dropReconciliationWalk(tx, eq(walks.id, walkId)),
    result: await alongside(tx),
  }));
  if (removed !== undefined) {
    reportDiscard(removed, reason);
  }
  return result;
};

/** The caller already owns the source row for stopped-turn settlement. */
export const discardStoppedReconciliationWalk = async (
  tx: Transaction,
  {
    sourceId,
    slice,
    startedAt,
  }: {
    sourceId: ReconciliationWalk["sourceId"];
    slice: string;
    startedAt: Date;
  },
) =>
  await dropReconciliationWalk(
    tx,
    sql`
  ${walks.sourceId} = ${sourceId}
  AND ${walks.slice} = ${slice}
  AND ${walks.observedAt} <= ${startedAt.toISOString()}::timestamptz
`,
  );

export const reportStoppedReconciliationWalk = (
  walk: Pick<ReconciliationWalk, "sourceId" | "slice" | "phase">,
): void => {
  reportDiscard(walk, "turn-stopped");
};

/** Each rotation can remove an expired walk even if its own source is disabled. */
export const discardExpiredReconciliationWalk = async (
  scopedDb: ScopedDb,
  now: Date,
): Promise<void> => {
  const removed = await scopedDb(async (tx) => {
    const expired = await lockExpiredCaseLawReconciliationWalk(tx, now);
    if (expired === undefined) {
      return undefined;
    }
    return await dropReconciliationWalk(tx, eq(walks.id, expired));
  });
  if (removed !== undefined) {
    reportDiscard(removed, "expired");
  }
};
