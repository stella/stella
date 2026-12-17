import { Result } from "better-result";
import { and, desc, eq, inArray, or } from "drizzle-orm";

import { isCaseLawJurisdiction } from "@stll/api-contract/case-law-jurisdictions";
import type {
  LibraryCitationEvidence,
  LibraryCitationRelation,
  LibraryWorkKind,
} from "@stll/api-contract/library";

import type { SafeDbError } from "@/api/db/safe-db-types";
import {
  libraryCitationOccurrences,
  libraryEditions,
  libraryEditorialCoverages,
  librarySections,
  libraryWorks,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  provisionAnchorLineage,
  provisionAnchorSubtreeSql,
} from "@/api/lib/case-law/provision-anchor-lineage";
import { savedAddressIds } from "@/api/lib/case-law/saved-decision-addresses";
import type { SavedDecisionAddresses } from "@/api/lib/case-law/saved-decision-addresses";

import { normalizeLibraryEli } from "./extract-citations";

/** Structural runner accepting both production SafeDb and PGlite test SafeDb. */
type SafeReadRunner = <T>(
  callback: (tx: Pick<Transaction, "select">) => Promise<T>,
) => Promise<Result<T, SafeDbError>>;

type LibraryBacklinkMatchKind =
  "editorial_coverage" | "heading_commentary" | "citation_occurrence";

export type LibraryBacklinkItem = {
  workId: SafeId<"libraryWork">;
  workTitle: string;
  workKind: LibraryWorkKind;
  authors: string[];
  editionId: SafeId<"libraryEdition">;
  editionLabel: string;
  publicationYear: number | null;
  editorialCutoffDate: string | null;
  sectionId: SafeId<"librarySection">;
  sectionSlug: string;
  sectionTitle: string;
  matchKind: LibraryBacklinkMatchKind;
  relation: LibraryCitationRelation;
  evidence: LibraryCitationEvidence | null;
  rawText: string | null;
  blockAnchorId: string | null;
  matchedAnchor: string | null;
  occurrenceCount: number;
};

const MATCH_RANK: Record<LibraryBacklinkMatchKind, number> = {
  editorial_coverage: 0,
  heading_commentary: 1,
  citation_occurrence: 2,
};

const DEFAULT_BACKLINKS_LIMIT = 25;
const MAX_BACKLINKS_LIMIT = 50;

const clampLimit = (limit: number | undefined): number =>
  Math.max(1, Math.min(limit ?? DEFAULT_BACKLINKS_LIMIT, MAX_BACKLINKS_LIMIT));

type CoverageBacklinkRow = {
  workId: SafeId<"libraryWork">;
  workTitle: string;
  workKind: LibraryWorkKind;
  authors: string[];
  editionId: SafeId<"libraryEdition">;
  editionLabel: string;
  publicationYear: number | null;
  editorialCutoffDate: string | null;
  sectionId: SafeId<"librarySection">;
  sectionSlug: string;
  sectionTitle: string;
  matchedAnchor: string;
};

type OccurrenceBacklinkRow = Omit<CoverageBacklinkRow, "matchedAnchor"> & {
  relation: LibraryCitationRelation;
  evidence: LibraryCitationEvidence;
  rawText: string;
  blockAnchorId: string;
  matchedAnchor: string | null;
};

const mergeAndRankProvisionBacklinks = (
  coverageRows: readonly CoverageBacklinkRow[],
  occurrenceRows: readonly OccurrenceBacklinkRow[],
  limit: number,
): LibraryBacklinkItem[] => {
  const bySection = new Map<string, LibraryBacklinkItem>();

  for (const row of coverageRows) {
    const key = `${row.editionId}:${row.sectionId}`;
    if (!bySection.has(key)) {
      bySection.set(key, {
        ...row,
        matchKind: "editorial_coverage",
        relation: "comments_on",
        evidence: null,
        rawText: null,
        blockAnchorId: null,
        occurrenceCount: 1,
      });
    }
  }

  for (const row of occurrenceRows) {
    const key = `${row.editionId}:${row.sectionId}`;
    const candidateKind: LibraryBacklinkMatchKind =
      row.relation === "comments_on"
        ? "heading_commentary"
        : "citation_occurrence";
    const existing = bySection.get(key);
    if (existing === undefined) {
      bySection.set(key, {
        ...row,
        matchKind: candidateKind,
        occurrenceCount: 1,
      });
    } else {
      existing.occurrenceCount += 1;
      if (MATCH_RANK[candidateKind] < MATCH_RANK[existing.matchKind]) {
        existing.matchKind = candidateKind;
        existing.relation = row.relation;
        existing.evidence = row.evidence;
        existing.rawText = row.rawText;
        existing.blockAnchorId = row.blockAnchorId;
      }
    }
  }

  return [...bySection.values()]
    .toSorted((a, b) => {
      const rankDiff = MATCH_RANK[a.matchKind] - MATCH_RANK[b.matchKind];
      if (rankDiff !== 0) {
        return rankDiff;
      }
      return (b.publicationYear ?? 0) - (a.publicationYear ?? 0);
    })
    .slice(0, limit);
};

