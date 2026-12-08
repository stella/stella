// parser-output-unchanged: the used bindings and local stream version retain their owners.
export {
  SK_COLLECTION_SERIES,
  SkCollectionIssueError,
  type SkCollectionIssue,
  type SkCollectionIssueCache,
  type SkCollectionReadOptions,
  type SkCollectionReadOutcome,
  type SkCollectionSeries,
} from "@stll/case-law-ingestion-core/sk-collection-enrichment";

/**
 * Parser version stamped on cached Slovak judicial collection records.
 * Bump when collection parsing output changes.
 */
export const SK_COLLECTION_PARSER_VERSION = 5;
