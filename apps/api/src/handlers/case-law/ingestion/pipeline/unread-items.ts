// parser-output-unchanged: The read-outcome hash keeps its existing field order and document parsing is unchanged.
import { panic } from "better-result";
/**
 * Listed items whose read did not produce them, and what each costs the page.
 *
 * An `unavailable` read holds the page's cursor, so the next cycle asks
 * again. That is bounded per item: once the same item has been unavailable
 * for {@link UNAVAILABLE_CYCLES_BEFORE_MARKING} consecutive cycles in which
 * nothing else held the page, its listing-only row is stored with the typed
 * outcome and the page advances; the reconciliation re-asks on its own
 * cadence. A row that already holds its detail keeps it: the write records
 * the outcome in its metadata and nothing else. A `refused` read is terminal
 * at once and is stored typed, never counted.
 *
 * The consecutive counts live in the source row's `config` under
 * {@link UNAVAILABLE_ITEMS_CONFIG_KEY}, beside the cursor they hold. Only the
 * held page's items are kept, so the state is bounded by one page, and it is
 * cleared when the page advances. A successful read drops the item from the
 * page's unread set, which resets its count.
 */
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  type CrawlDeferredPart,
  type CrawlPartRetryListing,
  type IngestionResult,
  type PageUnreadListedItem,
  type SourceReconciliation,
  withStoredReadOutcome,
} from "@stll/case-law-ingestion-core/ingestion-types";
import {
  type CanaryPublisherPart,
  ORDERED_DOCUMENT_HOLD_KEY,
  type OrderedDocumentHoldState,
} from "@stll/case-law-ingestion-core/ordered-document-hold";

