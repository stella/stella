import { isUnusablePublisherAnswer } from "@stll/case-law-ingestion-core/publisher-page";
import type { HeldDocumentMarker } from "@stll/case-law-ingestion-core/read-outcome";
import {
  INGESTION_STOP_KIND,
  type IngestionStopKind,
} from "@stll/legal-atlas/ingestion-cycle";
import {
  type UnusableAnswer,
  unusableAnswerVerdict,
} from "@stll/legal-atlas/unusable-answer";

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

/**
 * The verdict a held-document cycle carries: the marker keeps the page
 * reader's classification of the read that held the document, never the
 * verdict itself, so it is made again here from that classification. A marker
 * without one carries none.
 */
export const heldAnswerStop = ({
  stopKind,
  answerClassification,
}: HeldDocumentMarker): UnusableAnswer | undefined =>
  stopKind === INGESTION_STOP_KIND.ADAPTER_ERROR &&
  answerClassification === "unusable"
    ? unusableAnswerVerdict()
    : undefined;
