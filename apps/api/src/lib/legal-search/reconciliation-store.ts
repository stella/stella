import { panic } from "better-result";
/**
 * The parked-item store for the standing listing reconciliation.
 *
 * The loop's job is a difference: what a publisher lists for a slice against
 * what is held. An item that cannot be ingested keeps that difference open,
 * and re-listing it every visit would repeatedly fetch an unavailable document.
 * A parked row keeps a durable retry with widening, capped backoff. Repeated
 * failures do not prove that a real document is permanently unavailable:
 * only an explicit unkeyable outcome may retire it and close the difference.
 *
 * Every read is bounded and scoped to one source. Nothing here contacts a
 * publisher. The verbatim payload is available to retries that can use it
 * directly and is retained when a retry needs a fresh listing.
 */
import {
  and,
  count,
  eq,
  gt,
  inArray,
  isNull,
  like,
  lt,
  lte,
  min,
  ne,
  notInArray,
  or,
  sql,
  type SQLWrapper,
} from "drizzle-orm";

import {
  isListingExclusionErrorTag,
  LISTING_DOCUMENT_IDENTITY_KEY_PREFIX,
  LISTING_EXCLUSION_ERROR_TAGS,
  listingIdentityKey,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  ListingExclusionErrorTag,
  SourceReconciliation,
  UnkeyableErrorTag,
} from "@stll/case-law-ingestion-core/ingestion-types";
import {
  type CanaryPublisherPart,
  ORDERED_DOCUMENT_HOLD_KEY,
} from "@stll/case-law-ingestion-core/ordered-document-hold";
import { UNAVAILABLE_CYCLES_BEFORE_MARKING } from "@stll/case-law-ingestion-core/read-outcome";
import { chunk as chunkItems } from "@stll/concurrency/chunk";
import { DAY_IN_MS } from "@stll/time";

import { allOf } from "@/api/db/predicates";
import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawReconciliationItems,
  caseLawSources,
  RECONCILIATION_ITEM_STATUS,
  RECONCILIATION_MAX_REVIVALS,
  RECONCILIATION_OPEN_ITEM_STATUSES,
} from "@/api/db/schema";
import type { ReconciliationItemStatus } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { PUBLICATION_RANGE_PREFIX } from "@/api/lib/case-law/publication-ranges";
import { replayRawWrite, replayWrite } from "@/api/lib/case-law/replay-write";
import { pgTimestampCursorBoundary } from "@/api/lib/db-pagination";
import {
  lockCaseLawReconciliationItem,
  lockCaseLawReconciliationListings,
  lockCaseLawSourceIngestionLease,
} from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { readCursorPage } from "@/api/lib/db/read-bounded";
import {
  defineScopedTransitions,
  transitionScopedCount,
} from "@/api/lib/db/transitions";
import { ConcurrentModificationError } from "@/api/lib/errors/tagged-errors";
import { escapeLike } from "@/api/lib/escape-like";
import { DOCX_PARSER_BRAKE_VERSION } from "@/api/lib/file-scan/docx-parser-host";
import {
  PARSER_BRAKE_REASON,
  PARSER_BRAKE_REASONS,
  PARSER_BRAKE_THRESHOLDS,
  type ParserBrakeReason,
  type TerminalParserBrakeReason,
} from "@/api/lib/legal-search/parser-brake-constants";
import { logger } from "@/api/lib/observability/logger";
import { recordSystemAudit } from "@/api/lib/system-audit/record";
import { isRecord } from "@/api/lib/type-guards";

import {
  matchesReconciliationRevision,
  RECONCILIATION_REVISION_PREFIX,
  reconciliationRevisionFingerprint,
} from "./reconciliation-payload";

type ReconciliationLease = {
  sourceId: SafeId<"caseLawSource">;
  leaseToken: SafeId<"caseLawSourceIngestionLease">;
};

/** Source first, then item: the row lock fences takeover until this bookkeeping commits. */
const hasReconciliationLease = async (
  tx: Transaction,
  { sourceId, leaseToken }: ReconciliationLease,
) => await lockCaseLawSourceIngestionLease({ tx, sourceId, leaseToken });

const HOUR_IN_MS = 60 * 60 * 1000;
const ANNUAL_SLICE_RETIRED = "annual-slice-retired" as const;
const RETIRED_ANNUAL_SLICE_PREFIX = "retired-annual:";
const LEGACY_ANNUAL_SLICE_PATTERN = "^[0-9]{4}$";
const RECONCILIATION_TERMINAL_TRANSITIONS = defineScopedTransitions({
  table: caseLawReconciliationItems,
  key: "id",
  scope: [],
  stateColumn: "status",
  // An owed item was never tried: its first attempt parks or ends it.
  edges: {
    parked: ["parked", "terminal"],
    terminal: ["terminal"],
    owed: ["owed", "parked", "terminal"],
  },
  initial: ["parked", "owed"],
});

const legacyAnnualItems = (sourceId: SafeId<"caseLawSource">) =>
  and(
    eq(caseLawReconciliationItems.sourceId, sourceId),
    sql`${caseLawReconciliationItems.slice} ~ ${LEGACY_ANNUAL_SLICE_PATTERN}`,
    sql`${caseLawReconciliationItems.lastError} IS DISTINCT FROM ${ANNUAL_SLICE_RETIRED}`,
  );

export const hasLegacyAnnualItems = async (
  scopedDb: ScopedDb,
  sourceId: SafeId<"caseLawSource">,
) =>
  (
    await scopedDb(
      async (tx) =>
        await tx
          .select({ id: caseLawReconciliationItems.id })
          .from(caseLawReconciliationItems)
          .where(legacyAnnualItems(sourceId))
          .limit(1),
    )
  ).length > 0;

/** Close legacy retries in bounded batches. Exact publication observations can reopen them. */
export const closeLegacyAnnualItems = async (
  scopedDb: ScopedDb,
  { sourceId, leaseToken }: ReconciliationLease,
): Promise<void> => {
  await scopedDb(async (tx) => {
    if (!(await hasReconciliationLease(tx, { sourceId, leaseToken }))) {
      return;
    }
    const { items } = await readCursorPage(
      tx
        .select({ id: caseLawReconciliationItems.id })
        .from(caseLawReconciliationItems)
        .where(legacyAnnualItems(sourceId))
        .orderBy(caseLawReconciliationItems.id),
      { limit: 250, cursorForItem: ({ id }) => id },
    );
    if (items.length === 0) {
      return;
    }
    await transitionScopedCount({
      tx,
      spec: RECONCILIATION_TERMINAL_TRANSITIONS,
      where: sql`${legacyAnnualItems(sourceId)} AND ${inArray(
        caseLawReconciliationItems.id,
        items.map(({ id }) => id),
      )}`,
      options: {
        from: ["parked", "terminal", "owed"],
        to: "terminal",
        set: {
          slice: sql`${RETIRED_ANNUAL_SLICE_PREFIX} || ${caseLawReconciliationItems.slice}`,
          lastError: ANNUAL_SLICE_RETIRED,
          nextAttemptAt: null,
        },
      },
      // Retiring superseded items under the source lease has no tenant or user actor.
      recordTransitionAuditEvent: () => undefined,
    });
  });
};

/**
 * Delay before attempt N+1, indexed by the attempt that just failed.
 *
 * Widening on purpose: the first failures are usually a publisher having a
 * bad minute, so an hour is enough. Later retries stay weekly: a publisher
 * refusal or missing payload may recover regardless of the attempt count.
 */
export const RECONCILIATION_RETRY_DELAYS_MS = [
  HOUR_IN_MS,
  6 * HOUR_IN_MS,
  DAY_IN_MS,
  3 * DAY_IN_MS,
  7 * DAY_IN_MS,
] as const;

type ReconciliationScheduleInput = {
  /** Attempt count including the failure being recorded. */
  attempts: number;
  now: Date;
};

const reconciliationSchedule = ({
  attempts,
  now,
}: ReconciliationScheduleInput): Date => {
  const delayMs =
    RECONCILIATION_RETRY_DELAYS_MS[
      Math.min(attempts, RECONCILIATION_RETRY_DELAYS_MS.length) - 1
    ] ?? panic("A reconciliation retry needs a backoff delay");
  return new Date(now.getTime() + delayMs);
};

export type ParkedReconciliationItem = {
  id: SafeId<"caseLawReconciliationItem">;
  slice: string;
  identityKey: string;
  payload: unknown;
  payloadHash: string | null;
  attempts: number;
  lastError: string | null;
};

type ReconciliationRevision = Pick<
  SourceReconciliation,
  "revisionOf" | "revisionCompatibility"
>;

export const RECONCILIATION_PART_RETRY = {
  HELD: "part-read-held",
  PENDING: "part-unavailable",
  NOTICE_ISOLATED: "notice-unavailable-after-canary",
  FORMEX_ISOLATED: "formex-unavailable-after-canary",
  EXHAUSTED: "part-retry-exhausted",
} as const;

const PART_RETRY_ISOLATION_TAG = {
  notice: RECONCILIATION_PART_RETRY.NOTICE_ISOLATED,
  formex: RECONCILIATION_PART_RETRY.FORMEX_ISOLATED,
} as const satisfies Record<CanaryPublisherPart, string>;

const provenPartFailureTag = (part: CanaryPublisherPart, cycles: number) =>
  `${part}-unavailable-after-canary:${cycles}`;

const provenPartFailures = new Map(
  (["notice", "formex"] as const).flatMap((part) =>
    Array.from(
      { length: UNAVAILABLE_CYCLES_BEFORE_MARKING - 1 },
      (_, index) => {
        const cycles = index + 1;
        return [provenPartFailureTag(part, cycles), { part, cycles }] as const;
      },
    ),
  ),
);

const PART_RETRY_TAGS = [
  ...Object.values(RECONCILIATION_PART_RETRY),
  ...provenPartFailures.keys(),
];

export const isolatedReconciliationPart = (
  tag: string | null,
): CanaryPublisherPart | undefined => {
  if (tag === RECONCILIATION_PART_RETRY.NOTICE_ISOLATED) {
    return "notice";
  }
  if (tag === RECONCILIATION_PART_RETRY.FORMEX_ISOLATED) {
    return "formex";
  }
  return undefined;
};

export const isActiveReconciliationPartRetry = (tag: string | null): boolean =>
  tag === RECONCILIATION_PART_RETRY.PENDING ||
  tag === RECONCILIATION_PART_RETRY.HELD ||
  isolatedReconciliationPart(tag) !== undefined ||
  (tag !== null && provenPartFailures.has(tag));

/** The retry row owns pending-part reads until reconciliation settles it. */
export const reconciliationOwnsPart = (
  tx: Transaction,
  sourceId: SafeId<"caseLawSource"> | SQLWrapper,
  documentId: SQLWrapper,
) =>
  tx
    .select({ id: caseLawReconciliationItems.id })
    .from(caseLawReconciliationItems)
    .where(
      and(
        eq(caseLawReconciliationItems.sourceId, sourceId),
        eq(
          caseLawReconciliationItems.identityKey,
          sql`${LISTING_DOCUMENT_IDENTITY_KEY_PREFIX} || ${documentId}`,
        ),
        inArray(caseLawReconciliationItems.lastError, PART_RETRY_TAGS),
      ),
    );

