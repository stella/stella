import { Result } from "better-result";
import { and, eq, inArray } from "drizzle-orm";

import {
  createCaseLawDecisionPath,
  createCaseLawDecisionRouteParams,
} from "@stll/api-contract/case-law-decision-route";
import { PUBLIC_CASE_LAW_PAGE_COUNTRIES } from "@stll/api-contract/case-law-launch-readiness";
import { legalToday } from "@stll/api-contract/public-country-legal-day";
import { statuteAnchorNestingFor } from "@stll/api-contract/statute-anchor-schemes";
import {
  createStatutePath,
  createStatuteRouteParams,
} from "@stll/api-contract/statute-route";
import { provisionHeadingAnchor } from "@stll/legal-ast/provision-preview";

import { caseLawSources, publishedCaseLawDecisions } from "@/api/db/schema";
import { captureError } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import {
  type CaseLawPublicReadDb,
  caseLawPublicReadDb,
  caseLawPublicReadUnderSchemaLane,
} from "@/api/lib/case-law-public-read-db";
import { redistributableCaseLawSourceFor } from "@/api/lib/case-law/redistribution-sql";
import {
  legislationPublicReadDb,
  type LegislationReadDb,
} from "@/api/lib/legislation-public-read-db";
import {
  citedActKey,
  type CorpusActLink,
  readCorpusActLinks,
} from "@/api/lib/library/corpus-act-links";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";

export type StoredDocumentCitationRow = {
  ordinal: number;
  kind: "decision" | "provision";
  rawText: string;
  start: number;
  end: number;
  page: number | null;
  jurisdiction: string | null;
  eli: string | null;
  anchor: string | null;
  resolution: "resolved" | "unresolved" | "ambiguous" | "not_checked";
  decisionId: SafeId<"caseLawDecision"> | null;
  legislationDocumentId: SafeId<"legislationDocument"> | null;
};

export type LinkedDocumentCitation = {
  ordinal: number;
  kind: "decision" | "provision";
  rawText: string;
  start: number;
  end: number;
  page: number | null;
  jurisdiction: string | null;
  resolution: "resolved" | "unresolved" | "ambiguous" | "not_checked";
  decisionId: SafeId<"caseLawDecision"> | null;
  legislationDocumentId: SafeId<"legislationDocument"> | null;
  readerPath: string | null;
};

type PublishedDecisionHit = {
  id: SafeId<"caseLawDecision">;
  country: string;
  court: string;
  language: string | null;
  slug: string | null;
  caseNumber: string;
};

type ReadLinksDependencies = {
  caseLawDb?: CaseLawPublicReadDb;
  legislationDb?: LegislationReadDb;
};

const unlinkedCitation = (
  row: StoredDocumentCitationRow,
  resolution: LinkedDocumentCitation["resolution"],
): LinkedDocumentCitation => ({
  ordinal: row.ordinal,
  kind: row.kind,
  rawText: row.rawText,
  start: row.start,
  end: row.end,
  page: row.page,
  jurisdiction: row.jurisdiction,
  resolution,
  decisionId: null,
  legislationDocumentId: null,
  readerPath: null,
});

const linkCitationRow = (
  row: StoredDocumentCitationRow,
  decisions: ReadonlyMap<
    SafeId<"caseLawDecision">,
    PublishedDecisionHit
  > | null,
  statutes: ReadonlyMap<string, CorpusActLink> | null,
): LinkedDocumentCitation => {
  if (row.resolution !== "resolved") {
    return unlinkedCitation(row, row.resolution);
  }

  if (row.kind === "decision") {
    if (decisions === null) {
      return unlinkedCitation(row, "not_checked");
    }
    const hit =
      row.decisionId === null ? undefined : decisions.get(row.decisionId);
    if (hit === undefined) {
      return unlinkedCitation(row, "unresolved");
    }
    return {
      ordinal: row.ordinal,
      kind: row.kind,
      rawText: row.rawText,
      start: row.start,
      end: row.end,
      page: row.page,
      jurisdiction: row.jurisdiction,
      resolution: "resolved",
      decisionId: hit.id,
      legislationDocumentId: null,
      readerPath: createCaseLawDecisionPath(
        createCaseLawDecisionRouteParams({
          country: hit.country,
          court: hit.court,
          language: hit.language,
          slug: hit.slug,
          caseNumber: hit.caseNumber,
          decisionId: hit.id,
          languageAlternates: null,
        }),
      ),
    };
  }

  if (statutes === null) {
    return unlinkedCitation(row, "not_checked");
  }
  if (row.eli === null || row.jurisdiction === null) {
    return unlinkedCitation(row, "unresolved");
  }
  const link = statutes.get(
    citedActKey({ eli: row.eli, citedOn: legalToday(row.jurisdiction) }),
  );
  if (link === undefined) {
    return unlinkedCitation(row, "unresolved");
  }
  const basePath = createStatutePath(
    createStatuteRouteParams({
      country: link.country,
      documentId: link.documentId,
      eli: link.eli,
      slug: link.slug,
      version: null,
    }),
  );
  const headingAnchor =
    row.anchor === null
      ? null
      : provisionHeadingAnchor(
          row.anchor,
          statuteAnchorNestingFor(link.country),
        );
  return {
    ordinal: row.ordinal,
    kind: row.kind,
    rawText: row.rawText,
    start: row.start,
    end: row.end,
    page: row.page,
    jurisdiction: row.jurisdiction,
    resolution: "resolved",
    decisionId: null,
    legislationDocumentId: link.documentId,
    readerPath:
      headingAnchor === null
        ? basePath
        : `${basePath}#${encodeURIComponent(headingAnchor)}`,
  };
};

