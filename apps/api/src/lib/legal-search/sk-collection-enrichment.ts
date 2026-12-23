// parser-output-unchanged: [sk-courts] This version invalidates only the separate collection cache. The sk-courts decision parser does not read it.
// parser-output-unchanged: the used bindings and local stream version retain their owners.
export {
  SK_COLLECTION_SERIES,
  SK_COURT_SENTENCES_METADATA_KEY,
  type SkCollectionConnector,
  SkCollectionIssueError,
  type SkCollectionIssue,
  type SkCollectionIssueCache,
  type SkCollectionReadOptions,
  type SkCollectionReadOutcome,
  type SkCollectionSeries,
  type SkCourtIndexCrossCheck,
  type SkCourtIndexDefect,
  type SkCourtIndexEntry,
  type SkCourtIndexFacts,
  type SkCourtIndexHeldDecision,
  type SkCourtIndexJoinOutcome,
  type SkCourtIndexOtherHolder,
  type SkCourtIndexPdfOutcome,
  type SkCourtIndexReadEntry,
  type SkCourtIndexReadOutcome,
  type SkCourtIndexRecord,
  type SkCourtIndexRow,
  type SkCourtIndexRun,
  skCourtIndexRunSchema,
  skCourtSentencesSchema,
} from "@stll/case-law-ingestion-core/sk-collection-enrichment";

/**
 * The largest PDF read from the Slovak courts' own sites, and the largest a
 * decision's text is compared with.
 */
export const SK_COLLECTION_PDF_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Parser version stamped on cached Slovak judicial collection records.
 * Bump when collection parsing output changes.
 */
export const SK_COLLECTION_PARSER_VERSION = 6;

/**
 * Version stamped on a saved walk of the court's decision index. Bump when
 * the records read from a page change; a run saved by another version is
 * started again.
 */
export const SK_COURT_INDEX_VERSION = 2;
