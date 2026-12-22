import type { ReaderAiDisclosureMessageKey } from "@stll/api-contract/ai-disclosure";

export type ReaderMessageKey =
  | "statutes.diffRemoved"
  | "statutes.diffInserted"
  | "common.copyLink"
  | "common.copied"
  | "common.back"
  | "common.loading"
  | "caseLaw.viewer.legalSentence"
  | "caseLaw.viewer.abstract"
  | "folio.comment"
  | "legalReader.annotations.highlight"
  | "caseLaw.reader.headMatter"
  | "caseLaw.reader.imagePlaceholder"
  | "caseLaw.reader.otherEdition"
  | "caseLaw.reader.searchAdaptation"
  | "caseLaw.notesFilter.ai"
  | "common.court"
  | "statutes.wordingVersionUnknown"
  | "common.openInSidePanel"
  | "common.openInStella"
  | "inspector.external.openOriginal"
  | "caseLaw.citation.notInStella"
  | "statutes.provisionTextUnavailable"
  | "statutes.showCitedPartOnly"
  | "statutes.showFullProvision"
  // Every reader disclosure context, so a reader context added to the
  // contract cannot ship until each host that renders the reader carries its
  // sentence.
  | ReaderAiDisclosureMessageKey;
