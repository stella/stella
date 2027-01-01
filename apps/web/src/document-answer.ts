/**
 * What a rendered page says of the thing its address stands for. `degraded`:
 * the page is drawn whole, but what it stands for could not be read right
 * now, and asking again is the fix.
 */
export const DOCUMENT_ANSWER = {
  complete: "complete",
  degraded: "degraded",
} as const;

export type DocumentAnswer =
  (typeof DOCUMENT_ANSWER)[keyof typeof DOCUMENT_ANSWER];

/** The loader data field in which a route states its page's answer. */
export type StatesDocumentAnswer = { documentAnswer: DocumentAnswer };

/**
 * The answer a route's loader data states. Data that states none is
 * degraded, so a loader that forgets the field is never stored.
 */
export const statedDocumentAnswer = (loaderData: unknown): DocumentAnswer =>
  typeof loaderData === "object" &&
  loaderData !== null &&
  "documentAnswer" in loaderData &&
  loaderData.documentAnswer === DOCUMENT_ANSWER.complete
    ? DOCUMENT_ANSWER.complete
    : DOCUMENT_ANSWER.degraded;
