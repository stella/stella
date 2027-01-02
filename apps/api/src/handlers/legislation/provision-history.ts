import { panic } from "better-result";
import { eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import * as v from "valibot";

import { numberFromString } from "@stll/api-contract/http-input";
import type { PublicCountrySurface } from "@stll/api-contract/public-country-capability";
import { legalToday } from "@stll/api-contract/public-country-legal-day";
import type { LegalToday } from "@stll/api-contract/public-country-legal-day";
import { statuteAnchorSchemeFor } from "@stll/api-contract/statute-anchor-schemes";
import { wordingDayOf } from "@stll/api-contract/statute-version";
import { mapWithConcurrency } from "@stll/concurrency";
import { provisionAbsence } from "@stll/legal-ast/provision-preview";
import { isWideGap } from "@stll/legal-ast/text-gap";

import { allOf } from "@/api/db/predicates";
import { legislationDocuments, legislationSources } from "@/api/db/schema";
import {
  everyPrintedReading,
  otherGapList,
  readProvision,
  readProvisionBlocks,
} from "@/api/handlers/legislation/provision-text";
import {
  provisionWordingChange,
  type VersionProvisionReading,
} from "@/api/handlers/legislation/provision-wording-change";
import { projectProvisionHistoryItem } from "@/api/handlers/legislation/reader-response";
import {
  selectWorkKey,
  workKeyConditions,
} from "@/api/handlers/legislation/work-key";
import { status } from "@/api/http/status";
import type { SafeId } from "@/api/lib/branded-types";
import {
  paginationCursorSchema,
  paginationLimitSchema,
  resourceIdSchema,
} from "@/api/lib/custom-schema";
import {
  documentMiss,
  provisionMiss,
} from "@/api/lib/legal-search/legal-answer-basis";
import { legislationDocumentStatusToday } from "@/api/lib/legal-search/legislation-current-version";
import { legislationExpressionLabelColumns } from "@/api/lib/legal-search/legislation-expression-label";
import { derivedAiLegislationSource } from "@/api/lib/legal-search/legislation-redistribution";
import {
  UNVERSIONED_SORT_DATE,
  versionSortKey,
} from "@/api/lib/legal-search/legislation-validity-window";
import {
  readVersionBlocks,
  versionAstColumns,
} from "@/api/lib/legal-search/legislation-version-blocks";
import { powerOnLine } from "@/api/lib/legal-search/statute-figure-note";
import type { LegislationReadDb } from "@/api/lib/legislation-public-read-db";
import { LIMITS } from "@/api/lib/limits";
import {
  createCursorPage,
  decodePaginationCursor,
  encodePaginationCursor,
  isDateOnlyPaginationCursorPart,
  isUuidPaginationCursorPart,
} from "@/api/lib/pagination";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import { brandPersistedLegislationDocumentId } from "@/api/lib/safe-id-boundaries";

const HISTORY_READ_STEP = "provisionHistory.corpusAst";

/**
 * A provision anchor in a request path: at most the 256 characters its
 * column stores. Statute parsers mint anchors with no declared character
 * set, so the path bound is in UTF-8 bytes, each percent-encoding to at most
 * three.
 */
export const provisionAnchorParam = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(256),
  v.maxBytes(300),
);

export const provisionHistoryParamsSchema = v.object({
  documentId: resourceIdSchema("legislationDocument"),
  anchor: provisionAnchorParam,
});

export const provisionHistoryQuerySchema = v.object({
  limit: v.optional(
    numberFromString(
      paginationLimitSchema(LIMITS.legislationProvisionHistoryPageSizeMax),
    ),
  ),
  cursor: v.optional(paginationCursorSchema()),
});

type ProvisionHistoryQuery = v.InferOutput<typeof provisionHistoryQuerySchema>;

type ProvisionHistoryOptions = {
  documentId: SafeId<"legislationDocument">;
  anchor: string;
  query: ProvisionHistoryQuery;
  legislationDb: LegislationReadDb;
  /** The surface this read answers for; its country list decides publication. */
  surface: PublicCountrySurface;
  today?: LegalToday;
};

