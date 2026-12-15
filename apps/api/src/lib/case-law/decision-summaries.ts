import { and, eq } from "drizzle-orm";

import { readDecisionHeadnote } from "@stll/case-law-ingestion-core/decision-text";

import { caseLawSources, publishedCaseLawDecisions } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { publishedDecisionAmong } from "@/api/lib/case-law/decision-id-read";
import { publicDecisionRowColumns } from "@/api/lib/case-law/decision-row-columns";
import { readPublicDecisionLanguageAlternatesByGroup } from "@/api/lib/case-law/language-alternates";
import {
  decisionIdOf,
  type ResolvedDecisionId,
  resolvedDecisionIdsOf,
  resolveDecisionIds,
} from "@/api/lib/case-law/public-subject";
import { redistributableCaseLawSource } from "@/api/lib/case-law/redistribution";
import { storedCitationCountOf } from "@/api/lib/case-law/stored-citation-count";
import { decisionTextWithheldReason } from "@/api/lib/legal-search/corpus-source";

type ReadPublicDecisionSummariesOptions = {
  caseLawDb: CaseLawPublicReadDb;
  decisionIds: readonly SafeId<"caseLawDecision">[];
};

const selectSummaryRows = (
  tx: CaseLawPublicReadTransaction,
  ids: readonly ResolvedDecisionId[],
) =>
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
    .where(and(publishedDecisionAmong(ids), redistributableCaseLawSource))
    .limit(ids.length);

/**
 * The row-level facts of named decisions, in the shape the public list and
 * search return, so a client can merge them with search hits. Read through the
 * public gate: a decision whose source may not be redistributed is absent.
 * Each named id reads through the resolver: an absorbed row's id carries the
 * facts of the decision it went into, under `requestedId`, so two ids of one
 * decision give two entries with one `id`.
 */
export const readPublicDecisionSummaries = async ({
  caseLawDb,
  decisionIds,
}: ReadPublicDecisionSummariesOptions) => {
  if (decisionIds.length === 0) {
    return [];
  }
  const { resolutions, rows: found } = await caseLawDb(
    async (tx) => {
      const resolved = await resolveDecisionIds(tx, decisionIds);
      return {
        resolutions: [...resolved.values()],
        rows: await selectSummaryRows(tx, resolvedDecisionIdsOf(resolved)),
      };
    },
    { isolation: "repeatable-read" },
  );
  const byId = new Map(found.map((row) => [row.id, row]));
  const rows = resolutions.flatMap(({ requestedId, decisionId }) => {
    const row = byId.get(decisionIdOf(decisionId));
    return row === undefined ? [] : [{ ...row, requestedId }];
  });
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
    requestedId: row.requestedId,
    id: row.id,
    caseNumber: row.caseNumber,
    caseNumberType: row.caseNumberType,
    slug: row.slug,
    ecli: row.ecli,
    court: row.court,
    country: row.country,
    language: row.language,
    languageAlternates: alternatesByGroupKey.alternatesFor(
      row.languageGroupKey,
    ),
    decisionDate: row.decisionDate,
    decisionType: row.decisionType,
    sourceUrl: row.sourceUrl,
    headnote: readDecisionHeadnote({
      headnote: row.headnote,
      keywords: row.keywords,
    }),
    textWithheldReason: decisionTextWithheldReason(row.sourceDescriptor),
    citationCount: storedCitationCountOf(row.citationCount),
    createdAt: row.createdAt.toISOString(),
  }));
};