export const reportReconciliationItemTerminal = ({
  sourceId,
  slice,
  identityKey,
  attempts,
  errorTag,
}: {
  sourceId: SafeId<"caseLawSource">;
  slice: string;
  identityKey: string;
  attempts: number;
  errorTag: string;
}) => {
  logger.warn("case_law.reconciliation.item_terminal", {
    sourceId,
    slice,
    identityKey,
    attempts,
    "error.type": errorTag,
  });
};

export type ParkReconciliationItemInput = ReconciliationLease &
  ReconciliationRevision & {
    slice: string;
    identityKey: string;
    payload: unknown;
    /** An `errorTag`, never a raw message. */
    errorTag: string;
    retryKind?: "pending-part" | "unsettled-part" | undefined;
    freshListing?: true;
    isolatedPart?: CanaryPublisherPart | null | undefined;
    unsettledPart?: CanaryPublisherPart | undefined;
    waitingOnPartHold?: string | undefined;
    /** Parser brake state to record on this park, or `null` to clear it. */
    parserBrake?: ParserBrakeState | null | undefined;
    now: Date;
    listingObservedAt?: Date | undefined;
  };

export type ParserBrakeState = {
  readonly reason: ParserBrakeReason;
  readonly attempts: number;
  readonly version: string;
  readonly sha256: string;
};

export type ParkReconciliationItemResult =
  | { outcome: "lease-lost" }
  | { outcome: "revision-mismatch" }
  | { outcome: "recorded"; status: ReconciliationItemStatus; attempts: number };

export type ReconciliationMutationOutcome = {
  outcome: "recorded" | "superseded";
};

type ParkedAttemptOptions = Pick<
  ParkReconciliationItemInput,
  | "now"
  | "errorTag"
  | "retryKind"
  | "isolatedPart"
  | "unsettledPart"
  | "waitingOnPartHold"
> & {
  previous: { attempts: number; lastError: string | null } | undefined;
};

const carriedPartProofTag = (
  lastError: string | null | undefined,
  part: CanaryPublisherPart | undefined,
): string | undefined =>
  part !== undefined && provenPartFailures.get(lastError ?? "")?.part === part
    ? (lastError ?? undefined)
    : undefined;

const hasAttemptsForHeldPart = (
  lastError: string | null | undefined,
  heldPart: CanaryPublisherPart | undefined,
): boolean => {
  if (heldPart === undefined) {
    return false;
  }
  const lastPart =
    isolatedReconciliationPart(lastError ?? null) ??
    provenPartFailures.get(lastError ?? "")?.part;
  return lastPart === undefined || lastPart === heldPart;
};

const partAttemptDate = ({
  becameTerminal,
  waitingOnPartHold,
  attempts,
  now,
}: {
  becameTerminal: boolean;
  waitingOnPartHold: string | undefined;
  attempts: number;
  now: Date;
}): Date | null => {
  if (becameTerminal) {
    return null;
  }
  return waitingOnPartHold === undefined
    ? reconciliationSchedule({ attempts: Math.max(1, attempts), now })
    : now;
};

const planParkedAttempt = ({
  previous,
  errorTag,
  retryKind,
  isolatedPart,
  unsettledPart,
  waitingOnPartHold,
  now,
}: ParkedAttemptOptions) => {
  const alreadyOwnsPart = isActiveReconciliationPartRetry(
    previous?.lastError ?? null,
  );
  const ownsPart = alreadyOwnsPart || retryKind !== undefined;
  const carriesAttempts =
    isolatedPart === null
      ? alreadyOwnsPart &&
        hasAttemptsForHeldPart(previous?.lastError, unsettledPart)
      : !ownsPart || alreadyOwnsPart;
  const previousAttempts = carriesAttempts ? (previous?.attempts ?? 0) : 0;
  const spentAttempt = !ownsPart || retryKind === "pending-part";
  const attempts = spentAttempt ? previousAttempts + 1 : previousAttempts;
  // The crawl meets this identity again only on a fresh listing. A changed
  // revision reactivates it; only the retry worker spends remaining attempts.
  const becameTerminal =
    ownsPart && spentAttempt && attempts >= UNAVAILABLE_CYCLES_BEFORE_MARKING;
  const status = becameTerminal
    ? RECONCILIATION_ITEM_STATUS.TERMINAL
    : RECONCILIATION_ITEM_STATUS.PARKED;
  const nextAttemptAt = partAttemptDate({
    becameTerminal,
    waitingOnPartHold,
    attempts,
    now,
  });
  const carriedPending =
    isolatedPart !== null &&
    previous?.lastError === RECONCILIATION_PART_RETRY.PENDING;
  const partRetryTag =
    spentAttempt || carriedPending
      ? RECONCILIATION_PART_RETRY.PENDING
      : RECONCILIATION_PART_RETRY.HELD;
  const isolated =
    isolatedPart === undefined
      ? isolatedReconciliationPart(previous?.lastError ?? null)
      : (isolatedPart ?? undefined);
  const retryTag =
    isolated === undefined ? partRetryTag : PART_RETRY_ISOLATION_TAG[isolated];
  const partErrorTag =
    carriedPartProofTag(previous?.lastError, unsettledPart) ?? retryTag;
  const activeRetryTag = ownsPart ? partErrorTag : errorTag;
  const lastError = becameTerminal
    ? RECONCILIATION_PART_RETRY.EXHAUSTED
    : activeRetryTag;
  return { status, attempts, nextAttemptAt, lastError, becameTerminal };
};

const mayReplaceParkedRevision = ({
  current,
  observed,
  freshListing,
}: {
  current?: Date | null | undefined;
  observed?: Date | undefined;
  freshListing?: true | undefined;
}): boolean => {
  if (freshListing !== true || observed === undefined) {
    return false;
  }
  return current === undefined || current === null || observed >= current;
};

const writeReconciliationPartEvidence = async (
  tx: Transaction,
  {
    sourceId,
    identityKey,
    terminal,
    ...evidence
  }: {
    sourceId: SafeId<"caseLawSource">;
    identityKey: string;
    terminal?: boolean;
    lastError: string;
    attempts?: number | undefined;
    nextAttemptAt?: Date | null | undefined;
    waitingOnPartHold?: string | null | undefined;
  },
): Promise<void> => {
  const plan = replayWrite(caseLawReconciliationItems, evidence);
  const identity = sql`${caseLawReconciliationItems.sourceId} = ${sourceId}
    AND ${caseLawReconciliationItems.identityKey} = ${identityKey}`;
  await transitionScopedCount({
    tx,
    spec: RECONCILIATION_TERMINAL_TRANSITIONS,
    where: sql`${plan.setWhere} AND ${identity}`,
    options:
      terminal === true
        ? { from: ["parked", "owed"], to: "terminal", set: plan.set }
        : { from: ["parked", "owed"], to: "parked", set: plan.set },
    // Publisher evidence is recorded under the source lease without a user actor.
    recordTransitionAuditEvent: () => undefined,
  });
};

/** A passing same-surface canary proves the preceding failure was isolated to this row. */
export const recordReconciliationCanaryProofTx = async ({
  tx,
  sourceId,
  identityKey,
  part,
  now,
  partProbeRevision,
}: {
  tx: Transaction;
  sourceId: SafeId<"caseLawSource">;
  identityKey: string;
  part: CanaryPublisherPart;
  now: Date;
  partProbeRevision?: string | undefined;
}): Promise<
  Parameters<typeof reportReconciliationItemTerminal>[0] | undefined
> => {
  const item = await lockCaseLawReconciliationItem({
    tx,
    items: caseLawReconciliationItems,
    sourceId,
    identityKey,
    currentHashPrefix: null,
  });
  if (
    item?.status !== RECONCILIATION_ITEM_STATUS.PARKED ||
    item.lastError === null
  ) {
    return undefined;
  }
  // A probe to the held address can release the surface, but only the
  // revision that held it can receive the probe's row-level evidence.
  if (
    partProbeRevision !== undefined &&
    item.payloadHash !== partProbeRevision
  ) {
    return undefined;
  }
  const proof = provenPartFailures.get(item.lastError);
  if (
    item.lastError !== RECONCILIATION_PART_RETRY.HELD &&
    proof?.part !== part
  ) {
    return undefined;
  }
  const cycles = (proof?.cycles ?? 0) + 1;
  const attempt =
    cycles + item.attempts < UNAVAILABLE_CYCLES_BEFORE_MARKING
      ? undefined
      : planParkedAttempt({
          previous: item,
          errorTag: RECONCILIATION_PART_RETRY.PENDING,
          retryKind: "pending-part",
          isolatedPart: part,
          now,
        });
  await writeReconciliationPartEvidence(tx, {
    sourceId,
    identityKey,
    lastError: attempt?.lastError ?? provenPartFailureTag(part, cycles),
    attempts: attempt?.attempts,
    terminal: attempt?.becameTerminal === true,
    nextAttemptAt:
      item.waitingOnPartHold !== null && attempt?.becameTerminal !== true
        ? now
        : attempt?.nextAttemptAt,
    waitingOnPartHold: item.waitingOnPartHold === null ? undefined : null,
  });
  return attempt?.becameTerminal === true
    ? {
        sourceId,
        slice: item.slice,
        identityKey,
        attempts: attempt.attempts,
        errorTag: attempt.lastError,
      }
    : undefined;
};

type ParkedRevision = Pick<
  NonNullable<Awaited<ReturnType<typeof lockCaseLawReconciliationItem>>>,
  | "attempts"
  | "status"
  | "lastError"
  | "revivalCount"
  | "payloadHash"
  | "payload"
  | "listingObservedAt"
>;

const planReconciliationPark = (
  existing: ParkedRevision | undefined,
  {
    payload,
    revisionOf,
    revisionCompatibility,
    errorTag,
    retryKind,
    isolatedPart,
    unsettledPart,
    waitingOnPartHold,
    freshListing,
    listingObservedAt,
    now,
  }: ParkReconciliationItemInput,
  payloadHash: string,
) => {
  const sameRevision =
    existing === undefined ||
    matchesReconciliationRevision(
      { revisionOf, revisionCompatibility },
      existing,
      { payload, hash: payloadHash },
    );
  if (
    !sameRevision &&
    !mayReplaceParkedRevision({
      current: existing.listingObservedAt,
      observed: listingObservedAt,
      freshListing,
    })
  ) {
    return { outcome: "revision-mismatch" as const };
  }
  const previous = sameRevision ? existing : undefined;
  const previousTerminal =
    existing?.status === RECONCILIATION_ITEM_STATUS.TERMINAL;
  const revivalCapped =
    previousTerminal && existing.revivalCount >= RECONCILIATION_MAX_REVIVALS;
  // A terminal revision stays settled, and the crawl does not spend the
  // retry worker's remaining attempts on the same listing again.
  if (
    existing !== undefined &&
    (revivalCapped ||
      (sameRevision &&
        (previousTerminal ||
          (freshListing &&
            waitingOnPartHold === undefined &&
            existing.lastError !== RECONCILIATION_PART_RETRY.HELD &&
            isActiveReconciliationPartRetry(existing.lastError)))))
  ) {
    return {
      outcome: "recorded" as const,
      status: existing.status,
      attempts: existing.attempts,
      becameTerminal: false,
    };
  }
  const revived = previousTerminal && !sameRevision;
  const { status, attempts, nextAttemptAt, lastError, becameTerminal } =
    planParkedAttempt({
      previous,
      errorTag,
      retryKind,
      isolatedPart,
      unsettledPart,
      waitingOnPartHold,
      now,
    });

  return {
    outcome: "write" as const,
    sameRevision,
    revived,
    status,
    attempts,
    nextAttemptAt,
    lastError,
    becameTerminal,
  };
};