type VersionCursor = {
  validFrom: string;
  id: SafeId<"legislationDocument">;
};

export const decodeProvisionHistoryCursor = (
  cursor: string,
): VersionCursor | null => {
  const parts = decodePaginationCursor(cursor);

  if (parts?.length !== 2) {
    return null;
  }

  const [validFrom, id] = parts;

  if (
    !isDateOnlyPaginationCursorPart(validFrom) ||
    !isUuidPaginationCursorPart(id)
  ) {
    return null;
  }

  return { validFrom, id: brandPersistedLegislationDocumentId(id) };
};

export const encodeProvisionHistoryCursor = (cursor: VersionCursor): string =>
  encodePaginationCursor([cursor.validFrom, cursor.id]);

const versionColumns = () => ({
  ...versionAstColumns(),
  country: legislationDocuments.country,
  slug: legislationDocuments.slug,
  sourceUrl: legislationDocuments.sourceUrl,

  versionValidFrom: legislationDocuments.versionValidFrom,
  versionValidTo: legislationDocuments.versionValidTo,
  // An item's own `status` says whether the provision was read.
  documentStatus: legislationDocumentStatusToday,
  ...legislationExpressionLabelColumns,
  // Displaying a consolidation's wording and feeding it to a model are
  // separate publisher permissions. The reader ignores this; the agent-facing
  // history withholds the text of a version whose source bars derived AI use,
  // so the permission travels with every item instead of being re-queried.
  allowsDerivedAi: derivedAiLegislationSource,
});

/** A version's reading, and whether its whole provision holds a power. */
type HistoryReading =
  | (Extract<VersionProvisionReading, { type: "found" }> & {
      powerOnLine: boolean;
    })
  | Exclude<VersionProvisionReading, { type: "found" }>;

/**
 * One provision's text across the consolidations of its Work, newest window
 * first, so a reader can diff a section without downloading whole statutes.
 *
 * The page walks versions, not occurrences: a version in which the anchor is
 * absent is dropped from `items` while still counting against the page, so
 * the cursor stays a plain keyset over the version order. The addressed
 * document only establishes the Work key: an anchor a later consolidation
 * dropped is still reachable, and "provision not found" is answered once the
 * walk has seen every version of the Work without one occurrence.
 *
 * Each found wording says how it relates to the consolidation just before
 * it (`wordingChange`), compared on the full text rather than the projected
 * one. The page already reads one version past its end for the cursor, so
 * the last item of a page is compared with the first version of the next
 * one at no extra read, and a run of unchanged wording reads the same at any
 * page size. A version whose structure cannot be read is an `unavailable`
 * item: neither it nor its newer neighbour is claimed changed or unchanged,
 * and it is never mistaken for one that lacks the provision.
 */
