import { and, eq, inArray, sql } from "drizzle-orm";

import { caseLawSources, publishedCaseLawDecisions } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { decisionTextShownSql } from "@/api/lib/case-law/decision-text-availability";

import {
  publisherHeadnoteMetadataSql,
  publisherKeywordsMetadataSql,
} from "./publisher-summary";
import { redistributableCaseLawSource } from "./redistribution";
import { withdrawnReferenceSql } from "./withdrawn-copies";

export const readMatterLinkDecisions = async (
  caseLawDb: CaseLawPublicReadDb,
  ids: readonly SafeId<"caseLawDecision">[],
) => {
  if (ids.length === 0) {
    return [];
  }
  return await caseLawDb((tx) => {
    const showSummary = and(
      redistributableCaseLawSource,
      decisionTextShownSql(publishedCaseLawDecisions),
      sql`NOT ${withdrawnReferenceSql(tx, publishedCaseLawDecisions.id)}`,
    );
    return tx
      .select({
        decisionId: publishedCaseLawDecisions.id,
        caseNumber: publishedCaseLawDecisions.caseNumber,
        slug: publishedCaseLawDecisions.slug,
        ecli: publishedCaseLawDecisions.ecli,
        court: publishedCaseLawDecisions.court,
        country: publishedCaseLawDecisions.country,
        language: publishedCaseLawDecisions.language,
        languageGroupKey: publishedCaseLawDecisions.languageGroupKey,
        decisionDate: publishedCaseLawDecisions.decisionDate,
        decisionType: publishedCaseLawDecisions.decisionType,
        citationCount: publishedCaseLawDecisions.citationCount,
        descriptor: caseLawSources.descriptor,
        // Publisher text follows the source's terms, exactly as the search
        // hit does: a source that withholds redistribution contributes the
        // row's own facts and no borrowed prose.
        // Read from the decision's text as well: none while it is not shown.
        headnote: sql<string | null>`CASE WHEN ${showSummary}
          THEN ${publisherHeadnoteMetadataSql(publishedCaseLawDecisions.metadata)}
        END`,
        keywords: sql<string[] | null>`CASE WHEN ${showSummary}
          THEN ${publisherKeywordsMetadataSql(publishedCaseLawDecisions.metadata)}
        END`,
      })
      .from(publishedCaseLawDecisions)
      .innerJoin(
        caseLawSources,
        eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
      )
      .where(and(inArray(publishedCaseLawDecisions.id, [...ids])))
      .limit(ids.length);
  });
};
