/**
 * How the pipeline checks that a parsed decision kept the publisher's text.
 *
 * The check compares a decision's blocks against text taken from what the
 * publisher served, its stored `sourceRaw` and original sidecar bytes, never
 * against anything the parser produced. A parser that validated itself could only report loss
 * after the point it chose to compare from: text dropped while selecting
 * the body, decoding a field or splitting paragraphs would be invisible,
 * because the comparison text had already lost it too.
 *
 * So every source declares its projection here, one per source, and the
 * pipeline runs the oracle once for every decision a parser built. A
 * projection reads `sourceRaw` and original sidecar bytes independently;
 * the `retention-source-independence`
 * lint rule keeps parser modules and AST builders out of the projection
 * modules, which is what makes the two implementations independent.
 */
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  validateAst,
  ValidationSource,
} from "@stll/case-law-parsers/validate-ast";

export type RetentionProjectionContext = {
  readonly sourceRawObjects: NonNullable<IngestionResult["sourceRawObjects"]>;
  /** The source rows the document stores as further editions, if any. */
  readonly furtherEditionRowIds?: ReadonlySet<string> | undefined;
};

/**
 * The oracle's tolerances and source handling, as the projection states
 * them. The source policy is not among them: it is how the oracle reads a
 * source on both sides, shared with the parser, so the registry
 * (`retention-sources.ts`) supplies it and projections stay independent of
 * it.
 */
type RetentionCheckOptions = Pick<
  NonNullable<Parameters<typeof validateAst>[2]>,
  | "hyphenatedLineBreaks"
  | "maxMissingWords"
  | "minRetainedPct"
  | "wordComparisonText"
  | "wordBoundaries"
>;

/**
 * Why one stored record carries no publisher text to compare against. A
 * projection answers per record: one source can serve full text for some
 * decisions and metadata alone for others.
 */
export const RETENTION_TEXT_ABSENCE = {
  /** The publisher served the record without any decision text. */
  NOT_PUBLISHED: "not-published",
  /** The text lives in a document the pipeline stores apart (a PDF). */
  SEPARATE_DOCUMENT: "separate-document",
  /**
   * The publisher's file is larger than a projection reads within its budget
   * (`PDF_PROJECTION_MAX_BYTES`). Extracting it would hold the process for
   * seconds, so the decision is stored unchecked and the skip is logged.
   */
  OVER_CHECK_BUDGET: "over-check-budget",
} as const;

export type RetentionTextAbsence =
  (typeof RETENTION_TEXT_ABSENCE)[keyof typeof RETENTION_TEXT_ABSENCE];

/** Why a source's stored raw cannot be read as the projection expects. */
export const RETENTION_PROJECTION_FAILURE = {
  /** The isolated projection could not complete; not a verdict on the file. */
  WORKER_FAILED: "projection-worker-failed",
  /** The stored raw is not the envelope the source writes (bad JSON, say). */
  UNREADABLE_ENVELOPE: "unreadable-envelope",
  /** The envelope parses but lacks the part that holds the decision text. */
  MISSING_TEXT_PART: "missing-text-part",
  /**
   * The text part holds a publisher file (a Word package, an RTF) that does
   * not open as that format, so no text can be read from it.
   */
  UNREADABLE_DOCUMENT: "unreadable-document",
  /** No text is read, and some markup could not be told from printed signs. */
  UNSETTLED_MARKUP: "unsettled-markup",
} as const;

type RetentionProjectionFailure =
  (typeof RETENTION_PROJECTION_FAILURE)[keyof typeof RETENTION_PROJECTION_FAILURE];

/** What in a stored raw may have hidden words from both readings of it. */
export const RETENTION_SUSPECT = {
  /**
   * A start tag far longer than tags are. One that lost a closing quote holds
   * the words up to the next quote, for the parser and the projection alike.
   */
  OVERLONG_TAG: "overlong-tag",
  /**
   * A text printing too many signs that look like tags to tell which are. The
   * parser and the projection both pass over it.
   */
  UNSETTLED_MARKUP: "unsettled-markup",
} as const;

/** One kind of suspect, and how many of it a stored raw holds. */
export type RetentionSuspect = {
  readonly suspect: (typeof RETENTION_SUSPECT)[keyof typeof RETENTION_SUSPECT];
  readonly count: number;
};

/**
 * What a projection read from one stored raw. An unreadable raw is an
 * outcome rather than an error: the check is telemetry, and the decision is
 * stored either way, so the pipeline reports the declared reason and moves on.
 */
export type RetentionProjection =
  | {
      readonly type: "source";
      /** The text of the document's primary edition. */
      readonly source: ValidationSource;
      /**
       * The text of each row the document stores as a further edition. It is
       * compared with that edition alone, so text missing from the primary
       * one is a loss wherever else the document holds it.
       */
      readonly furtherEditions?:
        | readonly {
            readonly sourceRowId: string;
            readonly source: ValidationSource;
          }[]
        | undefined;
      readonly options?: RetentionCheckOptions | undefined;
      /** Kinds the raw holds at least one of. */
      readonly suspects?: readonly RetentionSuspect[] | undefined;
    }
  | { readonly type: "no-text"; readonly reason: RetentionTextAbsence }
  | {
      readonly type: "unreadable";
      readonly reason: RetentionProjectionFailure;
    };

/**
 * Why a source builds no parsed document at all, so no decision of it is
 * ever checked.
 */
export const RETENTION_UNPARSED_REASON = {
  /** The source stores listing metadata; a separate drain fetches documents. */
  METADATA_ONLY: "metadata-only",
  /** A seeded source no adapter or importer declares. */
  UNREGISTERED_SOURCE: "unregistered-source",
} as const;

type RetentionUnparsedReason =
  (typeof RETENTION_UNPARSED_REASON)[keyof typeof RETENTION_UNPARSED_REASON];

export type RetentionPolicy =
  | {
      readonly type: "checked";
      /**
       * Asynchronous because some stored raws hold a publisher file (a PDF
       * inside the envelope) whose text only an asynchronous reader can
       * extract. Sidecar bytes are supplied as independent source context.
       */
      readonly project: (
        sourceRaw: string,
        context: RetentionProjectionContext,
      ) => Promise<RetentionProjection>;
    }
  | { readonly type: "unparsed"; readonly reason: RetentionUnparsedReason };