const resolveBrakeColumnsUpdate = (
  parserBrake: ParserBrakeState | null | undefined,
  sameRevision: boolean,
) => {
  if (parserBrake !== undefined) {
    return {
      parserBrakeReason: parserBrake?.reason ?? null,
      parserBrakeAttempts: parserBrake?.attempts ?? null,
      parserBrakeVersion: parserBrake?.version ?? null,
      parserBrakeSha256: parserBrake?.sha256 ?? null,
    };
  }
  if (!sameRevision) {
    return {
      parserBrakeReason: null,
      parserBrakeAttempts: null,
      parserBrakeVersion: null,
      parserBrakeSha256: null,
    };
  }
  return {};
};

const resolveFinishBrakePatch = (
  outcome: FinishParserBrakeOutcome,
  previous: ParserBrakeState | null,
  sha256: string,
  parserVersion: string,
) => {
  if (outcome.type === "succeeded") {
    // In a multi-file decision (e.g. cz-uohs), file A succeeding must NOT wipe
    // a prior brake state recorded for a different file B of the same parser
    // version, otherwise file B would reset to attempt 1 on every tick.
    if (
      previous !== null &&
      previous.version === parserVersion &&
      previous.sha256 !== sha256
    ) {
      return {
        parserBrakeReason: previous.reason,
        parserBrakeAttempts: previous.attempts,
        parserBrakeVersion: previous.version,
        parserBrakeSha256: previous.sha256,
      };
    }
    return {
      parserBrakeReason: null,
      parserBrakeAttempts: null,
      parserBrakeVersion: null,
      parserBrakeSha256: null,
    };
  }
  if (outcome.type === "rollback") {
    return {
      parserBrakeReason: previous?.reason ?? null,
      parserBrakeAttempts: previous?.attempts ?? null,
      parserBrakeVersion: previous?.version ?? null,
      parserBrakeSha256: previous?.sha256 ?? null,
    };
  }
  return { parserBrakeReason: outcome.reason };
};

/**
 * Record one failed attempt with durable capped backoff. Failure count alone
 * cannot retire a listed document; only the explicit retirement path can.
 *
 * The schedule is applied in TypeScript and written as a literal, rather than
 * recomputed in SQL: a second copy of the backoff in the statement would be
 * free to drift from the one the tests pin. The read-modify-write is safe
 * because the reconciliation loop holds the source's ingestion lease, so this
 * source has exactly one writer.
 */
export const parkReconciliationItem = async (
  scopedDb: ScopedDb,
  input: ParkReconciliationItemInput,
): Promise<ParkReconciliationItemResult> => {
  const {
    sourceId,
    leaseToken,
    slice,
    identityKey,
    payload,
    revisionOf,
    revisionCompatibility,
    waitingOnPartHold,
    now,
    listingObservedAt,
  } = input;
  const payloadHash = reconciliationRevisionFingerprint(
    { revisionOf, revisionCompatibility },
    payload,
  );
  const result = await scopedDb(async (tx) => {
    if (!(await hasReconciliationLease(tx, { sourceId, leaseToken }))) {
      return { outcome: "lease-lost" as const };
    }
    const existing = await lockCaseLawReconciliationItem({
      tx,
      items: caseLawReconciliationItems,
      sourceId,
      identityKey,
      currentHashPrefix:
        revisionCompatibility === undefined
          ? null
          : RECONCILIATION_REVISION_PREFIX,
    });

    const plan = planReconciliationPark(existing, input, payloadHash);
    if (plan.outcome !== "write") {
      return plan;
    }
    const {
      sameRevision,
      revived,
      status,
      attempts,
      nextAttemptAt,
      lastError,
      becameTerminal,
    } = plan;
    const brakeUpdate = resolveBrakeColumnsUpdate(
      input.parserBrake,
      sameRevision,
    );

    const write = replayWrite(caseLawReconciliationItems, {
      // A later listing may place the same decision in another slice;
      // the row follows the listing rather than pinning the first one.
      slice,
      payload,
      payloadHash,
      revivalCount: revived ? (existing?.revivalCount ?? 0) + 1 : undefined,
      status,
      attempts,
      nextAttemptAt,
      waitingOnPartHold: waitingOnPartHold ?? null,
      ...brakeUpdate,
      lastError,
      lastAttemptAt: now,
      listingObservedAt:
        listingObservedAt === undefined
          ? undefined
          : sql`greatest(${caseLawReconciliationItems.listingObservedAt}, ${listingObservedAt}::timestamptz)`,
    });
    // audit: skip — ingestion bookkeeping for public source data
    const written = await tx
      .insert(caseLawReconciliationItems)
      .values({
        id: createSafeId<"caseLawReconciliationItem">(),
        sourceId,
        slice,
        identityKey,
        payload,
        payloadHash,
        status,
        attempts,
        nextAttemptAt,
        waitingOnPartHold: waitingOnPartHold ?? null,
        parserBrakeReason: input.parserBrake?.reason ?? null,
        parserBrakeAttempts: input.parserBrake?.attempts ?? null,
        parserBrakeVersion: input.parserBrake?.version ?? null,
        parserBrakeSha256: input.parserBrake?.sha256 ?? null,
        lastError,
        lastAttemptAt: now,
        listingObservedAt,
      })
      .onConflictDoUpdate({
        target: [
          caseLawReconciliationItems.sourceId,
          caseLawReconciliationItems.identityKey,
        ],
        setWhere:
          and(
            write.setWhere,
            sql`${caseLawReconciliationItems.payloadHash} IS NOT DISTINCT FROM ${existing?.payloadHash ?? null}`,
          ) ?? panic("Expected the locked reconciliation revision predicate"),
        set: write.set,
      })
      .returning({ id: caseLawReconciliationItems.id });
    if (written.length === 0) {
      return { outcome: "revision-mismatch" as const };
    }

    return {
      outcome: "recorded" as const,
      status,
      attempts,
      becameTerminal,
    };
  });

  if (result.outcome !== "recorded") {
    return result;
  }

  if (result.becameTerminal) {
    reportReconciliationItemTerminal({
      sourceId,
      slice,
      identityKey,
      attempts: result.attempts,
      errorTag: RECONCILIATION_PART_RETRY.EXHAUSTED,
    });
  }
  return {
    outcome: "recorded",
    status: result.status,
    attempts: result.attempts,
  };
};

export type RetireReconciliationItemInput = ReconciliationLease &
  ReconciliationRevision & {
    slice: string;
    identityKey: string;
    payload: unknown;
    // A row no key can name, or one the adapter excludes by a stated rule;
    // neither changes on retry.
    errorTag: UnkeyableErrorTag | ListingExclusionErrorTag;
    now: Date;
    listingObservedAt?: Date | undefined;
  };

type ParkReconciliationPageInput = ReconciliationLease &
  ReconciliationRevision & {
    parts: readonly Pick<
      ParkReconciliationItemInput,
      | "identityKey"
      | "slice"
      | "payload"
      | "retryKind"
      | "isolatedPart"
      | "waitingOnPartHold"
    >[];
    now: Date;
  };

type ParkedPageWrite = ParkedRevision & {
  id: SafeId<"caseLawReconciliationItem">;
  identityKey: string;
  slice: string;
  nextAttemptAt: Date | null;
  waitingOnPartHold: string | null;
  becameTerminal: boolean;
};

const writeParkedReconciliationPage = async (
  tx: Transaction,
  { sourceId, now }: ParkReconciliationPageInput,
  rows: readonly ParkedPageWrite[],
) => {
  const table = caseLawReconciliationItems;
  const write = replayRawWrite({
    table,
    values: {
      slice: sql`excluded.slice`,
      payload: sql`excluded.payload`,
      payloadHash: sql`excluded.payload_hash`,
      status: sql`excluded.status`,
      revivalCount: sql`excluded.revival_count`,
      attempts: sql`excluded.attempts`,
      nextAttemptAt: sql`excluded.next_attempt_at`,
      waitingOnPartHold: sql`excluded.waiting_on_part_hold`,
      lastError: sql`excluded.last_error`,
      lastAttemptAt: now,
      listingObservedAt: sql`greatest(${table.listingObservedAt}, excluded.listing_observed_at)`,
    },
    // The source lease and the locked rows fence this complete page write.
    predicate: sql`true`,
    operation: {
      kind: "upsert",
      columns: [
        table.id,
        table.sourceId,
        table.identityKey,
        table.slice,
        table.payload,
        table.payloadHash,
        table.status,
        table.revivalCount,
        table.attempts,
        table.nextAttemptAt,
        table.waitingOnPartHold,
        table.lastError,
        table.lastAttemptAt,
        table.listingObservedAt,
      ],
      source: sql`SELECT id, ${sourceId}::uuid, "identityKey", slice, payload, "payloadHash", status, "revivalCount",
        attempts, "nextAttemptAt", "waitingOnPartHold", "lastError", ${now}::timestamptz, "listingObservedAt"
        FROM jsonb_to_recordset(${JSON.stringify(rows)}::text::jsonb) AS page(
          id uuid, "identityKey" text, slice text, payload jsonb, "payloadHash" text,
          status text, "revivalCount" integer, attempts integer, "nextAttemptAt" timestamptz,
          "waitingOnPartHold" text, "lastError" text, "listingObservedAt" timestamptz
        )`,
      target: [table.sourceId, table.identityKey],
    },
    result: { kind: "rows", columns: sql`1` },
  });
  const writtenItems = executedRows(
    await write.execute({ kind: "drizzle", connection: tx }),
  ).length;
  await recordSystemAudit(tx, "system:case-law-reconciliation-listing-write", {
    subject: createSafeId<"systemScriptRun">(),
    counts: { writtenItems },
  });
};

