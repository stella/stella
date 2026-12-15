import { panic, Result } from "better-result";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";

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
import {
  caseLawWalkExpired,
  caseLawWalkHoldKeeps,
  lockCaseLawReconciliationWalksForHoldMark,
  lockExpiredCaseLawReconciliationWalk,
} from "@/api/lib/db/aggregate-lock";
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

/** The audit counts of a write that changed no walk; each write sets its own. */
const NO_WALK_CHANGE = {
  started: 0,
  staged: 0,
  held: 0,
  resumed: 0,
  removed: 0,
} as const;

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
      counts: { ...NO_WALK_CHANGE, started: walk === undefined ? 0 : 1 },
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
      counts: { ...NO_WALK_CHANGE, staged: changed },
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
    counts: { ...NO_WALK_CHANGE, removed: removed === undefined ? 0 : 1 },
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
type WalkExpiryHolds = {
  /** When the governor hold in force began; null when none is. */
  holdStartedAt: Date | null;
};

/**
 * Whether a hold that began at `holdStartedAt` keeps the walk: it was alive
 * then and its owner has not resumed it since. The same rule, in SQL
 * (`caseLawWalkHoldKeeps`), guards every write of `heldAt` and the sweep's
 * expiry.
 */
const holdKeeps = (
  walk: Pick<ReconciliationWalk, "expiresAt" | "resumedAt">,
  holdStartedAt: Date,
): boolean =>
  walk.expiresAt > holdStartedAt &&
  (walk.resumedAt === null || walk.resumedAt < holdStartedAt);

/**
 * Whether a staged walk has expired. Its ordinary expiry holds, except that
 * a load-governor hold never ends a walk it keeps (`holdKeeps`): one whose
 * row records such a hold (`heldAt`), or, while a hold is in force, one it
 * keeps (`holdStartedAt`). Such a walk is kept up to its maximum age, which
 * no hold moves. A walk already expired when a hold began, or resumed after
 * it began, is not that hold's to keep. Both places that expire a walk (the
 * sweep and the leased turn) apply this rule.
 */
export const reconciliationWalkExpired = (
  walk: Pick<
    ReconciliationWalk,
    "expiresAt" | "observedAt" | "heldAt" | "resumedAt"
  >,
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
  return holdStartedAt === null || !holdKeeps(walk, holdStartedAt);
};

/** The guard of every `heldAt` write (`holdKeeps`), unmarked walks only. */
const holdMarkGuard = (heldSince: Date) =>
  and(isNull(walks.heldAt), caseLawWalkHoldKeeps(heldSince));

/**
 * The value of every `heldAt` write: when the hold reached the walk, which
 * for a walk created during the hold is its creation, so its resume gives
 * back exactly the life it had then, never more.
 */
const holdMark = (heldSince: Date) =>
  sql`greatest(${heldSince.toISOString()}::timestamptz, ${walks.observedAt})`;

/**
 * The owner's turn, under its lease, records on its walk when the hold in
 * force reached it (`holdMark`), in one guarded statement
 * (`holdMarkGuard`): only a walk the hold keeps, and only once. Returns the
 * walk's mark, or null when the hold does not keep it.
 */
export const markReconciliationWalkHeld = async (
  fencedDb: ScopedDb,
  { walkId, heldSince }: { walkId: WalkId; heldSince: Date },
): Promise<Date | null> =>
  await fencedDb(async (tx) => {
    const [row] = await tx
      .update(walks)
      .set({ heldAt: holdMark(heldSince) })
      .where(and(eq(walks.id, walkId), holdMarkGuard(heldSince)))
      .returning({ heldAt: walks.heldAt });
    await recordSystemAudit(tx, "system:case-law-reconciliation-continuation", {
      subject: createSafeId<"systemScriptRun">(),
      counts: { ...NO_WALK_CHANGE, held: row === undefined ? 0 : 1 },
    });
    return row?.heldAt ?? null;
  });

