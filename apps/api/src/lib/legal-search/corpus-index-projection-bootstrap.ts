import { panic } from "better-result";
import { and, asc, eq, inArray, isNull, not } from "drizzle-orm";

import { maxOf, minOf } from "@stll/collections";

import { allOf } from "@/api/db/predicates";
import {
  caseLawDecisions,
  corpusIndexProjectionStates,
  legislationDocuments,
  legislationSources,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  type CaseLawBootstrapWalkOrder,
  caseLawWalkCountryCondition,
  lockCaseLawBootstrapCandidateSources,
  lockCaseLawProjectionRepairIdentifiers,
  lockFreeCaseLawDecisionRows,
  lockLegislationBootstrapCandidateSources,
} from "@/api/lib/db/aggregate-lock";
import {
  type CorpusIndexDateWalkPending,
  corpusIndexDateWalkPendingMessage,
  readPendingCorpusIndexDateWalksTx,
} from "@/api/lib/legal-search/corpus-index-date-walk-gate";
import { readCaseLawJurisdictionVacatedTx } from "@/api/lib/legal-search/corpus-index-jurisdiction-serving-store";
import {
  type CorpusIndexManifest,
  requireCorpusIndexManifest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  type CorpusIndexCaseLawWalkScope,
  corpusIndexCaseLawWalkScope,
  corpusIndexUpsertedLegislationCountries,
  readCorpusIndexGenerationRouteModesTx,
  registeredCorpusIndexGenerationsQuery,
} from "@/api/lib/legal-search/corpus-index-projected-generations";
import {
  type CorpusProjectionCanonicalInvalid,
  groupCaseLawIdentifiersByDecision,
} from "@/api/lib/legal-search/corpus-index-projection-canonical-invalid";
import { readCaseLawCourtSentences } from "@/api/lib/legal-search/corpus-index-projection-court-sentences";
import {
  buildCorpusIndexProjectionDesiredStateValues,
  CANONICAL_PROJECTION_EPOCH_KEEPS_FRESHNESS,
  caseLawProjectionRow,
  type CorpusIndexProjectionSubject,
  LEGISLATION_PROJECTION_CANONICAL_COLUMNS,
  legislationProjectionRow,
  lockActiveCorpusProjectionManifestForMutation,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { readCaseLawProvisionKeys } from "@/api/lib/legal-search/corpus-index-projection-provision-keys";
import { readCaseLawRankingSignals } from "@/api/lib/legal-search/corpus-index-projection-ranking-signals";
import { corpusProjectionSeedDescriptor } from "@/api/lib/legal-search/corpus-index-projection-row";
import { quarantineCanonicalInvalidCorpusProjectionStatesTx } from "@/api/lib/legal-search/corpus-index-projection-state-work";
import { CORPUS_ROW_PROJECTABLE } from "@/api/lib/legal-search/corpus-projectability";
import type { isRedistributable } from "@/api/lib/legal-search/corpus-source";
import {
  brandPersistedCaseLawDecisionId,
  brandPersistedLegislationDocumentId,
} from "@/api/lib/safe-id-boundaries";

/**
 * Upper bound for one bootstrap transaction. This bounds row locks and the
 * in-memory descriptor set; Plane chooses how often to call the primitive.
 */
const CORPUS_INDEX_PROJECTION_BOOTSTRAP_MAX_BATCH_SIZE = 1000;

/**
 * The decision a date-ordered page resumes after: its order date as Postgres
 * prints it (`-infinity` for an undated decision) and its id.
 */
export type CaseLawDecisionDateCursor = {
  date: string;
  entityId: SafeId<"caseLawDecision">;
};

export type CorpusIndexProjectionBootstrapOptions =
  | {
      family: "case_law";
      /** Id order, the default. */
      order?: "id";
      generation: string;
      limit: number;
      /** Most rows the page may seed, from 1 to `limit`; defaults to `limit`. */
      seedLimit?: number;
      afterEntityId?: SafeId<"caseLawDecision">;
    }
  | {
      family: "case_law";
      /**
       * By `coalesce(decision_date, '-infinity'), id`, over the decisions of
       * `jurisdictions` the generation upserts: the order the page inserts
       * states in, so their `created_seq` follows the dates.
       */
      order: "decision_date";
      jurisdictions: readonly string[];
      generation: string;
      limit: number;
      /** Most rows the page may seed, from 1 to `limit`; defaults to `limit`. */
      seedLimit?: number;
      after?: CaseLawDecisionDateCursor;
    }
  | {
      family: "legislation";
      generation: string;
      limit: number;
      /** Most rows the page may seed, from 1 to `limit`; defaults to `limit`. */
      seedLimit?: number;
      afterEntityId?: SafeId<"legislationDocument">;
    };

type CreatedSeqRange = { first: number; last: number };

export type CorpusIndexProjectionBootstrapResult =
  | {
      status: "advanced";
      family: "case_law";
      generation: string;
      claimedCount: number;
      seededCount: number;
      /** Canonical ids the page accounted for, seeded or already seeded. */
      walkedCount: number;
      /**
       * Of those, rows not yet projectable with a desired state nowhere: no
       * generation shows them, and their settle transaction seeds them.
       */
      deferredCount: number;
      entityIds: readonly SafeId<"caseLawDecision">[];
      nextAfterEntityId: SafeId<"caseLawDecision">;
      /** The order date of that decision, as `CaseLawDecisionDateCursor` has it. */
      nextAfterDecisionDate: string;
      /** The `created_seq` range of the states the page wrote; null for none. */
      createdSeqs: CreatedSeqRange | null;
    }
  | {
      status: "advanced";
      family: "legislation";
      generation: string;
      claimedCount: number;
      seededCount: number;
      /** Canonical ids the page accounted for, seeded or already seeded. */
      walkedCount: number;
      /**
       * Of those, rows not yet projectable with a desired state nowhere: no
       * generation shows them, and their settle transaction seeds them.
       */
      deferredCount: number;
      entityIds: readonly SafeId<"legislationDocument">[];
      nextAfterEntityId: SafeId<"legislationDocument">;
    }
  | {
      status: "complete" | "busy" | "range_complete";
      family: CorpusIndexProjectionSubject["family"];
      generation: string;
      claimedCount: 0;
      seededCount: 0;
      entityIds: readonly [];
    }
  | {
      /**
       * An id-ordered page refused: a route of the generation is walked by
       * date and its walk has not completed. Nothing moved.
       */
      status: "date_walk_pending";
      family: "case_law";
      generation: string;
      claimedCount: 0;
      seededCount: 0;
      entityIds: readonly [];
      walks: readonly CorpusIndexDateWalkPending[];
      /** Names the command that runs the walks. */
      message: string;
    };

const emptyBootstrapResult = (
  status: "complete" | "busy" | "range_complete",
  family: CorpusIndexProjectionSubject["family"],
  generation: string,
): CorpusIndexProjectionBootstrapResult => ({
  status,
  family,
  generation,
  claimedCount: 0,
  seededCount: 0,
  entityIds: [],
});

/** An id-ordered case-law page refused while a date walk has not completed. */
const dateWalkPendingResult = (
  generation: string,
  walks: readonly CorpusIndexDateWalkPending[],
): CorpusIndexProjectionBootstrapResult => ({
  status: "date_walk_pending",
  family: "case_law",
  generation,
  claimedCount: 0,
  seededCount: 0,
  entityIds: [],
  walks,
  message: corpusIndexDateWalkPendingMessage(
    { family: "case_law", generation },
    walks,
  ),
});

const validateBootstrapLimit = (limit: number): number => {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > CORPUS_INDEX_PROJECTION_BOOTSTRAP_MAX_BATCH_SIZE
  ) {
    return panic(
      `Corpus projection bootstrap limit must be an integer from 1 to ${CORPUS_INDEX_PROJECTION_BOOTSTRAP_MAX_BATCH_SIZE}`,
    );
  }
  return limit;
};