const planParkedReconciliationPage = (
  { parts, now, ...reconciliation }: ParkReconciliationPageInput,
  locked: ReadonlyMap<
    string,
    ParkedRevision & { id: SafeId<"caseLawReconciliationItem"> }
  >,
) => {
  const writes = new Map<string, ParkedPageWrite>();
  for (const part of parts) {
    const existing =
      writes.get(part.identityKey) ?? locked.get(part.identityKey);
    const payloadHash = reconciliationRevisionFingerprint(
      reconciliation,
      part.payload,
    );
    const plan = planReconciliationPark(
      existing,
      {
        ...reconciliation,
        ...part,
        errorTag: RECONCILIATION_PART_RETRY.PENDING,
        freshListing: true,
        now,
        listingObservedAt: now,
      },
      payloadHash,
    );
    if (plan.outcome !== "write") {
      continue;
    }
    writes.set(part.identityKey, {
      id: existing?.id ?? createSafeId<"caseLawReconciliationItem">(),
      identityKey: part.identityKey,
      slice: part.slice,
      payload: part.payload,
      payloadHash,
      status: plan.status,
      revivalCount: (existing?.revivalCount ?? 0) + (plan.revived ? 1 : 0),
      attempts: plan.attempts,
      nextAttemptAt: plan.nextAttemptAt,
      waitingOnPartHold: part.waitingOnPartHold ?? null,
      lastError: plan.lastError,
      listingObservedAt: new Date(
        Math.max(
          now.getTime(),
          existing?.listingObservedAt?.getTime() ?? now.getTime(),
        ),
      ),
      becameTerminal: plan.becameTerminal,
    });
  }
  return [...writes.values()];
};

/** Lock and persist a crawl page's retry marks in one fenced transaction. */
export const parkReconciliationPage = async (
  scopedDb: ScopedDb,
  input: ParkReconciliationPageInput,
): Promise<boolean> => {
  const { sourceId, parts, revisionCompatibility } = input;
  if (parts.length === 0) {
    return true;
  }
  const incoming = new Map(parts.map((part) => [part.identityKey, part]));
  const writes = await scopedDb(async (tx) => {
    if (!(await hasReconciliationLease(tx, input))) {
      return null;
    }
    const locked = await lockCaseLawReconciliationListings({
      tx,
      items: caseLawReconciliationItems,
      sourceId,
      incoming: [...incoming.values()],
      currentHashPrefix:
        revisionCompatibility === undefined
          ? null
          : RECONCILIATION_REVISION_PREFIX,
    });
    const rows = planParkedReconciliationPage(
      input,
      new Map(locked.map((row) => [row.identityKey, row])),
    );
    if (rows.length !== 0) {
      await writeParkedReconciliationPage(tx, input, rows);
    }
    return rows;
  });
  if (writes === null) {
    return false;
  }
  for (const { becameTerminal, identityKey, slice, attempts } of writes) {
    if (becameTerminal) {
      reportReconciliationItemTerminal({
        sourceId,
        identityKey,
        slice,
        attempts,
        errorTag: RECONCILIATION_PART_RETRY.EXHAUSTED,
      });
    }
  }
  return true;
};

/**
 * Retire an item immediately, without serving the retry schedule.
 *
 * For the failure a retry cannot change: the publisher lists something the
 * adapter can never key, or a record the adapter excludes by a stated rule,
 * so every future attempt reaches the same answer. Parking it would spend
 * five delays proving that. The row keeps the payload and the reason, so a
 * changed rule replays it.
 */
export const retireReconciliationItem = async (
  scopedDb: ScopedDb,
  {
    slice,
    identityKey,
    payload,
    errorTag,
    ...page
  }: RetireReconciliationItemInput,
): Promise<ReconciliationMutationOutcome> => {
  // A page of one: the page write is the one owner of a retired row.
  const retired = await retireReconciliationItems(scopedDb, {
    ...page,
    items: [{ slice, identityKey, payload, errorTag }],
  });
  return retired.outcome === "recorded" &&
    !retired.superseded.includes(identityKey)
    ? { outcome: "recorded" }
    : { outcome: "superseded" };
};

type RetiredItem = Pick<
  RetireReconciliationItemInput,
  "slice" | "identityKey" | "payload" | "errorTag"
>;

export type RetireReconciliationItemsInput = ReconciliationLease &
  ReconciliationRevision &
  Pick<RetireReconciliationItemInput, "now" | "listingObservedAt"> & {
    items: readonly RetiredItem[];
  };

/**
 * `superseded` alone: the source lease was lost and nothing was written.
 * Otherwise the identities a newer listing revision already tracks, which
 * were left as they are.
 */
export type RetireReconciliationItemsOutcome =
  | { outcome: "superseded" }
  | { outcome: "recorded"; superseded: readonly string[] };

type RetiredItemWrite = RetiredItem & {
  id: SafeId<"caseLawReconciliationItem">;
  payloadHash: string;
  attempts: number;
};

/**
 * Which items to retire, given their locked rows: an item a newer revision
 * tracks is superseded, one already retired is left, the rest are written.
 */
const planRetiredReconciliationItems = (
  revision: ReconciliationRevision,
  items: readonly RetiredItem[],
  locked: ReadonlyMap<
    string,
    Awaited<ReturnType<typeof lockCaseLawReconciliationListings>>[number]
  >,
) => {
  const writes = new Map<string, RetiredItemWrite>();
  const superseded: string[] = [];
  for (const item of items) {
    const existing = locked.get(item.identityKey);
    const payloadHash = reconciliationRevisionFingerprint(
      revision,
      item.payload,
    );
    if (
      existing !== undefined &&
      !matchesReconciliationRevision(revision, existing, {
        payload: item.payload,
        hash: payloadHash,
      })
    ) {
      superseded.push(item.identityKey);
      continue;
    }
    if (
      existing?.status === RECONCILIATION_ITEM_STATUS.TERMINAL ||
      writes.has(item.identityKey)
    ) {
      continue;
    }
    writes.set(item.identityKey, {
      ...item,
      id: existing?.id ?? createSafeId<"caseLawReconciliationItem">(),
      payloadHash,
      attempts: (existing?.attempts ?? 0) + 1,
    });
  }
  return { writes: [...writes.values()], superseded };
};

const writeRetiredReconciliationItems = async (
  tx: Transaction,
  {
    sourceId,
    now,
    listingObservedAt,
  }: Pick<
    RetireReconciliationItemsInput,
    "sourceId" | "now" | "listingObservedAt"
  >,
  rows: readonly RetiredItemWrite[],
): Promise<ReadonlySet<string>> => {
  const table = caseLawReconciliationItems;
  const write = replayRawWrite({
    table,
    values: {
      slice: sql`excluded.slice`,
      payload: sql`excluded.payload`,
      payloadHash: sql`excluded.payload_hash`,
      status: sql`excluded.status`,
      attempts: sql`excluded.attempts`,
      nextAttemptAt: null,
      lastError: sql`excluded.last_error`,
      lastAttemptAt: now,
      listingObservedAt: sql`greatest(${table.listingObservedAt}, excluded.listing_observed_at)`,
    },
    // The rows the page found are locked, so only a row inserted since the
    // lock can differ: it carries another id, and is left as it is.
    predicate: sql`${table.id} = excluded.id`,
    result: { kind: "rows", columns: sql`${table.identityKey}` },
    operation: {
      kind: "upsert",
      columns: [
        table.id,
        table.sourceId,
        table.identityKey,
        table.slice,
        table.payload,
        table.payloadHash,
        table.status,
        table.attempts,
        table.nextAttemptAt,
        table.lastError,
        table.lastAttemptAt,
        table.listingObservedAt,
      ],
      source: sql`SELECT id, ${sourceId}::uuid, "identityKey", slice, payload, "payloadHash",
        ${RECONCILIATION_ITEM_STATUS.TERMINAL}::text, attempts, NULL::timestamptz, "errorTag",
        ${now}::timestamptz, ${listingObservedAt ?? null}::timestamptz
        FROM jsonb_to_recordset(${JSON.stringify(rows)}::text::jsonb) AS page(
          id uuid, "identityKey" text, slice text, payload jsonb, "payloadHash" text,
          attempts integer, "errorTag" text
        )`,
      target: [table.sourceId, table.identityKey],
    },
  });
  // audit: skip — ingestion bookkeeping for public source data
  const written = executedRows(
    await write.execute({ kind: "drizzle", connection: tx }),
  ).map((row) =>
    isRecord(row) && typeof row["identity_key"] === "string"
      ? row["identity_key"]
      : panic("Expected a retired reconciliation identity"),
  );
  return new Set(written);
};

/**
 * Retire a page's items in one fenced transaction: one lease check, one lock
 * of every row they name, one write. See {@link retireReconciliationItem}.
 */
export const retireReconciliationItems = async (
  scopedDb: ScopedDb,
  input: RetireReconciliationItemsInput,
): Promise<RetireReconciliationItemsOutcome> => {
  const { sourceId, items, revisionOf, revisionCompatibility } = input;
  const planned = await scopedDb(async (tx) => {
    if (!(await hasReconciliationLease(tx, input))) {
      return null;
    }
    if (items.length === 0) {
      return { writes: [], superseded: [] };
    }
    const locked = await lockCaseLawReconciliationListings({
      tx,
      items: caseLawReconciliationItems,
      sourceId,
      incoming: items.map(({ identityKey, payload }) => ({
        identityKey,
        payload,
      })),
      currentHashPrefix:
        revisionCompatibility === undefined
          ? null
          : RECONCILIATION_REVISION_PREFIX,
    });
    const plan = planRetiredReconciliationItems(
      { revisionOf, revisionCompatibility },
      items,
      new Map(locked.map((row) => [row.identityKey, row])),
    );
    if (plan.writes.length === 0) {
      return plan;
    }
    const written = await writeRetiredReconciliationItems(
      tx,
      input,
      plan.writes,
    );
    // A row another writer inserted after the lock is its own: superseded.
    return {
      writes: plan.writes.filter(({ identityKey }) => written.has(identityKey)),
      superseded: [
        ...plan.superseded,
        ...plan.writes
          .filter(({ identityKey }) => !written.has(identityKey))
          .map(({ identityKey }) => identityKey),
      ],
    };
  });
  if (planned === null) {
    return { outcome: "superseded" };
  }
  for (const { slice, identityKey, attempts, errorTag } of planned.writes) {
    reportReconciliationItemTerminal({
      sourceId,
      slice,
      identityKey,
      attempts,
      errorTag,
    });
  }
  return { outcome: "recorded", superseded: planned.superseded };
};

export type ResolveReconciliationItemInput = ReconciliationLease & {
  identityKey: string;
  payload: unknown;
};

/**
 * One owed-item batch: payload bytes first, then rows. Each batch is its own
 * transaction, so no transaction carries a whole listing's payload.
 */
export type OwedBatchLimits = { bytes: number; rows: number };

export const OWED_BATCH_LIMITS: OwedBatchLimits = {
  bytes: 8 * 1024 * 1024,
  rows: 500,
};

/**
 * Split owed items into batches in listing order. A batch closes before the
 * item that would carry it past the byte bound, or at the row bound; an item
 * larger than the byte bound is a batch of its own.
 */
export const owedReconciliationBatches = <T extends { payload: unknown }>(
  items: readonly T[],
  limits: OwedBatchLimits,
): T[][] => {
  const batches: T[][] = [];
  let batch: T[] = [];
  let bytes = 0;
  for (const item of items) {
    const size = Buffer.byteLength(JSON.stringify(item.payload));
    if (
      batch.length > 0 &&
      (bytes + size > limits.bytes || batch.length >= limits.rows)
    ) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(item);
    bytes += size;
  }
  if (batch.length > 0) {
    batches.push(batch);
  }
  return batches;
};

type RecordOwedReconciliationItemsInput = Pick<
  SourceReconciliation,
  "revisionOf" | "revisionCompatibility"