/**
 * Finds internal library commentaries and reference sections that cover or cite
 * a statutory provision (exact anchor, descendant subdivisions, or ancestor
 * parent provisions) for the caller's organization.
 */
export const findLibraryBacklinksForProvision = async ({
  safeDb,
  organizationId,
  jurisdiction,
  eli,
  anchor,
  limit,
}: {
  safeDb: SafeReadRunner;
  organizationId: SafeId<"organization">;
  jurisdiction: string;
  eli: string;
  anchor: string;
  limit?: number | undefined;
}): Promise<Result<LibraryBacklinkItem[], SafeDbError>> => {
  const normalizedEli = normalizeLibraryEli(eli);
  const cappedLimit = clampLimit(limit);
  const normalizedJurisdiction = jurisdiction.toUpperCase();
  const ancestors = isCaseLawJurisdiction(normalizedJurisdiction)
    ? provisionAnchorLineage({
        jurisdiction: normalizedJurisdiction,
        anchor,
      })
    : [anchor];

  const coverageAnchorMatch = isCaseLawJurisdiction(normalizedJurisdiction)
    ? or(
        provisionAnchorSubtreeSql(
          libraryEditorialCoverages.targetProvisionAnchor,
          { jurisdiction: normalizedJurisdiction, anchor },
        ),
        inArray(libraryEditorialCoverages.targetProvisionAnchor, ancestors),
      )
    : eq(libraryEditorialCoverages.targetProvisionAnchor, anchor);

  const occurrenceAnchorMatch = isCaseLawJurisdiction(normalizedJurisdiction)
    ? or(
        provisionAnchorSubtreeSql(
          libraryCitationOccurrences.targetProvisionAnchor,
          { jurisdiction: normalizedJurisdiction, anchor },
        ),
        inArray(libraryCitationOccurrences.targetProvisionAnchor, ancestors),
      )
    : eq(libraryCitationOccurrences.targetProvisionAnchor, anchor);

  const fetched = await safeDb(async (tx) => {
    const coverageRows = await tx
      .select({
        workId: libraryWorks.id,
        workTitle: libraryWorks.title,
        workKind: libraryWorks.workKind,
        authors: libraryWorks.authors,
        editionId: libraryEditions.id,
        editionLabel: libraryEditions.editionLabel,
        publicationYear: libraryEditions.publicationYear,
        editorialCutoffDate: libraryEditions.editorialCutoffDate,
        sectionId: librarySections.id,
        sectionSlug: librarySections.slug,
        sectionTitle: librarySections.title,
        matchedAnchor: libraryEditorialCoverages.targetProvisionAnchor,
      })
      .from(libraryEditorialCoverages)
      .innerJoin(
        libraryEditions,
        and(
          eq(libraryEditions.id, libraryEditorialCoverages.editionId),
          eq(libraryEditions.organizationId, organizationId),
        ),
      )
      .innerJoin(
        libraryWorks,
        and(
          eq(libraryWorks.id, libraryEditions.workId),
          eq(libraryWorks.organizationId, organizationId),
        ),
      )
      .innerJoin(
        librarySections,
        and(
          eq(librarySections.editionId, libraryEditions.id),
          eq(librarySections.revisionId, libraryEditions.activeRevisionId),
          eq(librarySections.slug, libraryEditorialCoverages.sectionSlug),
          eq(librarySections.organizationId, organizationId),
        ),
      )
      .where(
        and(
          eq(libraryEditorialCoverages.organizationId, organizationId),
          eq(
            libraryEditorialCoverages.targetJurisdiction,
            normalizedJurisdiction,
          ),
          eq(libraryEditorialCoverages.targetEli, normalizedEli),
          coverageAnchorMatch,
        ),
      )
      .orderBy(desc(libraryEditions.publicationYear))
      .limit(cappedLimit);

    const occurrenceRows = await tx
      .select({
        workId: libraryWorks.id,
        workTitle: libraryWorks.title,
        workKind: libraryWorks.workKind,
        authors: libraryWorks.authors,
        editionId: libraryEditions.id,
        editionLabel: libraryEditions.editionLabel,
        publicationYear: libraryEditions.publicationYear,
        editorialCutoffDate: libraryEditions.editorialCutoffDate,
        sectionId: librarySections.id,
        sectionSlug: librarySections.slug,
        sectionTitle: librarySections.title,
        relation: libraryCitationOccurrences.relation,
        evidence: libraryCitationOccurrences.evidence,
        rawText: libraryCitationOccurrences.rawText,
        blockAnchorId: libraryCitationOccurrences.blockAnchorId,
        matchedAnchor: libraryCitationOccurrences.targetProvisionAnchor,
      })
      .from(libraryCitationOccurrences)
      .innerJoin(
        libraryEditions,
        and(
          eq(libraryEditions.id, libraryCitationOccurrences.editionId),
          eq(
            libraryEditions.activeRevisionId,
            libraryCitationOccurrences.revisionId,
          ),
          eq(libraryEditions.organizationId, organizationId),
        ),
      )
      .innerJoin(
        libraryWorks,
        and(
          eq(libraryWorks.id, libraryEditions.workId),
          eq(libraryWorks.organizationId, organizationId),
        ),
      )
      .innerJoin(
        librarySections,
        and(
          eq(librarySections.id, libraryCitationOccurrences.sectionId),
          eq(librarySections.organizationId, organizationId),
        ),
      )
      .where(
        and(
          eq(libraryCitationOccurrences.organizationId, organizationId),
          eq(libraryCitationOccurrences.targetKind, "statute_provision"),
          eq(
            libraryCitationOccurrences.targetJurisdiction,
            normalizedJurisdiction,
          ),
          eq(libraryCitationOccurrences.targetEli, normalizedEli),
          occurrenceAnchorMatch,
        ),
      )
      .orderBy(desc(libraryEditions.publicationYear))
      .limit(cappedLimit * 6);

    return { coverageRows, occurrenceRows };
  });

  if (Result.isError(fetched)) {
    return fetched;
  }

  return Result.ok(
    mergeAndRankProvisionBacklinks(
      fetched.value.coverageRows,
      fetched.value.occurrenceRows,
      cappedLimit,
    ),
  );
};

