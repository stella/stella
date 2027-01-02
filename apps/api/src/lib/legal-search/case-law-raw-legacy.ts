import type { ScopedDb } from "@/api/db/safe-db-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  RAW_LAYOUT_MODE,
  RAW_LAYOUT_ROW_OUTCOME,
  reconcileCaseLawRawLayoutPage,
} from "@/api/lib/legal-search/case-law-raw-layout";
import type { RawLayoutPageResult } from "@/api/lib/legal-search/case-law-raw-layout";
import {
  LEGACY_REFERENCE_HOLDER,
  listLegacyReferences,
} from "@/api/lib/legal-search/case-law-raw-sweeps";
import type { LegacyReference } from "@/api/lib/legal-search/case-law-raw-sweeps";
import {
  deleteRawKeys,
  isLegacyCaseLawRawKey,
  legacyCaseLawRawPrefix,
} from "@/api/lib/legal-search/raw-source-storage";
import { listS3ObjectPage } from "@/api/lib/s3";

/**
 * Deletes one source's objects in the older, source-wide raw layout, once a
 * census proves no decision that is not erased needs any of them. Whatever it
 * cannot prove refuses the sweep.
 *
 * Those objects are addressed by content, so one of them may be named by
 * any decision of the source, through its pointer or through a file its
 * payload names. The proof is therefore about the whole source and is read,
 * not assumed: every pointer, a withdrawn decision's included, is pack-owned
 * or inside its own prefix, no publisher identity or supplement keeps a key
 * of the older layout, and each unpacked payload is stored, is the one its
 * key names, and names only stored files in its own prefix. Only
 * then is every key of the older layout under the source deleted. The
 * pointers are checked once more afterwards, so a writer that re-used the
 * older layout while this ran is reported rather than silently broken.
 *
 * Nothing live may still be writing the older layout while this runs: every
 * writer of it must have been replaced first.
 */

export const LEGACY_RAW_SWEEP_MODE = {
  /** Prove, count, delete nothing. */
  PLAN: "plan",
  APPLY: "apply",
} as const;

type LegacyRawSweepMode =
  (typeof LEGACY_RAW_SWEEP_MODE)[keyof typeof LEGACY_RAW_SWEEP_MODE];

type CensusCounts = RawLayoutPageResult["counts"];

export type LegacyRawSweepResult =
  | {
      type: "refused";
      /** A stored row names a key outside its own prefix and the pack layout. */
      reason: "pointer";
      census: null;
      /** The first such rows of each kind. */
      references: LegacyReference[];
    }
  | {
      type: "refused";
      /**
       * A payload names a file outside its own prefix, is absent or names one
       * that is, could not be read, or cannot be told to be the one that was
       * stored.
       */
      reason: "payload";
      census: CensusCounts;
      /** The first decisions the census could not vouch for. */
      reported: RawLayoutPageResult["reported"];
    }
  | {
      type: "swept";
      mode: LegacyRawSweepMode;
      census: CensusCounts;
      legacyObjects: number;
      /** An unpacked live pointer outside its own prefix appeared during the sweep. */
      referencedAfter: boolean;
    };

type SweepLegacyRawSourceOptions = {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  mode: LegacyRawSweepMode;
  signal: AbortSignal;
  /** Rows one census page reads. */
  pageLimit?: number;
};

const LIST_PAGE_KEYS = 1000;

/** Rows a refusal names, of each kind; a census counts them all. */
const MAX_REPORTED_ROWS = 100;

type SourceCensus = {
  counts: CensusCounts;
  reported: RawLayoutPageResult["reported"];
};

const emptyCounts = (): CensusCounts => ({
  current: 0,
  packed: 0,
  migrated: 0,
  overtaken: 0,
  unmovable: 0,
  dangling: 0,
  retry: 0,
  copies: 0,
});

/** Account for every live payload, reading unpacked payloads for file references. */
const censusSource = async ({
  scopedDb,
  sourceId,
  pageLimit,
  signal,
}: {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  pageLimit: number;
  signal: AbortSignal;
}): Promise<SourceCensus> => {
  const counts = emptyCounts();
  const reported: SourceCensus["reported"] = [];
  const walk = async (
    cursor: SafeId<"caseLawDecision"> | null,
  ): Promise<SourceCensus> => {
    const page = await reconcileCaseLawRawLayoutPage({
      scopedDb,
      cursor,
      limit: pageLimit,
      mode: RAW_LAYOUT_MODE.PLAN,
      sourceId,
      readEveryPayload: true,
      signal,
    });
    for (const outcome of Object.values(RAW_LAYOUT_ROW_OUTCOME)) {
      counts[outcome] += page.counts[outcome];
    }
    counts.copies += page.counts.copies;
    for (const row of page.reported) {
      if (reported.length < MAX_REPORTED_ROWS) {
        reported.push(row);
      }
    }
    if (page.counts.retry > 0 || page.resumeAfter === null) {
      return { counts, reported };
    }
    return await walk(page.resumeAfter);
  };
  return await walk(null);
};