import type { IngestionScopedDb } from "@/api/db/safe-db-types";
import { caseLawSources } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import type { PlainTextMetadataValue } from "@/api/lib/case-law/plain-text";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import {
  READ_OUTCOME_METADATA_KEY,
  type StoredReadOutcome,
  storedReadUnavailable,
  UNAVAILABLE_CYCLES_BEFORE_MARKING,
} from "@/api/lib/errors/read-outcome";
import { ConcurrentModificationError } from "@/api/lib/errors/tagged-errors";
import type { CaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import {
  parkReconciliationItem,
  RECONCILIATION_PART_RETRY,
  refreshTrackedReconciliationItems,
} from "@/api/lib/legal-search/reconciliation-store";
import { logger } from "@/api/lib/observability/logger";

export const crawlPartRetryOwner = ({
  scopedDb,
  sourceId,
  sourceLease,
  revisionOf,
  revisionCompatibility,
}: {
  scopedDb: IngestionScopedDb;
  sourceId: SafeId<"caseLawSource">;
  sourceLease: CaseLawSourceIngestionLease;
  revisionOf: SourceReconciliation["revisionOf"];
  revisionCompatibility: SourceReconciliation["revisionCompatibility"];
}) => {
  const owner = {
    refresh: async (
      items: readonly CrawlPartRetryListing[],
      includeSourceHeldParts: boolean,
    ) => {
      await sourceLease.beforeDatabaseMark();
      const listedAt = new Date();
      const refreshed = await refreshTrackedReconciliationItems(scopedDb, {
        sourceId,
        leaseToken: sourceLease.leaseToken,
        revisionOf,
        revisionCompatibility,
        now: listedAt,
        listingObservedAt: listedAt,
        items,
        onlyDeferredParts: true,
        includeSourceHeldParts,
      });
      if (refreshed.outcome === "revision-conflict") {
        return await Promise.reject(refreshed.error);
      }
      if (refreshed.outcome === "superseded") {
        return await Promise.reject(
          new ConcurrentModificationError({
            message: "Source lease lost while refreshing deferred parts",
          }),
        );
      }
      return refreshed.trackedIdentityKeys;
    },
    record: async (
      { countsAttempt, ...item }: CrawlDeferredPart,
      observedAt: Date,
      isolatedPart?: CanaryPublisherPart,
    ) => {
      const parked = await parkReconciliationItem(scopedDb, {
        ...item,
        sourceId,
        leaseToken: sourceLease.leaseToken,
        revisionOf,
        revisionCompatibility,
        now: observedAt,
        listingObservedAt: observedAt,
        errorTag: RECONCILIATION_PART_RETRY.PENDING,
        retryKind:
          countsAttempt || isolatedPart !== undefined
            ? "pending-part"
            : "unsettled-part",
        isolatedPart,
        freshListing: true,
      });
      return parked.outcome !== "lease-lost";
    },
  };
  return {
    refresh: owner.refresh,
    recordPage: async ({
      parts,
      observedAt,
      heldIdentity,
      isolatedPart,
    }: {
      parts: readonly CrawlDeferredPart[];
      observedAt: Date;
      heldIdentity: string | null;
      isolatedPart: CanaryPublisherPart | undefined;
    }) => {
      await sourceLease.beforeDatabaseMark();
      let recorded = Promise.resolve(true);
      for (const part of parts) {
        recorded = recorded.then(
          async (previous) =>
            previous &&
            (await owner.record(
              part,
              observedAt,
              part.identityKey === heldIdentity ? isolatedPart : undefined,
            )),
        );
      }
      return await recorded;
    },
  };
};

/** The `case_law_sources.config` key that holds the counts. */
export const UNAVAILABLE_ITEMS_CONFIG_KEY = "unavailableItems";

/** Consecutive unavailable cycles per `sourceDocumentId`. */
export type UnavailableStreaks = Readonly<Record<string, number>>;

const streaksSchema = v.record(
  v.string(),
  v.pipe(v.number(), v.integer(), v.minValue(1)),
);

type ReadStreaksResult =
  | { type: "read"; streaks: UnavailableStreaks }
  | { type: "malformed"; issues: string };

/** The counts a source row holds; none when the key is absent. */
export const readUnavailableStreaks = (
  config: Record<string, unknown> | null,
): ReadStreaksResult => {
  const stored = config?.[UNAVAILABLE_ITEMS_CONFIG_KEY];
  if (stored === undefined) {
    return { type: "read", streaks: {} };
  }
  const parsed = v.safeParse(streaksSchema, stored);
  return parsed.success
    ? { type: "read", streaks: parsed.output }
    : { type: "malformed", issues: v.summarize(parsed.issues) };
};

/**
 * The counts a run starts from. Malformed counts are reported and counted
 * again from zero; the next write replaces them.
 */
export const loadUnavailableStreaks = ({
  adapterKey,
  config,
}: {
  adapterKey: string;
  config: Record<string, unknown> | null;
}): UnavailableStreaks => {
  const stored = readUnavailableStreaks(config);
  switch (stored.type) {
    case "read":
      return stored.streaks;
    case "malformed":
      logger.warn("case_law.ingestion.unavailable_items_malformed", {
        adapterKey,
        issues: stored.issues,
      });
      return {};
    default:
      stored satisfies never;
      return panic(`Unhandled stored counts: ${String(stored)}`);
  }
};

/** The outcome as stored under `READ_OUTCOME_METADATA_KEY`. */
const storedOutcome = (
  outcome: PageUnreadListedItem["outcome"],
  consecutiveCycles: number,
): StoredReadOutcome => {
  switch (outcome.type) {
    case "unavailable":
    case "deferred-part":
      return storedReadUnavailable({
        cause: outcome.cause,
        scope: outcome.type === "deferred-part" ? "part" : "document",
        consecutiveCycles,
      });
    case "refused":
      return {
        type: outcome.type,
        status: outcome.status,
        scope: outcome.scope,
        cause: outcome.cause,
      };
    default:
      outcome satisfies never;
      return panic(`Unhandled unread outcome: ${String(outcome)}`);
  }
};

const terminalListing = (
  { listing, outcome }: PageUnreadListedItem,
  consecutiveCycles: number,
): IngestionResult =>
  withStoredReadOutcome(listing, storedOutcome(outcome, consecutiveCycles));

const EMPTY_UNREAD_ITEMS: readonly PageUnreadListedItem[] = [];

export type UnreadPagePlan = {
  /** Rows to store now: refusals, and items whose unavailability is spent. */
  terminal: IngestionResult[];
  /** The page's unavailable items and their consecutive cycles, this one included. */
  streaks: UnavailableStreaks;
  /** Unavailable items still under the limit; the page holds while any is. */
  holding: number;
};

/**
 * What a page's unread items cost it this cycle, given the counts the
 * previous cycles left. Pure, so the state machine is testable on its own.
 *
 * A spent item stays counted at the limit while another item holds the page:
 * counting it from zero again would let two items take turns holding it.
 */
export const planUnreadItems = (
  items: readonly PageUnreadListedItem[] | undefined,
  prior: UnavailableStreaks,
): UnreadPagePlan => {
  const terminal: IngestionResult[] = [];
  const streaks = new Map<string, number>();
  let holding = 0;
  for (const item of items ?? EMPTY_UNREAD_ITEMS) {
    switch (item.outcome.type) {
      case "refused":
      case "deferred-part":
        terminal.push(terminalListing(item, 1));
        break;
      case "unavailable": {
        const id = item.listing.sourceDocumentId;
        const cycles = Math.min(
          (prior[id] ?? 0) + 1,
          UNAVAILABLE_CYCLES_BEFORE_MARKING,
        );
        streaks.set(id, cycles);
        if (cycles < UNAVAILABLE_CYCLES_BEFORE_MARKING) {
          holding += 1;
          break;
        }
        terminal.push(terminalListing(item, cycles));
        break;
      }
      default:
        item.outcome satisfies never;
        return panic(`Unhandled unread outcome: ${String(item.outcome)}`);
    }
  }
  return {
    terminal,
    streaks: holding === 0 ? {} : Object.fromEntries(streaks),
    holding,
  };
};

type SourceReadStateWrite = {
  scopedDb: IngestionScopedDb;
  sourceId: SafeId<"caseLawSource">;
  leaseToken: SafeId<"caseLawSourceIngestionLease">;
};

/** Store the read state under the held source lease. */
const writeSourceReadState = async ({
  scopedDb,
  sourceId,
  leaseToken,
  key,
  value,
}: SourceReadStateWrite & {
  key: typeof UNAVAILABLE_ITEMS_CONFIG_KEY | typeof ORDERED_DOCUMENT_HOLD_KEY;
  value: UnavailableStreaks | OrderedDocumentHoldState | null;
}): Promise<boolean> => {
  const config =
    value === null
      ? sql`coalesce(${caseLawSources.config}, '{}'::jsonb) - ${key}::text`
      : sql`jsonb_set(coalesce(${caseLawSources.config}, '{}'::jsonb), ${`{${key}}`}::text[], ${JSON.stringify(value)}::text::jsonb)`;
  const lease = and(
    eq(caseLawSources.id, sourceId),
    eq(caseLawSources.ingestionLeaseToken, leaseToken),
    sql`${caseLawSources.ingestionLeaseExpiresAt} > now()`,
  );
  const write = replayWrite(caseLawSources, { config });
  return await scopedDb(async (tx) => {
    // audit: skip — public case-law corpus bookkeeping, no workspace data
    const written = await tx
      .update(caseLawSources)
      .set(write.set)
      .where(and(write.setWhere, lease))
      .returning({ id: caseLawSources.id });
    if (written.length > 0) {
      return true;
    }
    const owned = await tx
      .select({ id: caseLawSources.id })
      .from(caseLawSources)
      .where(lease)
      .limit(1);
    return owned.length > 0;
  });
};

export const writeUnavailableStreaks = async ({
  streaks,
  ...lease
}: SourceReadStateWrite & { streaks: UnavailableStreaks }): Promise<boolean> =>
  await writeSourceReadState({
    ...lease,
    key: UNAVAILABLE_ITEMS_CONFIG_KEY,
    value: Object.keys(streaks).length === 0 ? null : streaks,
  });

export const writeOrderedDocumentHold = async ({
  state,
  ...lease
}: SourceReadStateWrite & {
  state: OrderedDocumentHoldState | null;
}): Promise<boolean> =>
  await writeSourceReadState({
    ...lease,
    key: ORDERED_DOCUMENT_HOLD_KEY,
    value: state,
  });

/** Whether two count sets are the same, so an unchanged one is not rewritten. */
export const sameStreaks = (
  left: UnavailableStreaks,
  right: UnavailableStreaks,
): boolean => {
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => left[key] === right[key])
  );
};

/** The stored outcome a result carries, for a write that keeps the row's detail. */
export const unreadOutcomeOf = (
  result: IngestionResult,
): PlainTextMetadataValue => result.metadata[READ_OUTCOME_METADATA_KEY];
