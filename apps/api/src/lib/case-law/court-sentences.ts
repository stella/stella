import { panic } from "better-result";
import * as v from "valibot";

import type { CourtSentenceKind } from "@stll/api-contract/case-law-court-sentences";
import { IMPORT_SOURCE_MANIFESTS } from "@stll/case-law-ingestion-core/adapter-manifest";
import { skCourtSentencesSchema } from "@stll/case-law-ingestion-core/sk-collection-enrichment";

import { COURT_SENTENCE_SOURCE_KEYS } from "@/api/lib/case-law/court-sentences-sql";

const SENTENCE_JURISDICTIONS: ReadonlySet<string> = new Set(
  COURT_SENTENCE_SOURCE_KEYS.map((key) => IMPORT_SOURCE_MANIFESTS[key].country),
);

/** Whether a decision of the jurisdiction can have them; elsewhere no query is due. */
export const jurisdictionHasCourtSentences = (jurisdiction: string): boolean =>
  SENTENCE_JURISDICTIONS.has(jurisdiction);

type StoredSentence = v.InferOutput<
  typeof skCourtSentencesSchema.entries.legalSentences
>[number];

const KIND_OF_SOURCE = {
  "court-index-decision": "decision",
  "court-index-collection": "collection",
} as const satisfies Record<StoredSentence["source"], CourtSentenceKind>;

const storedSchema = v.object({
  sentences: skCourtSentencesSchema.entries.legalSentences,
  keywords: skCourtSentencesSchema.entries.keywords.entries.values,
});

/** One stored record's sentences and keywords, in the publisher's order. */
export type StoredCourtSentences = {
  sentences: { kind: CourtSentenceKind; text: string }[];
  keywords: string[];
};

/**
 * Read a record's two stored columns. The attachment write validated them by
 * the same schema, so anything else is a broken invariant.
 */
export const storedCourtSentences = (row: {
  sentences: unknown;
  keywords: unknown;
}): StoredCourtSentences => {
  const parsed = v.safeParse(storedSchema, row);
  if (!parsed.success) {
    return panic("A stored court sentence record does not match its schema");
  }
  return {
    sentences: parsed.output.sentences.map(({ source, text }) => ({
      kind: KIND_OF_SOURCE[source],
      text,
    })),
    keywords: parsed.output.keywords,
  };
};