/**
 * How many of the page's gaps it may seed. A caller that reserves its I/O
 * before the call bounds the page's writes with this; the page still walks
 * `limit` ids, so it cannot exceed them.
 */
const validateBootstrapSeedLimit = (
  seedLimit: number | undefined,
  limit: number,
): number => {
  if (seedLimit === undefined) {
    return limit;
  }
  if (!Number.isSafeInteger(seedLimit) || seedLimit < 1 || seedLimit > limit) {
    return panic(
      `Corpus projection bootstrap seed limit must be an integer from 1 to the page limit ${limit}`,
    );
  }
  return seedLimit;
};

const setZeroCaseLawProjectionEpochs = async (
  tx: Transaction,
  entityIds: readonly SafeId<"caseLawDecision">[],
): Promise<void> => {
  if (entityIds.length === 0) {
    return;
  }
  await tx
    .update(caseLawDecisions)
    .set({
      projectionEpoch: 1n,
      updatedAt: CANONICAL_PROJECTION_EPOCH_KEEPS_FRESHNESS.case_law,
    })
    .where(
      and(
        inArray(caseLawDecisions.id, entityIds),
        eq(caseLawDecisions.projectionEpoch, 0n),
      ),
    );
};

const setZeroLegislationProjectionEpochs = async (
  tx: Transaction,
  entityIds: readonly SafeId<"legislationDocument">[],
): Promise<void> => {
  if (entityIds.length === 0) {
    return;
  }
  await tx
    .update(legislationDocuments)
    .set({
      projectionEpoch: 1n,
      updatedAt: CANONICAL_PROJECTION_EPOCH_KEEPS_FRESHNESS.legislation,
    })
    .where(
      and(
        inArray(legislationDocuments.id, entityIds),
        eq(legislationDocuments.projectionEpoch, 0n),
      ),
    );
};

type SeededEntityIdQuery = {
  family: CorpusIndexProjectionSubject["family"];
  generation: string;
  entityIds: string[];
};

/**
 * Which of the page's canonical ids already carry a desired state. The read is
 * a primary-key lookup bounded by the page, so it never widens with the number
 * of rows seeded so far.
 */
const selectSeededEntityIds = async (
  tx: Transaction,
  { family, generation, entityIds }: SeededEntityIdQuery,
): Promise<ReadonlySet<string>> => {
  const rows = await tx
    .select({ entityId: corpusIndexProjectionStates.entityId })
    .from(corpusIndexProjectionStates)
    .where(
      and(
        eq(corpusIndexProjectionStates.family, family),
        eq(corpusIndexProjectionStates.generation, generation),
        inArray(corpusIndexProjectionStates.entityId, entityIds),
      ),
    );
  return new Set(rows.map(({ entityId }) => entityId));
};

