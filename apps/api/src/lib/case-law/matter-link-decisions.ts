import { eq, sql } from "drizzle-orm";

import { caseLawSources, publishedCaseLawDecisions } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { publishedDecisionAmong } from "@/api/lib/case-law/decision-id-read";
import { decisionTextShownSql } from "@/api/lib/case-law/decision-text-availability";
import {
  decisionIdOf,
  type ResolvedDecisionId,
  resolvedDecisionIdsOf,
  resolveDecisionIds,
} from "@/api/lib/case-law/public-subject";

import {
  publisherHeadnoteMetadataSql,
  publisherKeywordsMetadataSql,
} from "./publisher-summary";
import { redistributableCaseLawSource } from "./redistribution";

const selectLinkedDecisions = async (
  tx: CaseLawPublicReadTransaction,
  ids: readonly ResolvedDecisionId[],
) =>
  ids.length === 0
    ? []
    : await tx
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
          headnote: sql<string | null>`CASE WHEN ${redistributableCaseLawSource}
          AND ${decisionTextShownSql(publishedCaseLawDecisions)}
          THEN ${publisherHeadnoteMetadataSql(publishedCaseLawDecisions.metadata)}
        END`,
          keywords: sql<
            string[] | null
          >`CASE WHEN ${redistributableCaseLawSource}
          AND ${decisionTextShownSql(publishedCaseLawDecisions)}
          THEN ${publisherKeywordsMetadataSql(publishedCaseLawDecisions.metadata)}
        END`,
        })
        .from(publishedCaseLawDecisions)
        .innerJoin(
          caseLawSources,
          eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
        )
        .where(publishedDecisionAmong(ids))
        .limit(ids.length);

/**
 * The decisions matter links name, each as `linkedId`, the id the link
 * saved. Each id reads through the resolver: a link saved on an absorbed row
 * reads the decision the row went into, in the same snapshot.
 */
export const readMatterLinkDecisions = async (
  caseLawDb: CaseLawPublicReadDb,
  ids: readonly SafeId<"caseLawDecision">[],
) => {
  if (ids.length === 0) {
    return [];
  }
  return await caseLawDb(
    async (tx) => {
      const resolutions = await resolveDecisionIds(tx, ids);
      const byId = new Map(
        (
          await selectLinkedDecisions(tx, resolvedDecisionIdsOf(resolutions))
        ).map((row) => [row.decisionId, row]),
      );
      return [...resolutions.values()].flatMap(
        ({ requestedId, decisionId }) => {
          const row = byId.get(decisionIdOf(decisionId));
          return row === undefined ? [] : [{ ...row, linkedId: requestedId }];
        },
      );
    },
    { isolation: "repeatable-read" },
  );
};