> & {
  sourceId: SafeId<"caseLawSource">;
  slice: string;
  items: readonly { identityKey: string; payload: unknown }[];
  now: Date;
  listingObservedAt: Date;
};

/**
 * Write one batch of what a proven listing named and nothing holds yet as
 * owed: due at once, with no attempt spent. Insert-only: an identity that
 * already has a row, in any status, keeps it. An owed row is true by itself
 * once the listing is proven, so each batch commits on its own.
 */
export const recordOwedReconciliationItems = async (
  tx: Pick<Transaction, "insert">,
  {
    sourceId,
    slice,
    items,
    now,
    listingObservedAt,
    ...revision
  }: RecordOwedReconciliationItemsInput,
): Promise<number> => {
  const [first, ...rest] = items.map(({ identityKey, payload }) => ({
    id: createSafeId<"caseLawReconciliationItem">(),
    sourceId,
    slice,
    identityKey,
    payload,
    payloadHash: reconciliationRevisionFingerprint(revision, payload),
    status: RECONCILIATION_ITEM_STATUS.OWED,
    attempts: 0,
    nextAttemptAt: now,
    listingObservedAt,
  }));
  if (first === undefined) {
    return 0;
  }
  const inserted = await tx
    .insert(caseLawReconciliationItems)
    .values([first, ...rest])
    .onConflictDoNothing({
      target: [
        caseLawReconciliationItems.sourceId,
        caseLawReconciliationItems.identityKey,
      ],
    })
    .returning({ id: caseLawReconciliationItems.id });
  await recordSystemAudit(tx, "system:case-law-reconciliation-listing-write", {
    subject: createSafeId<"systemScriptRun">(),
    counts: { writtenItems: inserted.length },
  });
  return inserted.length;
};

/**
 * Identities per settlement read: one bound parameter each, well inside the
 * protocol's 65,535. A listing within the walk's page ceiling fits one read.
 */
const SETTLEMENT_READ_KEYS = 30_000;

/**
 * Whether any of these listed identities has no item row: the settlement's
 * read. Probes the unique (source, identity) index once per identity and
 * stops at the first that is missing.
 */
export const hasUntrackedListedItem = async (
  tx: Pick<Transaction, "execute">,
  {
    sourceId,
    identityKeys,
  }: { sourceId: SafeId<"caseLawSource">; identityKeys: readonly string[] },
): Promise<boolean> => {
  for (const keys of chunkItems(identityKeys, SETTLEMENT_READ_KEYS)) {
    // One read unless a listing passes the bound above.
    const result = await tx.execute(sql`
      SELECT EXISTS (
        SELECT 1
        FROM unnest(ARRAY[${sql.join(
          keys.map((key) => sql`${key}`),
          sql`, `,
        )}]::text[]) AS listed(identity_key)
        WHERE NOT EXISTS (
          SELECT 1
          FROM ${caseLawReconciliationItems} AS item
          WHERE item.source_id = ${sourceId}
            AND item.identity_key = listed.identity_key
        )
      ) AS missing
    `);
    const row = executedRows(result).at(0);
    if (!isRecord(row) || typeof row["missing"] !== "boolean") {
      return panic("The settlement read returned no verdict");
    }
    if (row["missing"]) {
      return true;
    }
  }
  return false;
};

/** Only the listing revision actually consumed may leave the retry ledger. */
export const resolveReconciliationItem = async (
  scopedDb: ScopedDb,
  {
    sourceId,
    leaseToken,
    identityKey,
    payload,
  }: ResolveReconciliationItemInput,
): Promise<ReconciliationMutationOutcome> =>
  await scopedDb(async (tx) => {
    if (!(await hasReconciliationLease(tx, { sourceId, leaseToken }))) {
      return { outcome: "superseded" as const };
    }
    // audit: skip — ingestion bookkeeping for public source data
    const removed = await tx
      .delete(caseLawReconciliationItems)
      .where(
        and(
          eq(caseLawReconciliationItems.sourceId, sourceId),
          eq(caseLawReconciliationItems.identityKey, identityKey),
          sql`${caseLawReconciliationItems.payload} = ${JSON.stringify(payload)}::text::jsonb`,
        ),
      )
      .returning({ id: caseLawReconciliationItems.id });
    return { outcome: removed.length === 0 ? "superseded" : "recorded" };
  });

type ResolveReconciliationItemsInput = ReconciliationLease & {
  items: readonly Pick<
    ParkedReconciliationItem,
    "identityKey" | "payloadHash"
  >[];
};

/** Resolve a bounded batch of held listings without a transaction per identity. */
export const resolveReconciliationItems = async (
  scopedDb: ScopedDb,
  { sourceId, leaseToken, items }: ResolveReconciliationItemsInput,
): Promise<ReconciliationMutationOutcome> => {
  for (const page of chunkItems(items, LISTING_REVISION_BATCH_SIZE)) {
    const result = await scopedDb(async (tx) => {
      if (!(await hasReconciliationLease(tx, { sourceId, leaseToken }))) {
        return { outcome: "superseded" as const };
      }
      const identities = page.map(({ identityKey, payloadHash }) => ({
        identityKey,
        payloadHash,
      }));
      // audit: skip — ingestion bookkeeping for public source data
      const removed = executedRows(
        await tx.execute(sql`
        DELETE FROM ${caseLawReconciliationItems} AS tracked
        USING jsonb_to_recordset(${JSON.stringify(identities)}::text::jsonb)
          AS incoming("identityKey" text, "payloadHash" text)
        WHERE tracked.source_id = ${sourceId}
          AND tracked.identity_key = incoming."identityKey"
          AND tracked.payload_hash IS NOT DISTINCT FROM incoming."payloadHash"
        RETURNING tracked.id
      `),
      );
      if (removed.length !== page.length) {
        logger.warn("case_law.reconciliation.batch_resolution_mismatch", {
          sourceId,
          expected: page.length,
          removed: removed.length,
        });
        return { outcome: "superseded" as const };
      }
      return { outcome: "recorded" as const };
    });
    if (result.outcome === "superseded") {
      return result;
    }
  }
  return { outcome: "recorded" };
};

type DeferParkedSliceRetriesInput = ReconciliationLease & {
  slice: string;
  retryAt: Date;
  runningParserVersion?: string | undefined;
};

const parserBrakeReasonThresholdMetSql = (): SQLWrapper => {
  const branches = PARSER_BRAKE_REASONS.map(
    (reason) =>
      sql`(${caseLawReconciliationItems.parserBrakeReason} = ${reason} AND ${caseLawReconciliationItems.parserBrakeAttempts} >= ${PARSER_BRAKE_THRESHOLDS[reason]})`,
  );
  return sql`(${sql.join(branches, sql` OR `)})`;
};

/**
 * Shared predicate for rows currently held back by the DOCX parser brake.
 * A row is held only while its stored version matches the running parser
 * version AND its brake attempt count reached `PARSER_BRAKE_THRESHOLDS[reason]`.
 * A version bump or limit raise wakes held rows automatically without a bulk
 * write or revival count.
 */
export const isHeldByParserBrake = (
  runningParserVersion: string = DOCX_PARSER_BRAKE_VERSION,
) =>
  and(
    eq(caseLawReconciliationItems.parserBrakeVersion, runningParserVersion),
    parserBrakeReasonThresholdMetSql(),
  ) ?? panic("Expected parser brake held predicate");

/** Shared predicate for every reader of due or owed reconciliation items. */
export const notHeldByParserBrake = (
  runningParserVersion: string = DOCX_PARSER_BRAKE_VERSION,
) => sql`NOT COALESCE(${isHeldByParserBrake(runningParserVersion)}, FALSE)`;

/** One failed listing affects every queued retry for that slice, across batches. */
export const deferParkedSliceRetries = async (
  scopedDb: ScopedDb,
  {
    sourceId,
    leaseToken,
    slice,
    retryAt,
    runningParserVersion,
  }: DeferParkedSliceRetriesInput,
): Promise<void> => {
  await scopedDb(async (tx) => {
    if (!(await hasReconciliationLease(tx, { sourceId, leaseToken }))) {
      return;
    }
    const plan = replayWrite(caseLawReconciliationItems, {
      nextAttemptAt: retryAt,
    });
    const deferred = tx.$with("deferred").as(
      tx
        .update(caseLawReconciliationItems)
        .set(plan.set)
        .where(
          and(
            plan.setWhere,
            eq(caseLawReconciliationItems.sourceId, sourceId),
            eq(caseLawReconciliationItems.slice, slice),
            isNull(caseLawReconciliationItems.waitingOnPartHold),
            notHeldByParserBrake(runningParserVersion),
            // Owed items wait too: they stay owed, with no attempt spent.
            inArray(caseLawReconciliationItems.status, [
              ...RECONCILIATION_OPEN_ITEM_STATUSES,
            ]),
            // The new deadline comes from the retry clock, so milliseconds are exact.
            lt(
              caseLawReconciliationItems.nextAttemptAt,
              pgTimestampCursorBoundary({
                type: "pgTimestampCursor",
                value: retryAt.toISOString(),
                precision: "milliseconds",
              }),
            ),
          ),
        )
        .returning({ id: caseLawReconciliationItems.id }),
    );
    const rows = await tx
      .with(deferred)
      .select({ deferredItems: count() })
      .from(deferred);
    await recordSystemAudit(tx, "system:case-law-parked-retry-deferral", {
      subject: createSafeId<"systemScriptRun">(),
      counts: rows.at(0) ?? panic("Parked retry audit count is missing"),
    });
  });
};

export type SelectDueReconciliationItemsInput = {
  sourceId: SafeId<"caseLawSource">;
  now: Date;
  limit: number;
  /** A slice whose items may not be fetched now; they stay due. */
  exceptSlice?: string | undefined;
  heldSlices?: readonly string[] | undefined;
  onlySlice?: string | undefined;
  publicationOnly?: boolean | undefined;
  runningParserVersion?: string | undefined;
};

// A waiter is already due by timestamp. The source's exact hold owns its
// eligibility, so releasing that hold wakes the queue without a bulk write.
const notWaitingOnActivePartHold = (sourceId: SafeId<"caseLawSource">) => {
  const marker = sql`(${caseLawSources.config} -> ${ORDERED_DOCUMENT_HOLD_KEY}::text)`;
  const activeKey = sql`(
    select coalesce(
      ${marker} ->> 'partWaitKey',
      concat(coalesce(${marker} ->> 'origin', 'crawl'), '|',
        ${marker} ->> 'canaryPart', '|', ${marker} ->> 'documentId')
    )
    from ${caseLawSources}
    where ${caseLawSources.id} = ${sourceId} and ${marker} ->> 'canaryPart' is not null
  )`;
  return or(
    isNull(caseLawReconciliationItems.waitingOnPartHold),
    sql`${caseLawReconciliationItems.waitingOnPartHold} is distinct from ${activeKey}`,
  );
};