type CorpusBootstrapCandidate<TEntityId extends string> = {
  documentId: TEntityId;
  sourceId: string;
  sourceDescriptor: Parameters<typeof isRedistributable>[0];
};

/**
 * Which of these ids are not projectable (`CORPUS_ROW_PROJECTABLE`): an
 * unlocked primary-key read, bounded by the ids.
 */
const selectUnprojectable = async (
  tx: Transaction,
  family: CorpusIndexProjectionSubject["family"],
  entityIds: string[],
): Promise<ReadonlySet<string>> => {
  switch (family) {
    case "case_law":
      return new Set(
        (
          await tx
            .select({ id: caseLawDecisions.id })
            .from(caseLawDecisions)
            .where(
              and(
                inArray(
                  caseLawDecisions.id,
                  entityIds.map(brandPersistedCaseLawDecisionId),
                ),
                not(CORPUS_ROW_PROJECTABLE.case_law),
              ),
            )
            .limit(entityIds.length)
        ).map(({ id }) => id),
      );
    case "legislation":
      return new Set(
        (
          await tx
            .select({ id: legislationDocuments.id })
            .from(legislationDocuments)
            .where(
              and(
                inArray(
                  legislationDocuments.id,
                  entityIds.map(brandPersistedLegislationDocumentId),
                ),
                not(CORPUS_ROW_PROJECTABLE.legislation),
              ),
            )
            .limit(entityIds.length)
        ).map(({ id }) => id),
      );
    default:
      family satisfies never;
      return panic(`Unhandled family: ${String(family)}`);
  }
};

/**
 * Which of the page's unprojectable ids have a desired state in some
 * generation of the family. Those are owed one in this generation too; the
 * rest are shown by no generation and wait for their settle transaction. A
 * primary-key probe per registered generation, bounded by the page. The
 * registry names the generations, not this process: a state held only by a
 * generation a newer release registered counts as well.
 */
const selectProjectedAnywhere = async (
  tx: Transaction,
  family: CorpusIndexProjectionSubject["family"],
  entityIds: string[],
): Promise<ReadonlySet<string>> => {
  if (entityIds.length === 0) {
    return new Set();
  }
  const generations = registeredCorpusIndexGenerationsQuery(tx, family);
  const rows = await tx
    .selectDistinct({ entityId: corpusIndexProjectionStates.entityId })
    .from(corpusIndexProjectionStates)
    .where(
      and(
        eq(corpusIndexProjectionStates.family, family),
        inArray(corpusIndexProjectionStates.generation, generations),
        inArray(corpusIndexProjectionStates.entityId, entityIds),
      ),
    )
    .limit(entityIds.length);
  return new Set(rows.map(({ entityId }) => entityId));
};

/** One page's rows to insert; a family builds them with or without a query. */
/**
 * A page's seeds, and the rows among them that cannot become projection
 * input (`corpusProjectionSeedDescriptor`): the page quarantines those once
 * it has written them.
 */
type CorpusBootstrapDesiredState = {
  values: (typeof corpusIndexProjectionStates.$inferInsert)[];
  invalid: ReadonlyMap<string, CorpusProjectionCanonicalInvalid>;
};

type CorpusBootstrapRow<TEntityId extends string> = {
  documentId: TEntityId;
  sourceId: string;
};

/** What a page did, before it is dressed in its family's branded envelope. */
type CorpusBootstrapPage<TEntityId extends string> =
  | { status: "complete" | "range_complete" | "busy" }
  | {
      status: "date_walk_pending";
      walks: readonly CorpusIndexDateWalkPending[];
    }
  | {
      status: "advanced";
      claimedCount: number;
      seededCount: number;
      walkedCount: number;
      deferredCount: number;
      entityIds: TEntityId[];
      nextAfterEntityId: TEntityId;
      createdSeqs: CreatedSeqRange | null;
    };

type CorpusBootstrapPageOptions<
  TEntityId extends string,
  TRow extends CorpusBootstrapRow<TEntityId>,
> = {
  tx: Transaction;
  family: CorpusIndexProjectionSubject["family"];
  generation: string;
  /** Most of the page's gaps this batch may lock and seed. */
  seedLimit: number;
  afterEntityId: TEntityId | undefined;
  /** The page: the next `limit` canonical ids after the cursor, seeded or not. */
  selectCandidates: () => Promise<CorpusBootstrapCandidate<TEntityId>[]>;
  lockUnseededRows: (unseededIds: TEntityId[]) => Promise<TRow[]>;
  /**
   * Whether the rows the page selected no longer match what the generation
   * routes, read again under the projection fence; the page then seeds
   * nothing and reports busy.
   */
  routingChanged?: () => Promise<boolean>;
  /**
   * For an id-ordered case-law page: the generation's date walks that have
   * not completed, read again under the projection fence, which every status
   * change (and so every deletion of a walk) waits for. Any, and the page
   * seeds nothing.
   */
  pendingDateWalks?: () => Promise<readonly CorpusIndexDateWalkPending[]>;
  claimProjectionEpochs: (entityIds: TEntityId[]) => Promise<void>;
  buildDesiredStateValues: (input: {
    rows: TRow[];
    entityIds: TEntityId[];
    manifest: CorpusIndexManifest;
    descriptorOf: (
      sourceId: string,
    ) => CorpusBootstrapCandidate<TEntityId>["sourceDescriptor"];
  }) => CorpusBootstrapDesiredState | Promise<CorpusBootstrapDesiredState>;
};

