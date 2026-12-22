import { and, desc, eq } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import type { PublicCountrySurface } from "@stll/api-contract/public-country-capability";

import { allOf } from "@/api/db/predicates";
import { legislationDocuments, legislationSources } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import {
  publishedLegislationCountryFor,
  publishedLegislationDocumentFor,
} from "@/api/lib/legal-search/legislation-redistribution";
import {
  eligibleExpression,
  legislationVersionRef,
  notWithdrawn,
  versionSortKey,
  windowAppliesToday,
} from "@/api/lib/legal-search/legislation-validity-window";
import type { LegislationReadTransaction } from "@/api/lib/legislation-public-read-db";

const documentRef = legislationVersionRef(legislationDocuments);

/**
 * What identifies a Work across its consolidations: the source, ELI and
 * language triple the unique indexes are built on. Two Expressions share a
 * Work exactly when these three match.
 */
export type LegislationWorkKey = {
  sourceId: SafeId<"legislationSource">;
  eli: string;
  language: string;
};

/**
 * The Work one Expression belongs to, or null when the document does not
 * exist or its source is not cleared for redistribution. Every read that
 * walks a Work's versions starts here, so "not found" means the same thing
 * on all of them.
 */
export const selectWorkKey = async (
  tx: LegislationReadTransaction,
  documentId: SafeId<"legislationDocument">,
  surface: PublicCountrySurface,
): Promise<LegislationWorkKey | null> => {
  const [work] = await tx
    .select({
      sourceId: legislationDocuments.sourceId,
      eli: legislationDocuments.eli,
      language: legislationDocuments.language,
    })
    .from(legislationDocuments)
    .innerJoin(
      legislationSources,
      eq(legislationSources.id, legislationDocuments.sourceId),
    )
    .where(
      and(
        eq(legislationDocuments.id, documentId),
        publishedLegislationDocumentFor(surface),
      ),
    )
    .limit(1);

  return work ?? null;
};

/** Restricts a `legislation_documents` scan to one Work. */
export const workKeyConditions = (
  work: LegislationWorkKey,
  surface: PublicCountrySurface,
): SQL[] => [
  publishedLegislationCountryFor(legislationDocuments.country, surface),
  eq(legislationDocuments.sourceId, work.sourceId),
  eq(legislationDocuments.eli, work.eli),
  eq(legislationDocuments.language, work.language),
];

/**
 * The consolidation a Work's bare address shows: the one in force today, and
 * only when none is (a repealed act, one not yet effective) the latest the
 * corpus holds. The newest window is the wrong default for a live act, since
 * a published amendment makes a future consolidation the newest months before
 * it applies.
 *
 * One query both the reader route and the version listing use, so the page a
 * bare link opens and the version the listing marks as its default cannot
 * disagree.
 *
 * Ranked eligible-and-in-force, then eligible, then newest: a version that
 * cannot apply (never in force, an inconsistent window) is the default only
 * for a Work with nothing else, so its page still opens, labelled. A
 * withdrawn version is never the default; it stays openable by its id.
 */
export const selectDefaultVersionId = async (
  tx: LegislationReadTransaction,
  work: LegislationWorkKey,
  surface: PublicCountrySurface,
): Promise<SafeId<"legislationDocument"> | null> => {
  const [version] = await tx
    .select({ id: legislationDocuments.id })
    .from(legislationDocuments)
    .where(
      allOf([...workKeyConditions(work, surface), notWithdrawn(documentRef)]),
    )
    .orderBy(
      desc(windowAppliesToday(documentRef)),
      desc(eligibleExpression(documentRef)),
      desc(versionSortKey(legislationDocuments.versionValidFrom)),
      desc(legislationDocuments.id),
    )
    .limit(1);

  return version?.id ?? null;
};