/** Owed and parked items whose next attempt has come due, oldest due first. */
export const selectDueReconciliationItems = async (
  scopedDb: ScopedDb,
  {
    sourceId,
    now,
    limit,
    exceptSlice,
    heldSlices,
    onlySlice,
    publicationOnly,
    runningParserVersion,
  }: SelectDueReconciliationItemsInput,
): Promise<ParkedReconciliationItem[]> =>
  await scopedDb(
    async (tx) =>
      await tx
        .select({
          id: caseLawReconciliationItems.id,
          slice: caseLawReconciliationItems.slice,
          identityKey: caseLawReconciliationItems.identityKey,
          payload: caseLawReconciliationItems.payload,
          payloadHash: caseLawReconciliationItems.payloadHash,
          attempts: caseLawReconciliationItems.attempts,
          lastError: caseLawReconciliationItems.lastError,
        })
        .from(caseLawReconciliationItems)
        .where(
          and(
            eq(caseLawReconciliationItems.sourceId, sourceId),
            publicationOnly
              ? like(
                  caseLawReconciliationItems.slice,
                  `${escapeLike(PUBLICATION_RANGE_PREFIX)}%`,
                )
              : undefined,
            inArray(caseLawReconciliationItems.status, [
              ...RECONCILIATION_OPEN_ITEM_STATUSES,
            ]),
            // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- both sides are millisecond-precision JS Dates this module wrote and reads; a retry due within a microsecond of the cutoff simply comes due on the next turn
            lte(caseLawReconciliationItems.nextAttemptAt, now),
            notWaitingOnActivePartHold(sourceId),
            notHeldByParserBrake(runningParserVersion),
            exceptSlice === undefined
              ? undefined
              : ne(caseLawReconciliationItems.slice, exceptSlice),
            heldSlices === undefined || heldSlices.length === 0
              ? undefined
              : notInArray(caseLawReconciliationItems.slice, [...heldSlices]),
            onlySlice === undefined
              ? undefined
              : eq(caseLawReconciliationItems.slice, onlySlice),
          ),
        )
        // Items due together, such as a listing's owed rows, go in the
        // order they were written: ids are time-ordered.
        .orderBy(
          caseLawReconciliationItems.nextAttemptAt,
          caseLawReconciliationItems.id,
        )
        .limit(limit),
  );

export type ReconciliationItemCounts = {
  owed: number;
  parked: number;
  terminal: number;
};

const emptyCounts = (): ReconciliationItemCounts => ({
  owed: 0,
  parked: 0,
  terminal: 0,
});

/** Per-status totals for one source. Bounded: one row per status. */
export const countReconciliationItems = async (
  scopedDb: ScopedDb,
  sourceId: SafeId<"caseLawSource">,
): Promise<ReconciliationItemCounts> => {
  const rows = await scopedDb(
    async (tx) =>
      await tx
        .select({
          status: caseLawReconciliationItems.status,
          total: count(),
        })
        .from(caseLawReconciliationItems)
        .where(eq(caseLawReconciliationItems.sourceId, sourceId))
        .groupBy(caseLawReconciliationItems.status)
        .limit(Object.keys(RECONCILIATION_ITEM_STATUS).length),
  );
  const counts = emptyCounts();
  for (const { status, total } of rows) {
    switch (status) {
      case RECONCILIATION_ITEM_STATUS.OWED:
        counts.owed = total;
        break;
      case RECONCILIATION_ITEM_STATUS.PARKED:
        counts.parked = total;
        break;
      case RECONCILIATION_ITEM_STATUS.TERMINAL:
        counts.terminal = total;
        break;
      default:
        break;
    }
  }
  return counts;
};

export type ParserBrakeReasonCensus = {
  readonly count: number;
  readonly oldestAt: Date | null;
};

/** Census of rows currently held by the parser brake, grouped by brake reason (never `last_error`), with oldest date per reason. */
export const countParserBrakeHeldByReason = async (
  scopedDb: ScopedDb,
  sourceId: SafeId<"caseLawSource">,
  runningParserVersion: string = DOCX_PARSER_BRAKE_VERSION,
): Promise<Partial<Record<ParserBrakeReason, ParserBrakeReasonCensus>>> => {
  const rows = await scopedDb(
    async (tx) =>
      await tx
        .select({
          reason: caseLawReconciliationItems.parserBrakeReason,
          total: count(),
          oldestAt: min(caseLawReconciliationItems.firstSeenAt),
        })
        .from(caseLawReconciliationItems)
        .where(
          and(
            eq(caseLawReconciliationItems.sourceId, sourceId),
            inArray(caseLawReconciliationItems.status, [
              ...RECONCILIATION_OPEN_ITEM_STATUSES,
            ]),
            isHeldByParserBrake(runningParserVersion),
          ),
        )
        .groupBy(caseLawReconciliationItems.parserBrakeReason),
  );
  return Object.fromEntries(
    rows
      .filter(
        (
          row,
        ): row is {
          reason: ParserBrakeReason;
          total: number;
          oldestAt: Date | null;
        } => row.reason !== null,
      )
      .map(({ reason, total, oldestAt }) => [
        reason,
        { count: total, oldestAt },
      ]),
  );
};

export type BeginParserBrakeAttemptResult =
  | { outcome: "lease-lost" }
  | { outcome: "untracked" }
  | {
      outcome: "recorded";
      attempts: number;
      previous: ParserBrakeState | null;
    };

const writeParserBrakeColumns = async (
  tx: Transaction,
  sourceId: SafeId<"caseLawSource">,
  identityKey: string,
  patch: {
    parserBrakeReason: ParserBrakeReason | null;
    parserBrakeAttempts?: number | null;
    parserBrakeVersion?: string | null;
    parserBrakeSha256?: string | null;
    lastAttemptAt?: Date;
  },
): Promise<void> => {
  const plan = replayWrite(caseLawReconciliationItems, {
    parserBrakeReason: patch.parserBrakeReason,
    parserBrakeAttempts: patch.parserBrakeAttempts,
    parserBrakeVersion: patch.parserBrakeVersion,
    parserBrakeSha256: patch.parserBrakeSha256,
    lastAttemptAt: patch.lastAttemptAt,
  });
  // audit: skip — ingestion bookkeeping for public source data
  await tx
    .update(caseLawReconciliationItems)
    .set(plan.set)
    .where(
      and(
        plan.setWhere,
        eq(caseLawReconciliationItems.sourceId, sourceId),
        eq(caseLawReconciliationItems.identityKey, identityKey),
      ),
    );
};

/**
 * Write-before-start for a DOCX parser call on a tracked reconciliation item.
 * Records `reason = 'started'` and increments `attempts` (resetting to 1 when
 * the parser version or file sha256 changed) BEFORE the worker runs, so a hard
 * process crash still counts toward the 3-crash parking threshold.
 */
export const beginReconciliationParserBrakeAttempt = async (
  scopedDb: ScopedDb,
  {
    sourceId,
    leaseToken,
    identityKey,
    parserVersion,
    sha256,
    now,
  }: {
    sourceId: SafeId<"caseLawSource">;
    leaseToken: SafeId<"caseLawSourceIngestionLease">;
    identityKey: string;
    parserVersion: string;
    sha256: string;
    now: Date;
  },
): Promise<BeginParserBrakeAttemptResult> =>
  await scopedDb(async (tx) => {
    if (!(await hasReconciliationLease(tx, { sourceId, leaseToken }))) {
      return { outcome: "lease-lost" as const };
    }
    const existing = await lockCaseLawReconciliationItem({
      tx,
      items: caseLawReconciliationItems,
      sourceId,
      identityKey,
      currentHashPrefix: null,
    });
    if (existing === undefined) {
      return { outcome: "untracked" as const };
    }
    const previous: ParserBrakeState | null =
      existing.parserBrakeReason !== null &&
      existing.parserBrakeAttempts !== null &&
      existing.parserBrakeVersion !== null &&
      existing.parserBrakeSha256 !== null
        ? {
            reason: existing.parserBrakeReason,
            attempts: existing.parserBrakeAttempts,
            version: existing.parserBrakeVersion,
            sha256: existing.parserBrakeSha256,
          }
        : null;
    const sameSubject =
      previous !== null &&
      previous.version === parserVersion &&
      previous.sha256 === sha256;
    const nextAttempts = sameSubject ? previous.attempts + 1 : 1;
    await writeParserBrakeColumns(tx, sourceId, identityKey, {
      parserBrakeReason: PARSER_BRAKE_REASON.STARTED,
      parserBrakeAttempts: nextAttempts,
      parserBrakeVersion: parserVersion,
      parserBrakeSha256: sha256,
      lastAttemptAt: now,
    });
    return { outcome: "recorded" as const, attempts: nextAttempts, previous };
  });

export type FinishParserBrakeOutcome =
  | { type: "succeeded" }
  | { type: "rollback" }
  | { type: "failed"; reason: TerminalParserBrakeReason };

/**
 * Finalize a write-before-start brake attempt on a tracked reconciliation item:
 * - `succeeded`: clears all four brake columns.
 * - `rollback` (busy / machine memory pressure / orderly shutdown): restores
 *   the exact previous brake state so transient unavailability never counts.
 * - `failed`: replaces `'started'` with the classified `docx-brake:*` reason.
 */
export const finishReconciliationParserBrakeAttempt = async (
  scopedDb: ScopedDb,
  {
    sourceId,
    leaseToken,
    identityKey,
    parserVersion,
    sha256,
    outcome,
    previous,
  }: {
    sourceId: SafeId<"caseLawSource">;
    leaseToken: SafeId<"caseLawSourceIngestionLease">;
    identityKey: string;
    parserVersion: string;
    sha256: string;
    outcome: FinishParserBrakeOutcome;
    previous: ParserBrakeState | null;
  },
): Promise<ReconciliationMutationOutcome> =>
  await scopedDb(async (tx) => {
    if (!(await hasReconciliationLease(tx, { sourceId, leaseToken }))) {
      return { outcome: "superseded" as const };
    }
    const patch = resolveFinishBrakePatch(
      outcome,
      previous,
      sha256,
      parserVersion,
    );
    await writeParserBrakeColumns(tx, sourceId, identityKey, patch);
    return { outcome: "recorded" as const };
  });

const LISTING_REVISION_BATCH_SIZE = 250;

const sliceBasisRank = (slice: string): number => {
  if (slice.startsWith(PUBLICATION_RANGE_PREFIX)) {
    return 2;
  }
  return slice.startsWith(RETIRED_ANNUAL_SLICE_PREFIX) ? 0 : 1;
};

const publicationMonthLength =
  PUBLICATION_RANGE_PREFIX.length + "YYYY-MM".length;
const publicationSliceDepth = (slice: string): number => {
  const suffix = slice.slice(publicationMonthLength);
  if (suffix === "-first" || suffix === "-last") {
    return 1;
  }
  return suffix === "" ? 0 : 2;
};

/** Prefer publication evidence and, within a month, the most specific proved range. */
const takesOverSlice = (candidate: string, owner: string): boolean => {
  const basis = sliceBasisRank(candidate) - sliceBasisRank(owner);
  if (basis !== 0) {
    return basis > 0;
  }
  if (
    candidate.startsWith(PUBLICATION_RANGE_PREFIX) &&
    candidate.slice(0, publicationMonthLength) ===
      owner.slice(0, publicationMonthLength)
  ) {
    const depth =
      publicationSliceDepth(candidate) - publicationSliceDepth(owner);
    if (depth !== 0) {
      return depth > 0;
    }
  }
  return candidate > owner;
};