/**
 * The page sequence both families share: read an id range, find which of its
 * ids still need a desired state, lock up to `seedLimit` of those, and seed
 * the prefix the batch can account for. Every read is bounded by the page, so
 * the cost of a page does not grow with the number of rows already seeded.
 */
const runCorpusBootstrapPage = async <
  TEntityId extends string,
  TRow extends CorpusBootstrapRow<TEntityId>,
>({
  tx,
  family,
  generation,
  seedLimit,
  afterEntityId,
  selectCandidates,
  lockUnseededRows,
  routingChanged,
  pendingDateWalks,
  claimProjectionEpochs,
  buildDesiredStateValues,
}: CorpusBootstrapPageOptions<TEntityId, TRow>): Promise<
  CorpusBootstrapPage<TEntityId>
> => {
  const candidates = await selectCandidates();
  if (candidates.length === 0) {
    // The id range is exhausted. Whether the generation is fully seeded is a
    // question about every page of a sweep, so the caller owns it.
    return {
      status: afterEntityId === undefined ? "complete" : "range_complete",
    };
  }

  const candidateIds = candidates.map(({ documentId }) => documentId);
  const seededEntityIds = await selectSeededEntityIds(tx, {
    family,
    generation,
    entityIds: candidateIds,
  });
  const missingIds = candidateIds.filter(
    (candidateId) => !seededEntityIds.has(candidateId),
  );
  // A row whose text has not settled and that no generation holds is not this
  // page's to seed: no generation shows it, and the transaction that settles
  // it seeds every active generation. One that some generation holds is owed
  // a state here as well, so every generation shows it or none does.
  const unprojectable =
    missingIds.length === 0
      ? new Set<string>()
      : await selectUnprojectable(tx, family, missingIds);
  const projectedAnywhere = await selectProjectedAnywhere(
    tx,
    family,
    missingIds.filter((candidateId) => unprojectable.has(candidateId)),
  );
  const deferredIds = new Set(
    missingIds.filter(
      (candidateId) =>
        unprojectable.has(candidateId) && !projectedAnywhere.has(candidateId),
    ),
  );
  const unseededIds = missingIds.filter(
    (candidateId) => !deferredIds.has(candidateId),
  );
  // The page reads its whole id range but writes at most `seedLimit` rows, so
  // a caller that reserved its I/O up front can bound what a fresh region of
  // the corpus costs it.
  const seedableIds = unseededIds.slice(0, seedLimit);
  const lockedRows: TRow[] =
    seedableIds.length === 0 ? [] : await lockUnseededRows(seedableIds);
  const lockedById = new Map(lockedRows.map((row) => [row.documentId, row]));
  // Advance only across the contiguous prefix this batch accounts for: a row
  // that already has a desired state needs nothing, a locked row is ours, and
  // the first row another worker holds ends the page, because skipping past it
  // would make a keyset cursor strand it indefinitely.
  const rows: TRow[] = [];
  let pageEndEntityId: TEntityId | undefined;
  let walkedCount = 0;
  let deferredCount = 0;
  for (const candidate of candidates) {
    if (deferredIds.has(candidate.documentId)) {
      deferredCount += 1;
    } else if (!seededEntityIds.has(candidate.documentId)) {
      if (rows.length === seedLimit) {
        // The seed budget is spent and this id is still a gap. The cursor
        // stops at the last id the batch accounted for, so the rest of the
        // range is met by the next page rather than stranded behind it.
        break;
      }
      const row = lockedById.get(candidate.documentId);
      if (row === undefined) {
        break;
      }
      rows.push(row);
    }
    pageEndEntityId = candidate.documentId;
    walkedCount += 1;
  }
  if (pageEndEntityId === undefined) {
    return { status: "busy" };
  }
  if (rows.length === 0) {
    return {
      status: "advanced",
      claimedCount: 0,
      seededCount: 0,
      walkedCount,
      deferredCount,
      entityIds: [],
      nextAfterEntityId: pageEndEntityId,
      createdSeqs: null,
    };
  }

  const entityIds = rows.map(({ documentId }) => documentId);
  const descriptors = new Map(
    candidates.map(({ sourceId, sourceDescriptor }) => [
      sourceId,
      sourceDescriptor,
    ]),
  );
  // Recheck the generation after claiming canonical rows. Retirement waits on
  // this mutation fence, and a changed status rolls back the bounded claim.
  const manifest = await lockActiveCorpusProjectionManifestForMutation(
    tx,
    family,
    generation,
  );
  // Route modes change only under the exclusive side of the same fence, so
  // what this reads holds until the page commits.
  if (routingChanged !== undefined && (await routingChanged())) {
    return { status: "busy" };
  }
  // The gate read before the page can be stale: a status change out of the
  // active set and back deletes a completed walk. It cannot overtake the
  // fence this page now holds, so the answer read here holds until commit.
  const walks = pendingDateWalks === undefined ? [] : await pendingDateWalks();
  if (walks.length > 0) {
    return { status: "date_walk_pending", walks };
  }
  await claimProjectionEpochs(entityIds);

  const { values, invalid } = await buildDesiredStateValues({
    rows,
    entityIds,
    manifest,
    // A source with no descriptor is a policy the corpus allows; a source the
    // page never read is a bug in the candidate query.
    descriptorOf: (sourceId) =>
      descriptors.has(sourceId)
        ? descriptors.get(sourceId)
        : panic(
            `Corpus projection bootstrap lost source descriptor for ${family} source ${sourceId}`,
          ),
  });
  // One statement in the candidates' order: the insert trigger takes each
  // row's `created_seq` in that order, so a date-ordered walk's states are
  // numbered by date.
  const inserted = await tx
    .insert(corpusIndexProjectionStates)
    .values(values)
    .returning({
      entityId: corpusIndexProjectionStates.entityId,
      createdSeq: corpusIndexProjectionStates.createdSeq,
    });
  if (inserted.length !== rows.length) {
    return panic(
      `Corpus projection bootstrap inserted ${inserted.length} of ${rows.length} ${family} states`,
    );
  }
  const seqs = inserted.map(
    ({ entityId, createdSeq }) =>
      createdSeq ??
      panic(`Corpus projection state ${entityId} inserted without created_seq`),
  );
  // Seeded so the generation accounts for them; quarantined so nothing
  // projects them until a writer can derive them.
  await quarantineCanonicalInvalidCorpusProjectionStatesTx(tx, {
    family,
    refusals: Array.from(invalid, ([entityId, refused]) => ({
      generation,
      entityId,
      invalid: refused,
    })),
  });
  return {
    status: "advanced",
    claimedCount: rows.length,
    seededCount: inserted.length,
    walkedCount,
    deferredCount,
    entityIds,
    nextAfterEntityId: pageEndEntityId,
    createdSeqs: { first: minOf(seqs), last: maxOf(seqs) },
  };
};

