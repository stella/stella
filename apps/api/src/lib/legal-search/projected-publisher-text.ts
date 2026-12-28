import {
  publisherHeadnoteOf,
  publisherKeywordsOf,
  type PublisherSummaryInput,
} from "@/api/lib/case-law/publisher-summary";

export type ProjectedPublisherTextInput = PublisherSummaryInput & {
  /** The courts' own legal sentences about the decision, never text of it. */
  courtSentences: readonly string[];
};

/**
 * What a search copy holds as the decision's headnote: the publisher's own,
 * then each legal sentence the court publishes beside the decision that the
 * headnote does not already hold.
 */
export const projectedHeadnoteOf = ({
  courtSentences,
  ...input
}: ProjectedPublisherTextInput): string | null => {
  const headnote = publisherHeadnoteOf(input);
  const added = courtSentences.filter(
    (sentence) => headnote === null || !headnote.includes(sentence),
  );
  const parts = headnote === null ? added : [headnote, ...added];
  return parts.length === 0 ? null : parts.join("\n\n");
};

/** The headnote, or the classification where there is none. */
export const projectedSummaryOf = (
  input: ProjectedPublisherTextInput,
): string | null => projectedHeadnoteOf(input) ?? publisherKeywordsOf(input);
