import { TaggedError } from "better-result";
import { asc, eq } from "drizzle-orm";

import {
  COURT_SENTENCE_LIMITS,
  type CourtSentenceRecord,
} from "@stll/api-contract/case-law-court-sentences";

import { caseLawCourtSentences, caseLawSources } from "@/api/db/schema";
import { captureError } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import {
  jurisdictionHasCourtSentences,
  storedCourtSentences,
} from "@/api/lib/case-law/court-sentences";
import { readCapped } from "@/api/lib/db/read-bounded";
import { allowsDerivedAi } from "@/api/lib/legal-search/corpus-source";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { truncateTextBytes } from "@/api/lib/search/response-text-bounds";

class CourtSentencesOverCapError extends TaggedError(
  "CourtSentencesOverCapError",
)<{ message: string }> {}

/**
 * The legal sentences a court publishes about the decision, each record with
 * its source. The view decides which may be shown.
 */
export const readDecisionCourtSentences = async ({
  tx,
  decisionId,
  jurisdiction,
}: {
  tx: CaseLawPublicReadTransaction;
  decisionId: SafeId<"caseLawDecision">;
  jurisdiction: string;
}): Promise<CourtSentenceRecord[]> => {
  if (!jurisdictionHasCourtSentences(jurisdiction)) {
    return [];
  }
  const read = await readCapped(
    tx
      .select({
        sourceUrl: caseLawCourtSentences.sourceUrl,
        retrievedAt: caseLawCourtSentences.retrievedAt,
        sentences: caseLawCourtSentences.sentences,
        keywords: caseLawCourtSentences.keywords,
        sourceName: caseLawSources.name,
        descriptor: caseLawSources.descriptor,
      })
      .from(caseLawCourtSentences)
      .innerJoin(
        caseLawSources,
        eq(caseLawSources.id, caseLawCourtSentences.sourceId),
      )
      .where(eq(caseLawCourtSentences.hostDecisionId, decisionId))
      .orderBy(
        asc(caseLawCourtSentences.sourceId),
        asc(caseLawCourtSentences.sourceDocumentId),
      ),
    COURT_SENTENCE_LIMITS.records,
  );
  if (read.type === "partial") {
    captureError(
      new CourtSentencesOverCapError({
        message:
          "A decision has more court sentence records than a read returns",
      }),
      handlerErrorContext("decisions.readDecisionCourtSentences", {
        decisionId,
        step: "readDecision.courtSentences",
      }),
    );
  }
  const rows = read.type === "partial" ? read.shown : read.rows;
  return rows.map((row) => {
    const { sentences, keywords } = storedCourtSentences(row);
    return {
      source: {
        name: truncateTextBytes(
          row.descriptor?.attribution ?? row.sourceName,
          COURT_SENTENCE_LIMITS.labelLength,
        ),
        // A cut address opens nothing.
        url:
          row.sourceUrl !== null &&
          row.sourceUrl.length <= COURT_SENTENCE_LIMITS.urlLength
            ? row.sourceUrl
            : null,
      },
      retrievedAt: row.retrievedAt.toISOString(),
      allowsDerivedAi: allowsDerivedAi(row.descriptor),
      sentences: sentences
        .slice(0, COURT_SENTENCE_LIMITS.sentences)
        .map(({ kind, text }) => ({
          kind,
          text: truncateTextBytes(text, COURT_SENTENCE_LIMITS.textLength),
        })),
      keywords: keywords
        .slice(0, COURT_SENTENCE_LIMITS.keywords)
        .map((keyword) =>
          truncateTextBytes(keyword, COURT_SENTENCE_LIMITS.labelLength),
        ),
    };
  });
};