/*
 * The page's source lock. A page reads every source its range touches and
 * holds it to commit, so its lock must not wait on what writers do to a
 * source row all the time: lease renewals, observation orders, checkpoints
 * and totals are plain updates, and a share lock waits on each of them (and
 * a page that waits past its lock timeout is refused whole). A key-share lock
 * waits on none of them, and still keeps the source row from being deleted
 * or re-keyed under the page, which is all the join needs.
 *
 * A source-policy change does not wait on the page either, and does not need
 * to: the page locks every decision it seeds for update, and the sweep that
 * follows a policy change (`reconcileCorpusProjectionDesiredStateTx`) locks
 * each decision for update before it re-derives the decision's states. So for
 * each decision the sweep either runs after the page committed and rewrites
 * what the page wrote from the old policy, or runs before the page locked it
 * and leaves a state the page then finds and skips. Canonical writers keep
 * the share lock: they write the decision, not only its states.
 */

/** The validated options one family's page runs on. */
type FamilyBootstrapOptions<TEntityId extends string> = {
  tx: Transaction;
  generation: string;
  limit: number;
  seedLimit: number;
  afterEntityId: TEntityId | undefined;
};

/** The same list in the same (declared or sorted) order. */
const sameList = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length &&
  left.every((jurisdiction, index) => right[index] === jurisdiction);

/** Both walks visit the same rows. */
const sameWalkScope = (
  left: CorpusIndexCaseLawWalkScope,
  right: CorpusIndexCaseLawWalkScope,
): boolean =>
  (left.countries === null || right.countries === null
    ? left.countries === right.countries
    : sameList(left.countries, right.countries)) &&
  sameList(left.excluded, right.excluded);

/**
 * A walk confined to `jurisdictions` reads, of the generation's scope, only
 * those: the scope's countries among them, or them less its exclusions.
 */
const confineWalkScope = (
  scope: CorpusIndexCaseLawWalkScope,
  jurisdictions: readonly string[] | null,
): CorpusIndexCaseLawWalkScope => {
  if (jurisdictions === null) {
    return scope;
  }
  const { countries, excluded } = scope;
  return {
    countries: jurisdictions.filter(
      (jurisdiction) =>
        (countries === null || countries.includes(jurisdiction)) &&
        !excluded.includes(jurisdiction),
    ),
    excluded: [],
  };
};

type CaseLawBootstrapOptions = Omit<
  FamilyBootstrapOptions<SafeId<"caseLawDecision">>,
  "afterEntityId"
> & {
  order: CaseLawBootstrapWalkOrder;
  /** The jurisdictions a date walk is confined to; null for the whole scope. */
  jurisdictions: readonly string[] | null;
};

type CaseLawBootstrapPage =
  | Exclude<
      CorpusBootstrapPage<SafeId<"caseLawDecision">>,
      { status: "advanced" }
    >
  | (Extract<
      CorpusBootstrapPage<SafeId<"caseLawDecision">>,
      { status: "advanced" }
    > & {
      nextAfterDecisionDate: string;
    });

/**
 * The gate an id-ordered page asks again under the fence. A date walk's own
 * page is how the walks complete, so it does not wait for them.
 */
