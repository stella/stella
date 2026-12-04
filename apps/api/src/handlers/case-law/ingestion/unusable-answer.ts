import { PublisherPageError } from "@stll/case-law-adapters/publisher-page";
import {
  INGESTION_STOP_KIND,
  type IngestionStopKind,
} from "@stll/legal-atlas/ingestion-cycle";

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
 * Whether a failed cycle stopped on an answer the page reader found unusable:
 * the same answer is expected next time, so the loop backs off longer. A
 * cycle graded otherwise, such as at its deadline, is not.
 */
export const isUnusableAnswerStop = (
  stopKind: IngestionStopKind,
  failure: unknown,
): boolean =>
  stopKind === INGESTION_STOP_KIND.ADAPTER_ERROR &&
  isUnusablePublisherAnswer(failure);
