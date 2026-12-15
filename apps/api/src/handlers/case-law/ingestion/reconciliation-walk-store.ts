import { panic, Result } from "better-result";
import { and, eq, isNotNull, isNull, type SQL, sql } from "drizzle-orm";

import type { ReconciliationSlicePage } from "@stll/case-law-ingestion-core/ingestion-types";
import { PUBLISHER_BODY_MAX_BYTES } from "@stll/case-law-ingestion-core/publisher-response-limit";
import { DAY_IN_MS } from "@stll/time";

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
 * The longest a staged walk lives, however long the governor holds it back.
 * Its listing proof grows no fresher while held, so past this age the walk
 * expires and its slice is listed again: a changed listing is seen within
 * three days at the latest, and a hold of up to two days past the ordinary
 * day costs no listing.
 */
export const WALK_MAX_AGE_MS = 3 * DAY_IN_MS;

/** What a walk's expiry must respect at one sweep. */
export type WalkExpiryHolds = {
  /** When the governor hold in force began; null when none is. */
  holdStartedAt: Date | null;
};

/**
 * Whether a staged walk has expired. Its ordinary expiry holds, except that
 * a load-governor hold never ends a walk that was alive when the hold
 * began: one whose row records a hold (`heldAt`, written only while the
 * walk was alive, `markReconciliationWalkHeld`), or, while a hold is in
 * force, one alive when it began (`holdStartedAt`). Such a walk is kept up
 * to its maximum age, which no hold moves. A walk already expired when a
 * hold began is expired. Both places that expire a walk (the sweep and the
 * leased turn) apply this rule.
 */
export const reconciliationWalkExpired = (
  walk: Pick<ReconciliationWalk, "expiresAt" | "observedAt" | "heldAt">,
  now: Date,
  holdStartedAt: Date | null,
): boolean => {
  if (walk.expiresAt > now) {
    return false;
  }
  if (now.getTime() >= walk.observedAt.getTime() + WALK_MAX_AGE_MS) {
    return true;
  }
  if (walk.heldAt !== null) {
    return false;
  }
  return holdStartedAt === null || walk.expiresAt <= holdStartedAt;
};

/**
 * Records on staged walks when the hold in force began, in one guarded
 * statement: only a walk still alive at that time, and only once (a walk
 * already marked keeps its first time). A walk expired by then is never
 * marked; no walk to mark writes nothing.
 */
const markWalksHeld = async (
  scopedDb: ScopedDb,
  heldSince: Date,
  scope: SQL | undefined,
): Promise<void> => {
  await scopedDb(async (tx) => {
    // audit: skip — crawl bookkeeping, not a user action
    await tx
      .update(walks)
      .set({ heldAt: heldSince })
      .where(
        and(
          scope,
          isNull(walks.heldAt),
          sql`${walks.expiresAt} > ${heldSince.toISOString()}::timestamptz`,
        ),
      );
  });
};

/** The hold stopped the source's turn (`markWalksHeld`). */
export const markReconciliationWalkHeld = async (
  scopedDb: ScopedDb,
  {
    sourceId,
    heldSince,
  }: { sourceId: SafeId<"caseLawSource">; heldSince: Date },
): Promise<void> => {
  await markWalksHeld(scopedDb, heldSince, eq(walks.sourceId, sourceId));
};

/**
 * The owner resumes a walk a hold stopped: in one absolute write it gets
 * back the life it had left when the hold began, never past its maximum
 * age, and the mark is cleared. Writing it twice gives the second nothing
 * (the mark is gone). Returns the new expiry, or undefined when the walk
 * was not marked.
 */
export const resumeHeldReconciliationWalk = async (
  fencedDb: ScopedDb,
  { walkId, resumedAt }: { walkId: WalkId; resumedAt: Date },
): Promise<Date | undefined> =>
  await fencedDb(async (tx) => {
    // audit: skip — crawl bookkeeping, not a user action
    const [row] = await tx
      .update(walks)
      .set({
        expiresAt: sql`least(
          ${walks.observedAt} + make_interval(secs => ${WALK_MAX_AGE_MS / 1000}),
          ${resumedAt.toISOString()}::timestamptz
            + greatest(${walks.expiresAt} - ${walks.heldAt}, interval '0')
        )`,
        heldAt: null,
      })
      .where(and(eq(walks.id, walkId), isNotNull(walks.heldAt)))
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

/**
 * Each rotation can remove an expired walk even if its own source is
 * disabled. Expired is `reconciliationWalkExpired`. While a governor hold
 * is in force, every walk alive when it began first records it
 * (`markWalksHeld`), so the row alone decides and the hold outlives a
 * restart; a walk already marked writes nothing again.
 */
export const discardExpiredReconciliationWalk = async (
  scopedDb: ScopedDb,
  now: Date,
  { holdStartedAt }: WalkExpiryHolds,
): Promise<void> => {
  if (holdStartedAt !== null) {
    await markWalksHeld(scopedDb, holdStartedAt, undefined);
  }
  const removed = await scopedDb(async (tx) => {
    const expired = await lockExpiredCaseLawReconciliationWalk(tx, now, {
      maxAgeMs: WALK_MAX_AGE_MS,
    });
    if (expired === undefined) {
      return undefined;
    }
    return await dropReconciliationWalk(tx, eq(walks.id, expired));
  });
  if (removed !== undefined) {
    reportDiscard(removed, "expired");
  }
};