const idOrderDateWalkGate = (
  tx: Transaction,
  order: CaseLawBootstrapWalkOrder,
  manifest: CorpusIndexManifest,
) =>
  order.type === "id"
    ? {
        pendingDateWalks: async () =>
          await readPendingCorpusIndexDateWalksTx(
            tx,
            { family: "case_law", generation: manifest.generation },
            manifest,
          ),
      }
    : {};

type CaseLawSeedRow = {
  documentId: SafeId<"caseLawDecision">;
  jurisdiction: string;
};

type ReadCaseLawSeedRelationsOptions = {
  rows: readonly CaseLawSeedRow[];
  entityIds: Parameters<typeof lockCaseLawProjectionRepairIdentifiers>[1];
};

/**
 * What a page's decisions are projected with beside their own rows, read once
 * for the page. A decision a read does not answer for is a lost state.
 */
const readCaseLawSeedRelations = async (
  tx: Transaction,
  { rows, entityIds }: ReadCaseLawSeedRelationsOptions,
) => {
  const { identifiersByDecision, invalid: anomalies } =
    groupCaseLawIdentifiersByDecision(
      entityIds,
      await lockCaseLawProjectionRepairIdentifiers(tx, entityIds),
    );
  const vacatedByJurisdiction = await readCaseLawJurisdictionVacatedTx(
    tx,
    rows.map(({ jurisdiction }) => jurisdiction),
  );
  const decisions = rows.map(({ documentId, jurisdiction }) => ({
    id: documentId,
    jurisdiction,
  }));
  const provisionKeysByDecision = await readCaseLawProvisionKeys(tx, decisions);
  const courtSentencesByDecision = await readCaseLawCourtSentences(
    tx,
    decisions,
  );
  const rankingSignalsByDecision = await readCaseLawRankingSignals(
    tx,
    rows.map(({ documentId }) => documentId),
  );
  const relatedOf = ({ documentId, jurisdiction }: CaseLawSeedRow) => {
    const lost = (state: string) =>
      panic(
        `Corpus projection bootstrap lost ${state} for decision ${documentId}`,
      );
    return {
      identifiers:
        identifiersByDecision.get(documentId) ?? lost("identifier state"),
      vacatedFrom: vacatedByJurisdiction.get(jurisdiction) ?? null,
      courtSentences:
        courtSentencesByDecision.get(documentId) ?? lost("court sentences"),
      provisionKeys:
        provisionKeysByDecision.get(documentId) ?? lost("provision keys"),
      rankingSignals:
        rankingSignalsByDecision.get(documentId) ?? lost("ranking signals"),
    };
  };
  return { anomalies, relatedOf };
};

