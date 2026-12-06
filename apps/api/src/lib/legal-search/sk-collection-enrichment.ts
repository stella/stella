// parser-output-unchanged: explicit re-exports preserve the owner and all bindings; the stream version remains local.
export {
  SK_COLLECTION_SERIES,
  SkCollectionIssueError,
  type SkCollectionConnector,
  type SkCollectionDecision,
  type SkCollectionDefect,
  type SkCollectionIssue,
  type SkCollectionIssueCache,
  type SkCollectionJoinOutcome,
  type SkCollectionParseOutcome,
  type SkCollectionReadOptions,
  type SkCollectionReadOutcome,
  type SkCollectionRecord,
  type SkCollectionSeries,
} from "@stll/case-law-ingestion-core/sk-collection-enrichment";

/**
 * Parser version stamped on cached Slovak judicial collection records.
 * Bump when collection parsing output changes.
 */
export const SK_COLLECTION_PARSER_VERSION = 5;
