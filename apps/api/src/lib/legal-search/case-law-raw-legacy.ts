import { panic } from "better-result";

import type { ScopedDb } from "@/api/db/safe-db-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  RAW_LAYOUT_MODE,
  RAW_LAYOUT_ROW_OUTCOME,
  reconcileCaseLawRawLayoutPage,
} from "@/api/lib/legal-search/case-law-raw-layout";
import type { RawLayoutPageResult } from "@/api/lib/legal-search/case-law-raw-layout";
import { liveLegacyReferenceQuery } from "@/api/lib/legal-search/case-law-raw-sweeps";
import {
  isLegacyCaseLawRawKey,
  legacyCaseLawRawPrefix,
} from "@/api/lib/legal-search/raw-source-storage";
import { listS3ObjectPage } from "@/api/lib/s3";

/**
 * Dry-run inspection of one source's objects in the older, source-wide raw
 * layout. Reports decisions of the source that still point into that layout,
 * checks decisions' unpacked payloads, and lists the older-layout keys held
 * in object storage. Writes nothing and deletes nothing.
 */

const LEGACY_REFERENCE_HOLDER = {
  DECISION: "decision",
  /** Its text is withdrawn, and the layout pass does not move it. */
  WITHDRAWN_DECISION: "withdrawn-decision",
} as const;

type LegacyReference = {
  holder: (typeof LEGACY_REFERENCE_HOLDER)[keyof typeof LEGACY_REFERENCE_HOLDER];
  id: string;
  key: string;
};

type CensusCounts = RawLayoutPageResult["counts"];

export type LegacyRawSweepResult =
  | {
      type: "refused";
      /** A live decision of the source still points into the older layout. */
      reason: "pointer";
      census: null;
      /** The first such rows. */
      references: LegacyReference[];
    }
  | {
      type: "refused";
      /** A payload names a file outside its own prefix or could not be checked. */
      reason: "payload";
      census: CensusCounts;
      /** The first decisions the pass could not vouch for. */
      reported: RawLayoutPageResult["reported"];
    }
  | {
      type: "listed";
      census: CensusCounts;
      legacyObjects: number;
      /** A live decision of the source pointed into the older layout while this ran. */
      referencedAfter: boolean;
    };

type ListLegacyRawSourceOptions = {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  signal: AbortSignal;
  /** Rows one page reads. */
  pageLimit?: number;
  /** Called for each older-layout key listed in object storage. */
  onLegacyKey?: (key: string) => void;
};

const LIST_PAGE_KEYS = 1000;

/** Rows a refusal names, of each kind; counts include all rows. */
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
  signal,
  pageLimit = 500,
  onLegacyKey,
}: ListLegacyRawSourceOptions): Promise<LegacyRawSweepResult> => {
  const readReferences = async (limit: number): Promise<LegacyReference[]> =>
    (
      await scopedDb(
        async (tx) => await liveLegacyReferenceQuery(tx, { sourceId, limit }),
      )
    ).map((row) => ({
      holder:
        row.textWithdrawnAt === null
          ? LEGACY_REFERENCE_HOLDER.DECISION
          : LEGACY_REFERENCE_HOLDER.WITHDRAWN_DECISION,
      id: row.id,
      key: row.key ?? panic("A legacy reference names no key"),
    }));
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
  if (
    census.migrated > 0 ||
    census.overtaken > 0 ||
    census.unmovable > 0 ||
    census.dangling > 0 ||
    census.retry > 0
  ) {
    return {
      type: "refused",
      reason: "payload",
      census,
      reported,
    };
  }

  const prefix = legacyCaseLawRawPrefix(sourceId);
  const listLegacy = async (
    startAfter: string | null,
    counted: number,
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
    for (const key of legacy) {
      onLegacyKey?.(key);
    }
    const last = page.objects.at(-1)?.key;
    return page.truncated && last !== undefined
      ? await listLegacy(last, counted + legacy.length)
      : counted + legacy.length;
  };
  const legacyObjects = await listLegacy(null, 0);
  return {
    type: "listed",
    census,
    legacyObjects,
    referencedAfter: (await readReferences(1)).length > 0,
  };
};

/** What a dry-run refusal tells the operator for each kind of decision row. */
const REFERENCE_ADVICE = {
  [LEGACY_REFERENCE_HOLDER.DECISION]:
    "Decisions that point outside their own raw prefix. Run `rows --apply` first:",
  [LEGACY_REFERENCE_HOLDER.WITHDRAWN_DECISION]:
    "Withdrawn decisions that point outside their own raw prefix. No pass moves them while their text is withdrawn:",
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
    "Refused: stored rows still name objects of this source's older layout.",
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