const bootstrapCaseLaw = async ({
  tx,
  generation,
  limit,
  seedLimit,
  order,
  jurisdictions,
}: CaseLawBootstrapOptions): Promise<CaseLawBootstrapPage> => {
  // The rows the generation upserts: a partial generation holds some
  // jurisdictions only, and an erase-only route takes no new rows.
  const declared = requireCorpusIndexManifest("case_law", generation);
  const readScope = async () =>
    confineWalkScope(
      corpusIndexCaseLawWalkScope(
        declared,
        await readCorpusIndexGenerationRouteModesTx(tx, {
          family: "case_law",
          generation,
        }),
      ),
      jurisdictions,
    );
  const scope = await readScope();
  const afterEntityId = (() => {
    switch (order.type) {
      case "id":
        return order.afterId;
      case "decision_date":
        return order.after?.id;
      default:
        order satisfies never;
        return panic(`Unhandled walk order: ${String(order)}`);
    }
  })();
  // Each candidate's order date, so the page can name where it ended.
  const orderDates = new Map<string, string>();
  const projectionConditions = [
    eq(corpusIndexProjectionStates.family, "case_law"),
    eq(corpusIndexProjectionStates.generation, generation),
    eq(corpusIndexProjectionStates.entityId, caseLawDecisions.id),
  ];
  const page = await runCorpusBootstrapPage({
    tx,
    family: "case_law",
    generation,
    seedLimit,
    afterEntityId,
    selectCandidates: async () => {
      const candidates = await lockCaseLawBootstrapCandidateSources(tx, {
        decisions: caseLawDecisions,
        order,
        // The walk never visits (or seeds) a decision the generation does
        // not upsert.
        countries: scope.countries === null ? null : [...scope.countries],
        excludedCountries: [...scope.excluded],
        limit,
      });
      for (const { documentId, orderDate } of candidates) {
        orderDates.set(documentId, orderDate);
      }
      return candidates;
    },
    // A route mode set after the candidates were read and before the page
    // joined the fence: seed nothing, the next page reads the new modes.
    routingChanged: async () => !sameWalkScope(scope, await readScope()),
    ...idOrderDateWalkGate(tx, order, declared),
    lockUnseededRows: async (unseededIds) => {
      const free = await lockFreeCaseLawDecisionRows({
        tx,
        decisionIds: unseededIds,
      });
      return await tx
        .select({
          documentId: caseLawDecisions.id,
          sourceId: caseLawDecisions.sourceId,
          jurisdiction: caseLawDecisions.country,
          language: caseLawDecisions.language,
          documentType: caseLawDecisions.decisionType,
          contentHash: caseLawDecisions.contentHash,
          redactedAt: caseLawDecisions.redactedAt,
          retiredAt: caseLawDecisions.retiredAt,
          caseNumber: caseLawDecisions.caseNumber,
          caseNumberType: caseLawDecisions.caseNumberType,
          court: caseLawDecisions.court,
          courtId: caseLawDecisions.courtId,
          decisionDate: caseLawDecisions.decisionDate,
          ecli: caseLawDecisions.ecli,
          metadata: caseLawDecisions.metadata,
          projectionEpoch: caseLawDecisions.projectionEpoch,
        })
        .from(caseLawDecisions)
        .leftJoin(corpusIndexProjectionStates, allOf(projectionConditions))
        .where(
          and(
            isNull(corpusIndexProjectionStates.entityId),
            inArray(
              caseLawDecisions.id,
              unseededIds.filter((id) => free.has(id)),
            ),
            // Re-checked on the locked row: a decision whose country left
            // the walk after the candidates were read is not seeded.
            caseLawWalkCountryCondition(caseLawDecisions.country, {
              countries: scope.countries,
              excludedCountries: scope.excluded,
            }),
          ),
        )
        .orderBy(asc(caseLawDecisions.id))
        .limit(seedLimit);
    },
    claimProjectionEpochs: async (entityIds) =>
      await setZeroCaseLawProjectionEpochs(tx, entityIds),
    buildDesiredStateValues: async ({
      rows,
      entityIds,
      manifest,
      descriptorOf,
    }) => {
      const { anomalies, relatedOf } = await readCaseLawSeedRelations(tx, {
        rows,
        entityIds,
      });
      const invalid = new Map<string, CorpusProjectionCanonicalInvalid>();
      const values = rows.map((row) => {
        // Through the canonical builder, not a second inline literal: the
        // bootstrap walk and the per-row projection must derive the same
        // input from the same row, and a hand-kept copy drifts field by
        // field as the input grows.
        const seed = corpusProjectionSeedDescriptor(
          manifest,
          caseLawProjectionRow(
            {
              documentId: row.documentId,
              sourceId: row.sourceId,
              jurisdiction: row.jurisdiction,
              language: row.language,
              documentType: row.documentType,
              contentHash: row.contentHash,
              redactedAt: row.redactedAt,
              retiredAt: row.retiredAt,
              caseNumber: row.caseNumber,
              caseNumberType: row.caseNumberType,
              court: row.court,
              courtId: row.courtId,
              decisionDate: row.decisionDate,
              ecli: row.ecli,
              metadata: row.metadata,
              ...relatedOf(row),
              sourceDescriptor: descriptorOf(row.sourceId),
            },
            anomalies.get(row.documentId),
          ),
        );
        if (seed.invalid !== undefined) {
          invalid.set(row.documentId, seed.invalid);
        }
        return buildCorpusIndexProjectionDesiredStateValues({
          subject: { family: "case_law", entityId: row.documentId },
          generation,
          epoch: row.projectionEpoch === 0n ? 1n : row.projectionEpoch,
          descriptor: seed.descriptor,
        });
      });
      return { values, invalid };
    },
  });
  return page.status === "advanced"
    ? {
        ...page,
        nextAfterDecisionDate:
          orderDates.get(page.nextAfterEntityId) ??
          panic(
            `Corpus projection bootstrap lost the order date of decision ${page.nextAfterEntityId}`,
          ),
      }
    : page;
};

const bootstrapLegislation = async ({
  tx,
  generation,
  limit,
  seedLimit,
  afterEntityId,
}: FamilyBootstrapOptions<SafeId<"legislationDocument">>): Promise<
  CorpusBootstrapPage<SafeId<"legislationDocument">>
> => {
  // A generation that records its countries takes no row of another one: the
  // walk neither visits nor seeds it. The record is the manifest's, so it
  // cannot change under the page.
  const countries = corpusIndexUpsertedLegislationCountries(
    requireCorpusIndexManifest("legislation", generation),
  );
  const projectionConditions = [
    eq(corpusIndexProjectionStates.family, "legislation"),
    eq(corpusIndexProjectionStates.generation, generation),
    eq(corpusIndexProjectionStates.entityId, legislationDocuments.id),
  ];
  return await runCorpusBootstrapPage({
    tx,
    family: "legislation",
    generation,
    seedLimit,
    afterEntityId,
    selectCandidates: async () =>
      await lockLegislationBootstrapCandidateSources(tx, {
        sources: legislationSources,
        afterId: afterEntityId,
        countries,
        limit,
      }),
    lockUnseededRows: async (unseededIds) =>
      await tx
        .select({
          ...LEGISLATION_PROJECTION_CANONICAL_COLUMNS,
          projectionEpoch: legislationDocuments.projectionEpoch,
        })
        .from(legislationDocuments)
        .leftJoin(corpusIndexProjectionStates, allOf(projectionConditions))
        .where(
          and(
            isNull(corpusIndexProjectionStates.entityId),
            inArray(legislationDocuments.id, unseededIds),
            // Re-checked on the locked row, as for case law.
            countries === null
              ? undefined
              : inArray(legislationDocuments.country, [...countries]),
          ),
        )
        .orderBy(asc(legislationDocuments.id))
        .limit(seedLimit)
        .for("update", { of: legislationDocuments, skipLocked: true }),
    claimProjectionEpochs: async (entityIds) =>
      await setZeroLegislationProjectionEpochs(tx, entityIds),
    buildDesiredStateValues: ({ rows, manifest, descriptorOf }) => {
      const invalid = new Map<string, CorpusProjectionCanonicalInvalid>();
      const values = rows.map((row) => {
        const seed = corpusProjectionSeedDescriptor(
          manifest,
          legislationProjectionRow({
            ...row,
            sourceDescriptor: descriptorOf(row.sourceId),
          }),
        );
        if (seed.invalid !== undefined) {
          invalid.set(row.documentId, seed.invalid);
        }
        return buildCorpusIndexProjectionDesiredStateValues({
          subject: { family: "legislation", entityId: row.documentId },
          generation,
          epoch: row.projectionEpoch === 0n ? 1n : row.projectionEpoch,
          descriptor: seed.descriptor,
        });
      });
      return { values, invalid };
    },
  });
};

