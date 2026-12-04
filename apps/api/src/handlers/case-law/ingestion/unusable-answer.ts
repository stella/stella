import { PublisherPageError } from "@stll/case-law-adapters/publisher-page";
import {
  INGESTION_STOP_KIND,
  type IngestionStopKind,
} from "@stll/legal-atlas/ingestion-cycle";
import {
  type UnusableAnswer,
  unusableAnswerVerdict,
} from "@stll/legal-atlas/unusable-answer";

/** How far a wrapped failure is followed to the page reader's own error. */
const MAX_CAUSE_DEPTH = 8;

/**
 * Whether the shared page reader read the publisher's answer and classified
 * it as unusable, through any wrapping the failure gathered on its way. Only
 * that reader decides; nothing else marks an answer unusable.
 */
const isUnusablePublisherAnswer = (failure: unknown): boolean => {
  let current = failure;
  for (
    let depth = 0;
    depth < MAX_CAUSE_DEPTH && current instanceof Error;
    depth += 1
  ) {
    if (current instanceof PublisherPageError) {
      return current.classification === "unusable";
    }
    current = current.cause;
  }
  return false;
};

/**
 * The verdict a failed cycle carries when it stopped on an answer the page
 * reader found unusable: the same answer is expected next time, so the loop
 * backs off longer. A cycle graded otherwise, such as at its deadline,
 * carries none. This is the only maker of the verdict.
 */
export const unusableAnswerStop = (
  stopKind: IngestionStopKind,
  failure: unknown,
): UnusableAnswer | undefined =>
  stopKind === INGESTION_STOP_KIND.ADAPTER_ERROR &&
  isUnusablePublisherAnswer(failure)
    ? unusableAnswerVerdict()
    : undefined;