/**
 * Finds internal library sections that cite a specific public court decision
 * for the caller's organization. A stored citation names the id it was
 * resolved to, so the decision is named by every id whose saved records
 * belong on it (`SavedDecisionAddresses`).
 */
export const findLibraryBacklinksForDecision = async ({
  safeDb,
  organizationId,
  decision,
  limit,
}: {
  safeDb: SafeReadRunner;
  organizationId: SafeId<"organization">;
  decision: SavedDecisionAddresses;
  limit?: number | undefined;
}): Promise<Result<LibraryBacklinkItem[], SafeDbError>> => {
  const cappedLimit = clampLimit(limit);

  const fetched = await safeDb(async (tx) =>
    tx
      .select({
        workId: libraryWorks.id,
        workTitle: libraryWorks.title,
        workKind: libraryWorks.workKind,
        authors: libraryWorks.authors,
        editionId: libraryEditions.id,
        editionLabel: libraryEditions.editionLabel,
        publicationYear: libraryEditions.publicationYear,
        editorialCutoffDate: libraryEditions.editorialCutoffDate,
        sectionId: librarySections.id,
        sectionSlug: librarySections.slug,
        sectionTitle: librarySections.title,
        relation: libraryCitationOccurrences.relation,
        evidence: libraryCitationOccurrences.evidence,
        rawText: libraryCitationOccurrences.rawText,
        blockAnchorId: libraryCitationOccurrences.blockAnchorId,
      })
      .from(libraryCitationOccurrences)
      .innerJoin(
        libraryEditions,
        and(
          eq(libraryEditions.id, libraryCitationOccurrences.editionId),
          eq(
            libraryEditions.activeRevisionId,
            libraryCitationOccurrences.revisionId,
          ),
          eq(libraryEditions.organizationId, organizationId),
        ),
      )
      .innerJoin(
        libraryWorks,
        and(
          eq(libraryWorks.id, libraryEditions.workId),
          eq(libraryWorks.organizationId, organizationId),
        ),
      )
      .innerJoin(
        librarySections,
        and(
          eq(librarySections.id, libraryCitationOccurrences.sectionId),
          eq(librarySections.organizationId, organizationId),
        ),
      )
      .where(
        and(
          eq(libraryCitationOccurrences.organizationId, organizationId),
          eq(libraryCitationOccurrences.targetKind, "case_law_decision"),
          inArray(
            libraryCitationOccurrences.targetDecisionId,
            savedAddressIds(decision),
          ),
        ),
      )
      .orderBy(desc(libraryEditions.publicationYear))
      .limit(cappedLimit * 6),
  );

  if (Result.isError(fetched)) {
    return fetched;
  }

  const bySection = new Map<string, LibraryBacklinkItem>();
  for (const row of fetched.value) {
    const key = `${row.editionId}:${row.sectionId}`;
    const existing = bySection.get(key);
    if (existing === undefined) {
      bySection.set(key, {
        workId: row.workId,
        workTitle: row.workTitle,
        workKind: row.workKind,
        authors: row.authors,
        editionId: row.editionId,
        editionLabel: row.editionLabel,
        publicationYear: row.publicationYear,
        editorialCutoffDate: row.editorialCutoffDate,
        sectionId: row.sectionId,
        sectionSlug: row.sectionSlug,
        sectionTitle: row.sectionTitle,
        matchKind: "citation_occurrence",
        relation: row.relation,
        evidence: row.evidence,
        rawText: row.rawText,
        blockAnchorId: row.blockAnchorId,
        matchedAnchor: null,
        occurrenceCount: 1,
      });
    } else {
      existing.occurrenceCount += 1;
    }
  }

  return Result.ok([...bySection.values()].slice(0, cappedLimit));
};