/**
 * Seed one active final generation in a bounded, replay-safe batch. A page is
 * the next `limit` canonical ids after the keyset cursor, and only the ids in
 * that page that still lack a desired state are locked and seeded, so a page
 * costs its limit however much of the corpus is already seeded. The cursor
 * crosses the whole page even when it seeds nothing. Rows skipped because
 * another worker owns them remain eligible for a later null-cursor sweep;
 * callers reset the cursor after range_complete. A busy result never advances
 * the cursor.
 *
 * `seedLimit` bounds the writes as `limit` bounds the reads: a caller that
 * reserves its I/O before the call needs a page over a fresh region to cost
 * no more than it reserved. The page still walks `limit` ids; when its seed
 * budget runs out with gaps left in the range, the cursor advances only to
 * the last id it accounted for, and the next page meets the rest.
 *
 * Every page reads only its own id range, so no page can tell that a
 * generation is fully seeded; complete means the corpus holds no rows at all.
 * A caller concludes a generation is seeded from a whole sweep that claimed
 * nothing and met no busy page.
 *
 * An id-ordered case-law page refuses a generation while a route it walks by
 * date has a walk not begun or under way (`corpus-index-date-walk-gate.ts`),
 * whoever calls it: asked before the page reads a row, and again under the
 * projection fence before it writes one.
 */
export const bootstrapCorpusProjectionDesiredStateBatchTx = async (
  tx: Transaction,
  options: CorpusIndexProjectionBootstrapOptions,
): Promise<CorpusIndexProjectionBootstrapResult> => {
  const limit = validateBootstrapLimit(options.limit);
  const seedLimit = validateBootstrapSeedLimit(options.seedLimit, limit);
  const { generation } = options;
  switch (options.family) {
    case "case_law": {
      if (options.order !== "decision_date") {
        // A route walked by date takes its states in date order first; an
        // id-ordered page would number them by id.
        const walks = await readPendingCorpusIndexDateWalksTx(
          tx,
          { family: "case_law", generation },
          requireCorpusIndexManifest("case_law", generation),
        );
        if (walks.length > 0) {
          return dateWalkPendingResult(generation, walks);
        }
      }
      const page = await bootstrapCaseLaw({
        tx,
        generation,
        limit,
        seedLimit,
        ...(options.order === "decision_date"
          ? {
              order: {
                type: "decision_date",
                after:
                  options.after === undefined
                    ? undefined
                    : { date: options.after.date, id: options.after.entityId },
              },
              jurisdictions: options.jurisdictions,
            }
          : {
              order: { type: "id", afterId: options.afterEntityId },
              jurisdictions: null,
            }),
      });
      if (page.status === "date_walk_pending") {
        return dateWalkPendingResult(generation, page.walks);
      }
      if (page.status !== "advanced") {
        return emptyBootstrapResult(page.status, "case_law", generation);
      }
      return {
        status: "advanced",
        family: "case_law",
        generation,
        claimedCount: page.claimedCount,
        seededCount: page.seededCount,
        walkedCount: page.walkedCount,
        deferredCount: page.deferredCount,
        entityIds: page.entityIds,
        nextAfterEntityId: page.nextAfterEntityId,
        nextAfterDecisionDate: page.nextAfterDecisionDate,
        createdSeqs: page.createdSeqs,
      };
    }
    case "legislation": {
      const page = await bootstrapLegislation({
        tx,
        generation,
        limit,
        seedLimit,
        afterEntityId: options.afterEntityId,
      });
      if (page.status === "date_walk_pending") {
        // No legislation route is walked by date, so no page asks.
        return panic(
          `Legislation page of ${generation} waited for a date walk`,
        );
      }
      if (page.status !== "advanced") {
        return emptyBootstrapResult(page.status, "legislation", generation);
      }
      return {
        status: "advanced",
        family: "legislation",
        generation,
        claimedCount: page.claimedCount,
        seededCount: page.seededCount,
        walkedCount: page.walkedCount,
        deferredCount: page.deferredCount,
        entityIds: page.entityIds,
        nextAfterEntityId: page.nextAfterEntityId,
      };
    }
    default:
      options satisfies never;
      return panic(`Unhandled options: ${String(options)}`);
  }
};
