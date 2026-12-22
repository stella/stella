// parser-output-unchanged: [sk-courts] This version invalidates only the separate collection cache. The sk-courts decision parser does not read it.
// parser-output-unchanged: the used bindings and local stream version retain their owners.
export {
  SK_COLLECTION_SERIES,
  SkCollectionIssueError,
  type SkCollectionIssue,
  type SkCollectionIssueCache,
  type SkCollectionReadOptions,
  type SkCollectionReadOutcome,
  type SkCollectionSeries,
  type SkCourtIndexCrossCheck,
  type SkCourtIndexDefect,
  type SkCourtIndexEntry,
  type SkCourtIndexHeldDecision,
  type SkCourtIndexJoinOutcome,
  type SkCourtIndexOtherHolder,
  type SkCourtIndexReadOutcome,
  type SkCourtIndexRecord,
  type SkCourtIndexRun,
  skCourtIndexRunSchema,
} from "@stll/case-law-ingestion-core/sk-collection-enrichment";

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
export const SK_COURT_INDEX_VERSION = 1;