export const readProvisionHistoryHandler = async ({
  documentId,
  anchor,
  query,
  legislationDb,
  surface,
  today = legalToday,
}: ProvisionHistoryOptions) => {
  const limit = normalizeTenantPageLimit(
    query.limit ?? LIMITS.legislationProvisionHistoryPageSizeDefault,
  );
  let cursor: VersionCursor | null = null;

  if (query.cursor !== undefined) {
    cursor = decodeProvisionHistoryCursor(query.cursor);

    if (cursor === null) {
      return status(400, { message: "Invalid cursor" });
    }
  }

  const versions = await legislationDb(async (tx) => {
    const work = await selectWorkKey(tx, documentId, surface);

    if (work === null) {
      return null;
    }

    const conditions: SQL[] = workKeyConditions(work, surface);

    if (cursor !== null) {
      conditions.push(
        sql`(${versionSortKey(legislationDocuments.versionValidFrom)}, ${legislationDocuments.id}) < (${cursor.validFrom}::date, ${cursor.id}::uuid)`,
      );
    }

    return await tx
      .select(versionColumns())
      .from(legislationDocuments)
      .innerJoin(
        legislationSources,
        eq(legislationSources.id, legislationDocuments.sourceId),
      )
      .where(allOf(conditions))
      .orderBy(
        sql`${versionSortKey(legislationDocuments.versionValidFrom)} desc`,
        sql`${legislationDocuments.id} desc`,
      )
      .limit(limit + 1);
  });

  if (versions === null) {
    return status(404, documentMiss(documentId));
  }

  // One object-storage read per version, bounded rather than one request per
  // item: a page is already capped far below the version page size because
  // each item costs one whole AST.
  const readings = await mapWithConcurrency({
    items: versions,
    limit: LIMITS.legislationProvisionReadConcurrency,
    operation: async (version): Promise<HistoryReading> => {
      const structure = await readVersionBlocks({
        surface,
        row: version,
        legislationDb,
        step: HISTORY_READ_STEP,
      });
      // No structure (unreadable, or a source without a parser) says nothing
      // about whether the provision is there.
      if (structure.type !== "blocks") {
        return { type: "unavailable" };
      }
      const statute = {
        blocks: structure.blocks,
        scheme: statuteAnchorSchemeFor(version.country),
      };
      const read = readProvision(statute, {
        anchorId: anchor,
        day: wordingDayOf(version, today(version.country)),
      });
      const reading = everyPrintedReading(read);
      if (reading !== null) {
        return {
          type: "found",
          reading,
          powerOnLine: powerOnLine({
            country: version.country,
            provisions: [readProvisionBlocks(statute, read)],
          }),
        };
      }
      return provisionAbsence(statute, anchor);
    },
  });

  const page = createCursorPage({
    rows: versions.map((version, index) => ({
      allowsDerivedAi: version.allowsDerivedAi,
      documentId: version.id,
      country: version.country,
      slug: version.slug,
      sourceUrl: version.sourceUrl,

      versionValidFrom: version.versionValidFrom,
      claimCutoff: version.claimCutoff,
      versionValidTo: version.versionValidTo,
      documentStatus: version.documentStatus,
      expressionKind: version.expressionKind,
      windowDisposition: version.windowDisposition,
      windowDispositionBasis: version.windowDispositionBasis,
      reading: readings[index] ?? panic("A history version lost its reading"),
      // The look-ahead row is the next page's first version, so even a
      // page's last item has its older neighbour here; only the oldest
      // version of the Work has none.
      older: readings[index + 1],
    })),
    limit,
    cursorForItem: (item) =>
      encodePaginationCursor([
        item.versionValidFrom ?? UNVERSIONED_SORT_DATE,
        item.documentId,
      ]),
  });

  const items = page.items.flatMap(({ reading, older, ...item }) => {
    switch (reading.type) {
      case "absent":
        return [];
      // The version is there; only whether it has the provision is not known.
      case "unknown":
      case "unavailable":
        return [
          projectProvisionHistoryItem({
            ...item,
            status: "unavailable",
            otherGaps:
              reading.type === "unknown" ? reading.gaps.filter(isWideGap) : [],
          }),
        ];
      case "found":
        return [
          projectProvisionHistoryItem({
            ...item,
            status: "found",
            wordingChange: provisionWordingChange(reading.reading, older),
            text: reading.reading.body.text,
            ...(reading.powerOnLine ? { powerOnLine: true as const } : {}),
            gaps: [...reading.reading.body.gaps],
            otherGaps: otherGapList(reading.reading.otherGaps),
            governingText: reading.reading.governing.map(
              ({ anchor: unitAnchor, body, position }) => ({
                anchor: unitAnchor,
                position,
                text: body.text,
                gaps: [...body.gaps],
              }),
            ),
            ...(reading.reading.governingTruncated
              ? { governingTextTruncated: true as const }
              : {}),
          }),
        ];
      default:
        return panic("Unhandled provision reading", reading satisfies never);
    }
  });

  // Only a first page can establish that no consolidation of the Work carries
  // the anchor. A continuation page sees the older tail alone: versions that
  // predate the provision end a walk that already returned it, so that page
  // is an empty last page, not a missing provision.
  if (
    query.cursor === undefined &&
    items.length === 0 &&
    page.nextCursor === null
  ) {
    return status(
      404,
      provisionMiss(documentId, anchor, {
        type: "absent",
        gaps: readings.flatMap((reading) =>
          reading.type === "absent" ? reading.gaps : [],
        ),
      }),
    );
  }

  return { ...page, items };
};