export const sweepCaseLawLegacyRawSource = async ({
  scopedDb,
  sourceId,
  mode,
  signal,
  pageLimit = 500,
}: SweepLegacyRawSourceOptions): Promise<LegacyRawSweepResult> => {
  const readReferences = async (limit: number): Promise<LegacyReference[]> =>
    await scopedDb(
      async (tx) => await listLegacyReferences(tx, { sourceId, limit }),
    );
  const references = await readReferences(MAX_REPORTED_ROWS);
  if (references.length > 0) {
    return { type: "refused", reason: "pointer", census: null, references };
  }
  const { counts: census, reported } = await censusSource({
    scopedDb,
    sourceId,
    pageLimit,
    signal,
  });
  // A row the census would still move, could not move, could not read, or
  // found without an object it names may need a legacy object; only rows
  // proven to name their own, stored objects let the sweep go ahead.
  if (
    census.migrated > 0 ||
    census.unmovable > 0 ||
    census.dangling > 0 ||
    census.retry > 0
  ) {
    return { type: "refused", reason: "payload", census, reported };
  }

  const prefix = legacyCaseLawRawPrefix(sourceId);
  const sweep = async (
    startAfter: string | null,
    swept: number,
  ): Promise<number> => {
    signal.throwIfAborted();
    const page = await listS3ObjectPage({
      prefix,
      startAfter,
      delimiter: "/",
      maxKeys: LIST_PAGE_KEYS,
      signal,
    });
    const legacy = page.objects
      .map(({ key }) => key)
      .filter((key) => isLegacyCaseLawRawKey(key, sourceId));
    if (mode === LEGACY_RAW_SWEEP_MODE.APPLY) {
      await deleteRawKeys(legacy, signal);
    }
    const last = page.objects.at(-1)?.key;
    return page.truncated && last !== undefined
      ? await sweep(last, swept + legacy.length)
      : swept + legacy.length;
  };
  const legacyObjects = await sweep(null, 0);
  return {
    type: "swept",
    mode,
    census,
    legacyObjects,
    referencedAfter: (await readReferences(1)).length > 0,
  };
};

/** What a refusal tells the operator for each kind of row that causes it. */
const REFERENCE_ADVICE = {
  [LEGACY_REFERENCE_HOLDER.DECISION]:
    "Decisions that point outside their own raw prefix. Run `rows --apply` first:",
  [LEGACY_REFERENCE_HOLDER.WITHDRAWN_DECISION]:
    "Withdrawn decisions that point outside their own raw prefix. No pass moves them while their text is withdrawn:",
  [LEGACY_REFERENCE_HOLDER.IDENTITY]:
    "Publisher identities that name an object of the older layout. `rows` does not move them:",
  [LEGACY_REFERENCE_HOLDER.SUPPLEMENT]:
    "Supplements that name an object of the older layout. `rows` does not move them:",
} as const satisfies Record<LegacyReference["holder"], string>;

/** A refusal as the operator reads it: why, then each row it names. */
export const legacyRawSweepRefusalLines = (
  refusal: Extract<LegacyRawSweepResult, { type: "refused" }>,
): string[] => {
  if (refusal.reason === "payload") {
    return [
      `Refused: a payload of this source names, or may name, a file outside its own prefix (${JSON.stringify(refusal.census)}).`,
      ...refusal.reported.map(({ outcome, decisionId, detail }) =>
        [outcome, decisionId, ...(detail === undefined ? [] : [detail])].join(
          "\t",
        ),
      ),
    ];
  }
  return [
    "Refused: stored rows of this source still name objects of the older layout.",
    ...Object.values(LEGACY_REFERENCE_HOLDER).flatMap((holder) => {
      const rows = refusal.references.filter((row) => row.holder === holder);
      return rows.length === 0
        ? []
        : [
            REFERENCE_ADVICE[holder],
            ...rows.map(({ id, key }) => [holder, id, key].join("\t")),
          ];
    }),
  ];
};
