/** Namespaces used only by dark reference-coordinate and container APIs. */
export const READER_TEXT_FIELDS = [
  "body",
  "supplement-legal-sentence",
  "supplement-summary",
  "supplement-abstract",
] as const;
export type ReaderTextField = (typeof READER_TEXT_FIELDS)[number];
