import { and, eq, inArray } from "drizzle-orm";

import { readDecisionHeadnote } from "@stll/case-law-ingestion-core/decision-text";

import { caseLawSources, publishedCaseLawDecisions } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { servedCitationCount } from "@/api/lib/case-law/decision-citation-tracking";
import { publicDecisionRowColumns } from "@/api/lib/case-law/decision-row-columns";
import { readPublicDecisionLanguageAlternatesByGroup } from "@/api/lib/case-law/language-alternates";
import { redistributableCaseLawSource } from "@/api/lib/case-law/redistribution";
import { decisionTextWithheldReason } from "@/api/lib/legal-search/corpus-source";

type ReadPublicDecisionSummariesOptions = {
  caseLawDb: CaseLawPublicReadDb;
  decisionIds: readonly SafeId<"caseLawDecision">[];
};

/**
 * The row-level facts of named decisions, in the shape the public list and
 * search return, so a client can merge them with search hits. Read through the
 * public gate: a decision whose source may not be redistributed is absent.
 */
export const readPublicDecisionSummaries = async ({
  caseLawDb,
  decisionIds,
}: ReadPublicDecisionSummariesOptions) => {
  if (decisionIds.length === 0) {
    return [];
  }
  const rows = await caseLawDb((tx) =>
    tx
      .select({
        ...publicDecisionRowColumns(),
        sourceDescriptor: caseLawSources.descriptor,
      })
      .from(publishedCaseLawDecisions)
      .innerJoin(
        caseLawSources,
        eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
      )
      .where(
        and(
          inArray(publishedCaseLawDecisions.id, [...decisionIds]),
          redistributableCaseLawSource,
        ),
      )
      .limit(decisionIds.length),
  );
  const languageGroupKeys = [
    ...new Set(
      rows
        .map((row) => row.languageGroupKey)
        .filter((value): value is string => value !== null),
    ),
  ];
  const alternatesByGroupKey =
    await readPublicDecisionLanguageAlternatesByGroup({
      caseLawDb,
      languageGroupKeys,
    });

  return rows.map((row) => ({
    id: row.id,
    caseNumber: row.caseNumber,
    caseNumberType: row.caseNumberType,
    slug: row.slug,
    ecli: row.ecli,
    court: row.court,
    country: row.country,
    language: row.language,
    languageAlternates: alternatesByGroupKey.alternatesFor({
      id: row.id,
      languageGroupKey: row.languageGroupKey,
    }),
    decisionDate: row.decisionDate,
    decisionType: row.decisionType,
    sourceUrl: row.sourceUrl,
    headnote: readDecisionHeadnote({
      headnote: row.headnote,
      keywords: row.keywords,
    }),
    textWithheldReason: decisionTextWithheldReason(row.sourceDescriptor),
    citationCount: servedCitationCount({
      country: row.country,
      count: row.citationCount,
    }),
    createdAt: row.createdAt.toISOString(),
  }));
};
