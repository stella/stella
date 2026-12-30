// parser-output-unchanged: The field names and their lookup serve the reader. No parser reads them.
export const SUPPLEMENT_PIECE_IDS = {
  legalSentence: "supplement-legal-sentence",
  abstract: "supplement-abstract",
  summary: "supplement-summary",
} as const;

export type SupplementField =
  (typeof SUPPLEMENT_PIECE_IDS)[keyof typeof SUPPLEMENT_PIECE_IDS];

export const READER_TEXT_FIELDS = [
  "body",
  SUPPLEMENT_PIECE_IDS.legalSentence,
  SUPPLEMENT_PIECE_IDS.summary,
  SUPPLEMENT_PIECE_IDS.abstract,
] as const;
export type ReaderTextField = (typeof READER_TEXT_FIELDS)[number];

export const supplementFieldOf = (anchorId: string) =>
  Object.values(SUPPLEMENT_PIECE_IDS).find((field) => {
    const prefix = `${field}:`;
    return (
      anchorId.startsWith(prefix) &&
      /^(?:0|[1-9]\d*)$/u.test(anchorId.slice(prefix.length))
    );
  });
