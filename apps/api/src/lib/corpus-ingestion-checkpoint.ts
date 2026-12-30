import { panic } from "better-result";
import { and, eq, sql } from "drizzle-orm";

import { IDENTITY_TAIL_KEY } from "@stll/case-law-ingestion-core/item-build-failure";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawSources,
  legislationSources,
  softLawSources,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";

export const CORPUS_SOURCE_TYPE = {
  CASE_LAW: "case-law",
  LEGISLATION: "legislation",
  SOFT_LAW: "soft-law",
} as const;

export const INGESTION_CHECKPOINT_STATUS = {
  ADVANCED: "advanced",
  ALREADY_CURRENT: "already-current",
  MISSING: "missing",
  SUPERSEDED: "superseded",
} as const;

/**
 * Whether a case-law or legislation run heard from the publisher. Only a run
 * that did may move `last_sync_at`, which says how current the source is: a
 * run whose every request failed, or that asked nothing (a parked snapshot),
 * says nothing about what the publisher holds today.
 */
export const PUBLISHER_CHECK = {
  ANSWERED: "answered",
  COMPLETE_LISTING: "complete-listing",
  NOT_ASKED_OR_FAILED: "not-asked-or-failed",
} as const;

export type PublisherCheck =
  (typeof PUBLISHER_CHECK)[keyof typeof PUBLISHER_CHECK];

/** A legislation source records no complete listing. */
export type LegislationPublisherCheck = Exclude<
  PublisherCheck,
  typeof PUBLISHER_CHECK.COMPLETE_LISTING
>;

const lastSyncUpdate = (
  publisherCheck: PublisherCheck,
): { lastSyncAt?: Date } =>
  publisherCheck === PUBLISHER_CHECK.NOT_ASKED_OR_FAILED
    ? {}
    : { lastSyncAt: new Date() };

type CorpusSource =
  | {
      id: SafeId<"softLawSource">;
      leaseToken: SafeId<"softLawIngestionLease">;
      type: typeof CORPUS_SOURCE_TYPE.SOFT_LAW;
    }
  | {
      id: SafeId<"caseLawSource">;
      leaseToken: SafeId<"caseLawSourceIngestionLease">;
      observationOrder: bigint;
      identityTail?: number;
      publisherCheck: PublisherCheck;
      type: typeof CORPUS_SOURCE_TYPE.CASE_LAW;
    }
  | {
      id: SafeId<"legislationSource">;
      publisherCheck: LegislationPublisherCheck;
      type: typeof CORPUS_SOURCE_TYPE.LEGISLATION;
    };

type AdvanceCorpusIngestionCheckpointOptions = {
  expectedCursor: string | null;
  nextCursor: string | null;
  scopedDb: ScopedDb;
  source: CorpusSource;
};

type IngestionCheckpointResult =
  | {
      cursor: string | null;
      status:
        | typeof INGESTION_CHECKPOINT_STATUS.ADVANCED
        | typeof INGESTION_CHECKPOINT_STATUS.ALREADY_CURRENT
        | typeof INGESTION_CHECKPOINT_STATUS.SUPERSEDED;
    }
  | {
      status: typeof INGESTION_CHECKPOINT_STATUS.MISSING;
    };

type ClassifyCheckpointOptions = {
  currentCursor: string | null;
  nextCursor: string | null;
};

const classifyPersistedCheckpoint = ({
  currentCursor,
  nextCursor,
}: ClassifyCheckpointOptions): IngestionCheckpointResult =>
  currentCursor === nextCursor
    ? {
        cursor: currentCursor,
        status: INGESTION_CHECKPOINT_STATUS.ALREADY_CURRENT,
      }
    : {
        cursor: currentCursor,
        status: INGESTION_CHECKPOINT_STATUS.SUPERSEDED,
      };

/**
 * Compare-and-set the public corpus cursor loaded by an ingestion run.
 *
 * A slow run can only advance the cursor it originally observed. When
 * another run wins first, this returns the persisted winner rather than
 * moving the source backward.
 */