type RefreshTrackedReconciliationItemsOptions = ReconciliationLease &
  ReconciliationRevision & {
    items: readonly { identityKey: string; slice: string; payload: unknown }[];
    now: Date;
    listingObservedAt: Date;
    onlyDeferredParts?: true;
    includeSourceHeldParts?: boolean;
  };

type RefreshTrackedReconciliationItemsResult =
  | { outcome: "superseded" }
  | { outcome: "revision-conflict"; error: ConcurrentModificationError }
  | {
      outcome: "refreshed";
      trackedIdentityKeys: Set<string>;
      refreshedIdentityKeys: Set<string>;
      accountedByOwnerIdentityKeys: Set<string>;
      /**
       * Listed records a build read and retired as excluded, unchanged since:
       * accounted for as a listing-excluded record is, never owed again.
       */
      retiredExcludedIdentityKeys: Set<string>;
    };

/** Reopen corrected input before item budgets; unchanged revisions keep their schedule. */
export const refreshTrackedReconciliationItems = async (
  scopedDb: ScopedDb,
  {
    sourceId,
    leaseToken,
    items,
    revisionOf,
    revisionCompatibility,
    now,
    listingObservedAt,
    onlyDeferredParts,
    includeSourceHeldParts,
  }: RefreshTrackedReconciliationItemsOptions,
): Promise<RefreshTrackedReconciliationItemsResult> => {
  const trackedIdentityKeys = new Set<string>();
  const refreshedIdentityKeys = new Set<string>();
  const accountedByOwnerIdentityKeys = new Set<string>();
  const retiredExcludedIdentityKeys = new Set<string>();
  for (const page of chunkItems(items, LISTING_REVISION_BATCH_SIZE)) {
    const result = await scopedDb(async (tx) => {
      if (!(await hasReconciliationLease(tx, { sourceId, leaseToken }))) {
        return { outcome: "superseded" as const };
      }
      const incoming = new Map(page.map((item) => [item.identityKey, item]));
      const rows = await lockCaseLawReconciliationListings({
        tx,
        items: caseLawReconciliationItems,
        sourceId,
        incoming: page,
        currentHashPrefix:
          revisionCompatibility === undefined
            ? null
            : RECONCILIATION_REVISION_PREFIX,
        ...(onlyDeferredParts ? { eligibleErrors: PART_RETRY_TAGS } : {}),
      });
      const updates = [];
      const refreshed: string[] = [];
      const accountedByOwner: string[] = [];
      for (const row of rows) {
        const item = incoming.get(row.identityKey);
        if (item === undefined) {
          return panic("Tracked revision was not in its listing batch");
        }
        const rehomed = row.slice !== item.slice;
        if (rehomed && !takesOverSlice(item.slice, row.slice)) {
          accountedByOwner.push(row.identityKey);
          continue;
        }
        const payloadHash = reconciliationRevisionFingerprint(
          { revisionOf, revisionCompatibility },
          item.payload,
        );
        const changed = !matchesReconciliationRevision(
          { revisionOf, revisionCompatibility },
          row,
          { payload: item.payload, hash: payloadHash },
        );
        // Retain a compatible legacy hash until the publisher's payload or
        // slice gives us a reason to write the row again.
        if (
          rehomed ||
          changed ||
          row.rawPayloadChanged ||
          (revisionCompatibility === undefined && row.payloadHash === null)
        ) {
          const deferredPart =
            isActiveReconciliationPartRetry(row.lastError) ||
            row.lastError === RECONCILIATION_PART_RETRY.EXHAUSTED;
          const revived =
            changed &&
            (row.status !== RECONCILIATION_ITEM_STATUS.TERMINAL ||
              row.revivalCount < RECONCILIATION_MAX_REVIVALS);
          const restartPart = deferredPart && revived;
          const reschedule = revived || (rehomed && !deferredPart);
          if (reschedule) {
            refreshed.push(row.identityKey);
          }
          updates.push({
            id: row.id,
            slice: item.slice,
            payload: row.rawPayloadChanged ? item.payload : null,
            replace_payload: row.rawPayloadChanged,
            payload_hash: payloadHash,
            expected_hash: row.payloadHash,
            restart_part: restartPart,
            revived,
            reschedule,
          });
        }
      }
      if (updates.length > 0) {
        // Check the entire locked batch before updating. A mismatch must
        // refuse the batch rather than apply some revisions and skip others.
        const revisions = replayRawWrite({
          table: caseLawReconciliationItems,
          alias: "tracked",
          ctes: [
            {
              name: "incoming",
              query: sql`
            SELECT * FROM jsonb_to_recordset(${JSON.stringify(updates)}::text::jsonb)
              AS incoming(id uuid, slice text, payload jsonb, replace_payload boolean, payload_hash text, expected_hash text, restart_part boolean, revived boolean, reschedule boolean)
          `,
            },
          ],
          values: {
            slice: sql`incoming.slice`,
            payloadHash: sql`incoming.payload_hash`,
            payload: sql`CASE WHEN incoming.replace_payload THEN incoming.payload ELSE tracked.payload END`,
            listingObservedAt: sql`greatest(tracked.listing_observed_at, ${listingObservedAt}::timestamptz)`,
            // A never-tried item stays owed: a new revision is no failure.
            status: sql`CASE WHEN incoming.reschedule AND tracked.status <> ${RECONCILIATION_ITEM_STATUS.OWED} THEN 'parked' ELSE tracked.status END`,
            attempts: sql`CASE WHEN incoming.restart_part THEN 0 ELSE tracked.attempts END`,
            revivalCount: sql`CASE WHEN incoming.revived AND tracked.status = 'terminal' THEN tracked.revival_count + 1 ELSE tracked.revival_count END`,
            nextAttemptAt: sql`CASE WHEN incoming.reschedule THEN ${now}::timestamptz ELSE tracked.next_attempt_at END`,
            lastError: sql`CASE WHEN incoming.restart_part THEN ${RECONCILIATION_PART_RETRY.PENDING} WHEN incoming.reschedule THEN NULL ELSE tracked.last_error END`,
            lastAttemptAt: sql`CASE WHEN incoming.reschedule THEN NULL ELSE tracked.last_attempt_at END`,
            parserBrakeReason: sql`CASE WHEN incoming.revived THEN NULL ELSE tracked.parser_brake_reason END`,
            parserBrakeAttempts: sql`CASE WHEN incoming.revived THEN NULL ELSE tracked.parser_brake_attempts END`,
            parserBrakeVersion: sql`CASE WHEN incoming.revived THEN NULL ELSE tracked.parser_brake_version END`,
            parserBrakeSha256: sql`CASE WHEN incoming.revived THEN NULL ELSE tracked.parser_brake_sha256 END`,
          },
          operation: { kind: "update", from: sql`incoming` },
          predicate: sql`tracked.id = incoming.id AND tracked.source_id = ${sourceId}
            AND tracked.payload_hash IS NOT DISTINCT FROM incoming.expected_hash
            AND NOT EXISTS (
              SELECT 1 FROM incoming AS expected
              LEFT JOIN ${caseLawReconciliationItems} AS locked
                ON locked.id = expected.id AND locked.source_id = ${sourceId}
              WHERE locked.id IS NULL OR locked.payload_hash IS DISTINCT FROM expected.expected_hash
            )`,
          result: { kind: "rows", columns: sql`tracked.id` },
        });
        const updated = executedRows(
          await revisions.execute({ kind: "drizzle", connection: tx }),
        );
        await recordSystemAudit(
          tx,
          "system:case-law-reconciliation-listing-write",
          {
            subject: createSafeId<"systemScriptRun">(),
            counts: { writtenItems: updated.length },
          },
        );
        if (updated.length !== updates.length) {
          return {
            outcome: "revision-conflict" as const,
            error: new ConcurrentModificationError({
              message:
                "Locked reconciliation listing revision changed during refresh",
            }),
          };
        }
      }
      const refreshedSet = new Set(refreshed);
      const ownedElsewhere = new Set(accountedByOwner);
      return {
        outcome: "refreshed" as const,
        // A revision this refresh reopened is owed again, not retired.
        retiredExcluded: rows
          .filter(
            ({ identityKey, status, lastError }) =>
              status === RECONCILIATION_ITEM_STATUS.TERMINAL &&
              isListingExclusionErrorTag(lastError) &&
              !refreshedSet.has(identityKey) &&
              !ownedElsewhere.has(identityKey),
          )
          .map(({ identityKey }) => identityKey),
        tracked: rows
          .filter(
            ({ lastError, identityKey }) =>
              !onlyDeferredParts ||
              includeSourceHeldParts === true ||
              lastError !== RECONCILIATION_PART_RETRY.HELD ||
              refreshedSet.has(identityKey),
          )
          .map(({ identityKey }) => identityKey),
        refreshed,
        accountedByOwner,
      };
    });
    if (result.outcome !== "refreshed") {
      return result;
    }
    for (const key of result.tracked) {
      trackedIdentityKeys.add(key);
    }
    for (const key of result.refreshed) {
      refreshedIdentityKeys.add(key);
    }
    for (const key of result.accountedByOwner) {
      accountedByOwnerIdentityKeys.add(key);
    }
    for (const key of result.retiredExcluded) {
      retiredExcludedIdentityKeys.add(key);
    }
  }
  return {
    outcome: "refreshed",
    trackedIdentityKeys,
    refreshedIdentityKeys,
    accountedByOwnerIdentityKeys,
    retiredExcludedIdentityKeys,
  };
};

export type PruneUnlistedReconciliationItemsInput = ReconciliationLease & {
  slice: string;
  /** Every identity the completed walk saw for the slice. */
  listedIdentityKeys: readonly string[];
  /** Rows removed per prune; bounds the mutation on a pathological slice. */
  limit: number;
  /** A verified walk cannot remove rows written at or after its first page. */
  proofObservedAt: Date;
};

/**
 * Forget tracked items an authoritative completed walk no longer lists.
 *
 * A withdrawn parked item must not be fetched later from its retained payload.
 * A withdrawn terminal item must stop vouching for a slice's shortfall. Both
 * dispositions describe the current listing only while their identity remains
 * listed. Filter before the bounded read so listed rows cannot hide removals.
 */
type PruneUnlistedReconciliationItemsResult =
  { outcome: "superseded" } | { outcome: "pruned"; removed: number };