/**
 * The sweep, while a hold is in force, records it on every unleased walk
 * the hold keeps, skipping a source another transaction holds
 * (`lockCaseLawReconciliationWalksForHoldMark`): a leased walk is marked by
 * its own turn, and the sweep never waits on a lease. Runs in the sweep's
 * transaction, before its expiry decision.
 */
const markUnleasedWalksHeld = async (
  tx: Transaction,
  heldSince: Date,
): Promise<void> => {
  const walkIds = await lockCaseLawReconciliationWalksForHoldMark(
    tx,
    heldSince,
  );
  if (walkIds.length === 0) {
    return;
  }
  const marked = await tx
    .update(walks)
    .set({ heldAt: holdMark(heldSince) })
    .where(and(inArray(walks.id, walkIds), holdMarkGuard(heldSince)))
    .returning({ id: walks.id });
  await recordSystemAudit(tx, "system:case-law-reconciliation-continuation", {
    subject: createSafeId<"systemScriptRun">(),
    counts: { ...NO_WALK_CHANGE, held: marked.length },
  });
};

/**
 * The owner resumes its walk, in one absolute write under its lease: it
 * records when (`resumedAt`, so no hold that began before marks it again)
 * and, when a hold kept it, gives back the life it had left when that hold
 * reached it (`holdMark`), never past its maximum age, and clears the mark.
 * Returns the walk's expiry after the write.
 */
export const resumeReconciliationWalk = async (
  fencedDb: ScopedDb,
  { walkId, resumedAt }: { walkId: WalkId; resumedAt: Date },
): Promise<Date | undefined> =>
  await fencedDb(async (tx) => {
    const [row] = await tx
      .update(walks)
      .set({
        expiresAt: sql`CASE WHEN ${walks.heldAt} IS NULL THEN ${walks.expiresAt} ELSE least(
          ${walks.observedAt} + make_interval(secs => ${WALK_MAX_AGE_MS / 1000}),
          ${resumedAt.toISOString()}::timestamptz
            + greatest(${walks.expiresAt} - ${walks.heldAt}, interval '0')
        ) END`,
        heldAt: null,
        resumedAt,
      })
      .where(eq(walks.id, walkId))
      .returning({ expiresAt: walks.expiresAt });
    await recordSystemAudit(tx, "system:case-law-reconciliation-continuation", {
      subject: createSafeId<"systemScriptRun">(),
      counts: { ...NO_WALK_CHANGE, resumed: row === undefined ? 0 : 1 },
    });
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
 * disabled. Expired is `reconciliationWalkExpired`. Mark and expiry are one
 * decision, in one transaction: while a governor hold is in force, every
 * unleased walk it keeps first records it (`markUnleasedWalksHeld`), so the
 * row alone decides and the hold outlives a restart; then the expiry query
 * refuses a walk the row or the hold in force keeps, so a walk whose lease
 * ended between the two is kept too. The delete repeats the expiry rule on
 * the row as it is then (`caseLawWalkExpired`): a walk another session
 * marked or resumed since the query read it stays. A leased walk is neither
 * marked nor expired here: its own turn decides.
 */
export const discardExpiredReconciliationWalk = async (
  scopedDb: ScopedDb,
  now: Date,
  { holdStartedAt }: WalkExpiryHolds,
): Promise<void> => {
  const removed = await scopedDb(async (tx) => {
    if (holdStartedAt !== null) {
      await markUnleasedWalksHeld(tx, holdStartedAt);
    }
    const expiry = { cutoff: now, maxAgeMs: WALK_MAX_AGE_MS, holdStartedAt };
    const expired = await lockExpiredCaseLawReconciliationWalk(tx, expiry);
    if (expired === undefined) {
      return undefined;
    }
    return await dropReconciliationWalk(
      tx,
      sql`${walks.id} = ${expired} AND ${caseLawWalkExpired(expiry)}`,
    );
  });
  if (removed !== undefined) {
    reportDiscard(removed, "expired");
  }
};