export const advanceCorpusIngestionCheckpoint = async ({
  expectedCursor,
  nextCursor,
  scopedDb,
  source,
}: AdvanceCorpusIngestionCheckpointOptions): Promise<IngestionCheckpointResult> =>
  await scopedDb(async (tx) => {
    // audit: skip - public corpus checkpoint maintenance has no tenant actor
    switch (source.type) {
      case CORPUS_SOURCE_TYPE.CASE_LAW: {
        const advanced = await tx
          .update(caseLawSources)
          .set({
            syncCursor: nextCursor,
            ...lastSyncUpdate(source.publisherCheck),
            ...(source.publisherCheck === PUBLISHER_CHECK.COMPLETE_LISTING
              ? { lastCompleteListingAt: sql`now()` }
              : {}),
            checkpointObservationOrder: source.observationOrder,
            // The suffix and cursor must survive a restart as one observation.
            ...(source.identityTail === undefined
              ? {}
              : {
                  config:
                    source.identityTail === 0
                      ? sql`coalesce(${caseLawSources.config}, '{}'::jsonb) - ${IDENTITY_TAIL_KEY}::text`
                      : sql`coalesce(${caseLawSources.config}, '{}'::jsonb) || jsonb_build_object(${IDENTITY_TAIL_KEY}::text,${source.identityTail}::integer)`,
                }),
          })
          .where(
            and(
              eq(caseLawSources.id, source.id),
              eq(caseLawSources.ingestionLeaseToken, source.leaseToken),
              sql`${caseLawSources.ingestionLeaseExpiresAt} > now()`,
              sql`${caseLawSources.syncCursor} IS NOT DISTINCT FROM ${expectedCursor}`,
              sql`${caseLawSources.checkpointObservationOrder} <= ${source.observationOrder}`,
            ),
          )
          .returning({ cursor: caseLawSources.syncCursor });
        const winner = advanced.at(0);
        if (winner) {
          return {
            cursor: winner.cursor,
            status: INGESTION_CHECKPOINT_STATUS.ADVANCED,
          };
        }

        const current = (
          await tx
            .select({ syncCursor: caseLawSources.syncCursor })
            .from(caseLawSources)
            .where(eq(caseLawSources.id, source.id))
            .limit(1)
        ).at(0);
        return current
          ? classifyPersistedCheckpoint({
              currentCursor: current.syncCursor,
              nextCursor,
            })
          : { status: INGESTION_CHECKPOINT_STATUS.MISSING };
      }
      case CORPUS_SOURCE_TYPE.LEGISLATION: {
        const advanced = await tx
          .update(legislationSources)
          .set({
            syncCursor: nextCursor,
            ...lastSyncUpdate(source.publisherCheck),
          })
          .where(
            and(
              eq(legislationSources.id, source.id),
              sql`${legislationSources.syncCursor} IS NOT DISTINCT FROM ${expectedCursor}`,
            ),
          )
          .returning({ cursor: legislationSources.syncCursor });
        const winner = advanced.at(0);
        if (winner) {
          return {
            cursor: winner.cursor,
            status: INGESTION_CHECKPOINT_STATUS.ADVANCED,
          };
        }

        const current = (
          await tx
            .select({ syncCursor: legislationSources.syncCursor })
            .from(legislationSources)
            .where(eq(legislationSources.id, source.id))
            .limit(1)
        ).at(0);
        return current
          ? classifyPersistedCheckpoint({
              currentCursor: current.syncCursor,
              nextCursor,
            })
          : { status: INGESTION_CHECKPOINT_STATUS.MISSING };
      }
      case CORPUS_SOURCE_TYPE.SOFT_LAW: {
        const advanced = await tx
          .update(softLawSources)
          .set({ syncCursor: nextCursor, lastSyncAt: new Date() })
          .where(
            and(
              eq(softLawSources.id, source.id),
              eq(softLawSources.leaseToken, source.leaseToken),
              sql`${softLawSources.leaseExpiresAt} > now()`,
              sql`${softLawSources.syncCursor} IS NOT DISTINCT FROM ${expectedCursor}`,
            ),
          )
          .returning({ cursor: softLawSources.syncCursor });
        const winner = advanced.at(0);
        if (winner) {
          return {
            cursor: winner.cursor,
            status: INGESTION_CHECKPOINT_STATUS.ADVANCED,
          };
        }

        const current = (
          await tx
            .select({ syncCursor: softLawSources.syncCursor })
            .from(softLawSources)
            .where(eq(softLawSources.id, source.id))
            .limit(1)
        ).at(0);
        return current
          ? classifyPersistedCheckpoint({
              currentCursor: current.syncCursor,
              nextCursor,
            })
          : { status: INGESTION_CHECKPOINT_STATUS.MISSING };
      }
      default:
        source satisfies never;
        return panic(`Unhandled source: ${String(source)}`);
    }
  });