export const pruneUnlistedReconciliationItems = async (
  scopedDb: ScopedDb,
  {
    sourceId,
    leaseToken,
    slice,
    listedIdentityKeys,
    limit,
    proofObservedAt,
  }: PruneUnlistedReconciliationItemsInput,
): Promise<PruneUnlistedReconciliationItemsResult> =>
  await scopedDb(async (tx) => {
    if (!(await hasReconciliationLease(tx, { sourceId, leaseToken }))) {
      return { outcome: "superseded" as const };
    }
    const unlistedInSlice = and(
      eq(caseLawReconciliationItems.sourceId, sourceId),
      eq(caseLawReconciliationItems.slice, slice),
      sql`coalesce(${caseLawReconciliationItems.listingObservedAt}, ${caseLawReconciliationItems.firstSeenAt})
        < ${proofObservedAt.toISOString()}::timestamptz`,
      sql`${caseLawReconciliationItems.identityKey} NOT IN (
        SELECT jsonb_array_elements_text(${JSON.stringify(listedIdentityKeys)}::text::jsonb)
      )`,
    );
    const rows = await tx
      .select({ identityKey: caseLawReconciliationItems.identityKey })
      .from(caseLawReconciliationItems)
      .where(unlistedInSlice)
      .limit(limit);
    if (rows.length === 0) {
      return { outcome: "pruned" as const, removed: 0 };
    }
    // audit: skip — ingestion bookkeeping for public source data
    const removed = await tx
      .delete(caseLawReconciliationItems)
      .where(
        and(
          unlistedInSlice,
          inArray(
            caseLawReconciliationItems.identityKey,
            rows.map(({ identityKey }) => identityKey),
          ),
        ),
      )
      .returning({ id: caseLawReconciliationItems.id });
    return { outcome: "pruned" as const, removed: removed.length };
  });

export type CountTerminalBySliceInput = {
  sourceId: SafeId<"caseLawSource">;
  slices: readonly string[];
};

type RetiredItemColumns = { status: SQLWrapper; lastError: SQLWrapper };

/**
 * A row retired because the record's own build showed the source rule keeps
 * it out of the corpus. Nothing is missing for such a record.
 */
export const retiredAsExcluded = (items: RetiredItemColumns) =>
  and(
    eq(items.status, RECONCILIATION_ITEM_STATUS.TERMINAL),
    inArray(items.lastError, [...LISTING_EXCLUSION_ERROR_TAGS]),
  );

/**
 * A retired row that accounts for a record its slice reports. A row retired
 * as excluded does not: a walk leaves that record out of the reported count,
 * so counting its row as well would let it stand in for a decision that is
 * really missing.
 *
 * Every count that settles a short slice against `reported` uses this.
 */
export const retiresReportedRecord = (items: RetiredItemColumns) =>
  and(
    eq(items.status, RECONCILIATION_ITEM_STATUS.TERMINAL),
    or(
      isNull(items.lastError),
      notInArray(items.lastError, [...LISTING_EXCLUSION_ERROR_TAGS]),
    ),
  );

/**
 * How many items each of the named slices has retired in place of a record
 * it reports. This is the term that makes a short slice settle: held plus
 * terminal accounts for what was listed, so the slice stops being selected.
 */
export const countTerminalReconciliationItemsBySlice = async (
  scopedDb: ScopedDb,
  { sourceId, slices }: CountTerminalBySliceInput,
): Promise<Map<string, number>> => {
  if (slices.length === 0) {
    return new Map();
  }
  const rows = await scopedDb(
    async (tx) =>
      await tx
        .select({
          slice: caseLawReconciliationItems.slice,
          total: count(),
        })
        .from(caseLawReconciliationItems)
        .where(
          and(
            eq(caseLawReconciliationItems.sourceId, sourceId),
            retiresReportedRecord(caseLawReconciliationItems),
            inArray(caseLawReconciliationItems.slice, [...slices]),
          ),
        )
        .groupBy(caseLawReconciliationItems.slice)
        .limit(slices.length),
  );
  return new Map(rows.map(({ slice, total }) => [slice, total]));
};

/** Items one slice tracks, by status. */
export type TrackedReconciliationItemCounts = {
  /** Waiting on an attempt of their own: owed or parked. */
  parked: number;
  /** Of those, never tried. */
  owed: number;
  /** Retired in place of a record the slice reports (`retiresReportedRecord`). */
  terminal: number;
};

/**
 * How many items one slice tracks in each status. Its backlog is what the
 * ledger records short and no tracked item accounts for.
 */
export const countTrackedReconciliationItems = async (
  scopedDb: ScopedDb,
  { sourceId, slice }: { sourceId: SafeId<"caseLawSource">; slice: string },
): Promise<TrackedReconciliationItemCounts> => {
  const countOf = (statuses: readonly ReconciliationItemStatus[]) =>
    sql<number>`count(*) filter (where ${inArray(caseLawReconciliationItems.status, [...statuses])})`.mapWith(
      Number,
    );
  // One aggregate row, whatever the slice holds.
  const [counts] = await scopedDb(
    async (tx) =>
      await tx
        .select({
          parked: countOf(RECONCILIATION_OPEN_ITEM_STATUSES),
          owed: countOf([RECONCILIATION_ITEM_STATUS.OWED]),
          terminal:
            sql<number>`count(*) filter (where ${retiresReportedRecord(caseLawReconciliationItems)})`.mapWith(
              Number,
            ),
        })
        .from(caseLawReconciliationItems)
        .where(
          and(
            eq(caseLawReconciliationItems.sourceId, sourceId),
            eq(caseLawReconciliationItems.slice, slice),
          ),
        )
        .limit(1),
  );
  // An aggregate with no GROUP BY answers with one row, even over no items.
  return counts ?? panic("A slice's tracked item counts returned no row");
};

export type ReconciliationItemListing = {
  slice: string;
  identityKey: string;
  status: ReconciliationItemStatus;
  attempts: number;
  nextAttemptAt: Date | null;
  lastError: string | null;
  firstSeenAt: Date;
  lastAttemptAt: Date | null;
};

export type ListReconciliationItemsInput = {
  sourceId: SafeId<"caseLawSource">;
  /** Rows returned per call. Bounds the read on a source with many items. */
  limit: number;
  /** Narrow to one slice, the same way a reset does. */
  slice?: string | undefined;
  /** Resume after this identity key; see the ordering note below. */
  after?: string | undefined;
};

/**
 * What one source is still carrying, for an operator deciding whether a
 * terminal reset is warranted.
 *
 * Ordered by identity key, and paged on it. That is not a presentation
 * choice: `(source_id, identity_key)` is the table's unique index, so the key
 * is the one column that totally orders a source's rows and never repeats,
 * which makes it the only cursor that can page a backlog without skipping or
 * repeating a row. `first_seen_at` would read better as "oldest first" and
 * cannot page — it is not unique, and comparing a truncated timestamp against
 * a boundary is the bug class this repo has a lint rule for. It is returned on
 * every row instead, so age stays visible.
 *
 * No payload: the listing item is the publisher's own record, and an operator
 * asking which identities are stuck does not need its contents. Bounded like
 * every other read here, so a source with a bad week cannot be listed whole.
 */
export const listReconciliationItems = async (
  scopedDb: ScopedDb,
  { sourceId, limit, slice, after }: ListReconciliationItemsInput,
): Promise<ReconciliationItemListing[]> =>
  await scopedDb(
    async (tx) =>
      await tx
        .select({
          slice: caseLawReconciliationItems.slice,
          identityKey: caseLawReconciliationItems.identityKey,
          status: caseLawReconciliationItems.status,
          attempts: caseLawReconciliationItems.attempts,
          nextAttemptAt: caseLawReconciliationItems.nextAttemptAt,
          lastError: caseLawReconciliationItems.lastError,
          firstSeenAt: caseLawReconciliationItems.firstSeenAt,
          lastAttemptAt: caseLawReconciliationItems.lastAttemptAt,
        })
        .from(caseLawReconciliationItems)
        .where(
          allOf([
            eq(caseLawReconciliationItems.sourceId, sourceId),
            ...(slice === undefined
              ? []
              : [eq(caseLawReconciliationItems.slice, slice)]),
            ...(after === undefined
              ? []
              : [gt(caseLawReconciliationItems.identityKey, after)]),
          ]),
        )
        .orderBy(caseLawReconciliationItems.identityKey)
        .limit(limit),
  );

export type ResetTerminalReconciliationItemsInput = {
  sourceId: SafeId<"caseLawSource">;
  now: Date;
  limit: number;
  /**
   * Narrow the reset to one slice. An operator who fixed one publisher's bad
   * day should be able to re-hunt that day without also re-hunting every
   * identity the adapter has ever retired.
   */
  slice?: string | undefined;
};

/**
 * Put retired items back into the hunt, bounded.
 *
 * A terminal disposition reflects the adapter and publisher at the time it
 * was made, including historical retirements after retry exhaustion. A
 * fixed adapter or a publisher that finally serves the document changes that,
 * and nothing else in the loop will ever look at these rows again.
 */
export const resetTerminalReconciliationItems = async (
  scopedDb: ScopedDb,
  { sourceId, now, limit, slice }: ResetTerminalReconciliationItemsInput,
): Promise<number> =>
  await scopedDb(async (tx) => {
    const due = await tx
      .select({ id: caseLawReconciliationItems.id })
      .from(caseLawReconciliationItems)
      .where(
        allOf([
          eq(caseLawReconciliationItems.sourceId, sourceId),
          eq(
            caseLawReconciliationItems.status,
            RECONCILIATION_ITEM_STATUS.TERMINAL,
          ),
          ...(slice === undefined
            ? []
            : [eq(caseLawReconciliationItems.slice, slice)]),
        ]),
      )
      .orderBy(caseLawReconciliationItems.firstSeenAt)
      .limit(limit);
    if (due.length === 0) {
      return 0;
    }
    const write = replayWrite(caseLawReconciliationItems, {
      status: RECONCILIATION_ITEM_STATUS.PARKED,
      attempts: 0,
      nextAttemptAt: now,
      lastError: sql`NULL`,
    });
    // audit: skip — ingestion bookkeeping for public source data
    const reset = await tx
      .update(caseLawReconciliationItems)
      .set(write.set)
      .where(
        and(
          write.setWhere,
          inArray(
            caseLawReconciliationItems.id,
            due.map(({ id }) => id),
          ),
        ),
      )
      .returning({ id: caseLawReconciliationItems.id });
    return reset.length;
  });

type EraseDecisionReconciliationPayloadsOptions = {
  sourceId: SafeId<"caseLawSource">;
  sourceDocumentId: string;
};

/** Retire the stored listing payload when its exact publisher identity is erased. */
export const eraseDecisionReconciliationPayloadsTx = async (
  tx: Transaction,
  identities: readonly EraseDecisionReconciliationPayloadsOptions[],
): Promise<void> => {
  if (identities.length === 0) {
    return;
  }
  const keys = identities.map(({ sourceId, sourceDocumentId }) => {
    const identityKey = listingIdentityKey({
      type: "document",
      sourceDocumentId,
    });
    if (identityKey === null) {
      return panic("Erasure requires a keyable publisher identity");
    }
    return { source_id: sourceId, identity_key: identityKey };
  });
  // One parameter bounds query growth across provenance identities and aliases.
  // audit: skip — stored listing cleanup belongs to the canonical decision erasure.
  await tx.delete(caseLawReconciliationItems).where(sql`
    (${caseLawReconciliationItems.sourceId}, ${caseLawReconciliationItems.identityKey}) IN (
      SELECT source_id, identity_key
      FROM jsonb_to_recordset(${JSON.stringify(keys)}::text::jsonb)
        AS erased(source_id uuid, identity_key text)
    )
  `);
};