/**
 * Build reader links at read time by joining currently published decisions and
 * current statute wordings. A withdrawn or unpublished decision returns no
 * link and no id; a statute link opens the act in its current wording plus the
 * cited provision's heading anchor (matching decision-to-provision links).
 */
export const attachDocumentCitationLinks = async (
  rows: readonly StoredDocumentCitationRow[],
  {
    caseLawDb = caseLawPublicReadDb,
    legislationDb = legislationPublicReadDb,
  }: ReadLinksDependencies = {},
): Promise<LinkedDocumentCitation[]> => {
  if (rows.length === 0) {
    return [];
  }

  const decisionIds = [
    ...new Set(
      rows.flatMap((row) =>
        row.kind === "decision" &&
        row.resolution === "resolved" &&
        row.decisionId !== null
          ? [row.decisionId]
          : [],
      ),
    ),
  ];

  const statuteActs = new Map<string, { eli: string; citedOn: string }>();
  for (const row of rows) {
    if (
      row.kind === "provision" &&
      row.resolution === "resolved" &&
      row.eli !== null &&
      row.jurisdiction !== null
    ) {
      const citedOn = legalToday(row.jurisdiction);
      statuteActs.set(citedActKey({ eli: row.eli, citedOn }), {
        eli: row.eli,
        citedOn,
      });
    }
  }

  const decisionResult =
    decisionIds.length === 0
      ? Result.ok(new Map<SafeId<"caseLawDecision">, PublishedDecisionHit>())
      : await Result.tryPromise(async () => {
          const hits = await caseLawPublicReadUnderSchemaLane(
            caseLawDb,
            async (tx) =>
              await tx
                .select({
                  id: publishedCaseLawDecisions.id,
                  country: publishedCaseLawDecisions.country,
                  court: publishedCaseLawDecisions.court,
                  language: publishedCaseLawDecisions.language,
                  slug: publishedCaseLawDecisions.slug,
                  caseNumber: publishedCaseLawDecisions.caseNumber,
                })
                .from(publishedCaseLawDecisions)
                .innerJoin(
                  caseLawSources,
                  eq(publishedCaseLawDecisions.sourceId, caseLawSources.id),
                )
                .where(
                  and(
                    inArray(publishedCaseLawDecisions.id, decisionIds),
                    inArray(publishedCaseLawDecisions.country, [
                      ...PUBLIC_CASE_LAW_PAGE_COUNTRIES,
                    ]),
                    redistributableCaseLawSourceFor(caseLawSources.descriptor),
                  ),
                )
                .limit(decisionIds.length),
          );
          return new Map(hits.map((hit) => [hit.id, hit]));
        });

  if (decisionResult.isErr()) {
    captureError(
      decisionResult.error,
      handlerErrorContext("documentCitations.readDecisionLinks", {}),
    );
  }

  const statuteResult =
    statuteActs.size === 0
      ? Result.ok(new Map<string, CorpusActLink>())
      : await Result.tryPromise(
          async () =>
            await readCorpusActLinks([...statuteActs.values()], legislationDb),
        );

  if (statuteResult.isErr()) {
    captureError(
      statuteResult.error,
      handlerErrorContext("documentCitations.readStatuteLinks", {}),
    );
  }

  const decisions = decisionResult.isOk() ? decisionResult.value : null;
  const statutes = statuteResult.isOk() ? statuteResult.value : null;
  return rows.map((row) => linkCitationRow(row, decisions, statutes));
};
