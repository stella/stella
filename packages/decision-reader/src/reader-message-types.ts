import type { ReaderAiDisclosureMessageKey } from "@stll/api-contract/ai-disclosure";

/** One sentence per kind of missing words, and the links beside it. */
type TextGapMessageKey =
  | "statutes.textGap.picture"
  | "statutes.textGap.table"
  | "statutes.textGap.formula"
  | "statutes.textGap.characters"
  | "statutes.textGap.unclearBoundary"
  | "statutes.textGap.separateFile"
  | "statutes.textGap.leftOut"
  | "statutes.textGap.amendsOtherAct"
  | "statutes.textGap.printedElsewhere"
  | "statutes.textGap.noteOnly"
  | "statutes.textGap.nothingPrinted"
  | "statutes.textGap.titlePageOnly"
  | "statutes.textGap.missingInSource"
  | "statutes.textGap.missingInSourcePart"
  | "statutes.textGap.mostOfAct"
  | "statutes.textGap.other"
  | "statutes.textGap.openOfficialText"
  | "statutes.textGap.openFile";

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
  | "caseLaw.viewer.aiWordsTitle"
  | "caseLaw.viewer.aiWordsDetail"
  | "caseLaw.viewer.courtWordsNotPart"
  | "caseLaw.viewer.courtWordsTitle"
  | "aiDisclosure.title"
  | "statutes.wordingVersionUnknown"
  | "common.openInSidePanel"
  | "common.openInStella"
  | "inspector.external.openOriginal"
  | "caseLaw.citation.notInStella"
  | "statutes.provisionTextUnavailable"
  | TextGapMessageKey
  | "statutes.showCitedPartOnly"
  | "statutes.showFullProvision"
  // Every reader disclosure context, so a reader context added to the
  // contract cannot ship until each host that renders the reader carries its
  // sentence.
  | ReaderAiDisclosureMessageKey;
