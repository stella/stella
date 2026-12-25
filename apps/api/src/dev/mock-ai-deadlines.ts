// The mock model's answer when a document is searched for deadlines
// (apps/api/src/lib/scouts/document-deadlines.ts). It answers from the
// request, so a deadline a screen shows proves which text reached the model.

import type { ExtractedDeadline } from "@/api/lib/scouts/document-deadlines.logic";

const DUTY =
  /\b(?:must|shall) (?<duty>[^.\n]+?) by (?<dueDate>\d{4}-\d{2}-\d{2})/gu;
const CONFIDENCE = 0.9;

/** One deadline for every "must <duty> by <ISO date>" in the document. */
export const mockDeadlines = (request: string): ExtractedDeadline[] =>
  [...request.matchAll(DUTY)].flatMap(({ 0: quote, groups }) => {
    const duty = groups?.["duty"];
    const dueDate = groups?.["dueDate"];
    return duty === undefined || dueDate === undefined
      ? []
      : [
          {
            label: `${duty.charAt(0).toUpperCase()}${duty.slice(1)}`,
            dueDate,
            quote,
            confidence: CONFIDENCE,
          },
        ];
  });
