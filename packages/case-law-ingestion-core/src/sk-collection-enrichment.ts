// parser-output-unchanged: Decision-index types and schemas are additive; issue records and joins are unchanged.
import { TaggedError } from "better-result";
import type { Result } from "better-result";
import * as v from "valibot";

import type { RawIngestionResult } from "./ingestion-types";

export const SK_COLLECTION_SERIES = {
  NS_R: "ns-r",
  NSS_ZNSS: "nss-znss",
} as const;

export type SkCollectionSeries =
  (typeof SK_COLLECTION_SERIES)[keyof typeof SK_COLLECTION_SERIES];

export type SkCollectionIssue = {
  series: SkCollectionSeries;
  year: number;
  url: string;
};

/** The complete persistence allowlist; no issue bytes or surrounding prose. */
type SkCollectionAnnotation = {
  series: SkCollectionSeries;
  statedNumber: string;
  publicationYear: number;
  legalSentence: string;
  source: { issueUrl: string; page: number };
};

/** These identifiers are transient join input, never a correction to a row. */
export type SkCollectionRecord = {
  annotation: SkCollectionAnnotation;
  target: {
    court: string;
    docket: string;
    ecli: string | null;
    decisionDate: string | null;
  };
};

export type SkCollectionDefect =
  | { type: "needs-ocr"; page: number; statedNumber: string }
  | { type: "unreadable-entry"; page: number; statedNumber: string }
  | { type: "duplicate-number"; page: number; statedNumber: string }
  | { type: "number-year-conflict"; page: number; statedNumber: string };

export type SkCollectionParseOutcome =
  | { status: "parsed"; records: readonly SkCollectionRecord[] }
  | {
      status: "partial";
      records: readonly SkCollectionRecord[];
      defects: readonly SkCollectionDefect[];
    }
  | { status: "needs-ocr"; reason: "before-2010" | "image-only" }
  | { status: "defective"; defects: readonly SkCollectionDefect[] };

/** Persist this small parsed snapshot, never the fetched PDF or its full text. */
export type SkCollectionIssueCache = {
  issue: SkCollectionIssue;
  parserVersion: number;
  etag: string | null;
  lastModified: string | null;
  outcome: SkCollectionParseOutcome;
};

export type SkCollectionReadOutcome =
  | { status: "disabled" }
  | { status: "robots-denied"; issueUrl: string }
  | { status: "unchanged"; cache: SkCollectionIssueCache }
  | { status: "read"; cache: SkCollectionIssueCache };

export type SkCollectionDecision = Pick<
  RawIngestionResult,
  "caseNumber" | "court" | "country"
> & { id: string; ecli: string | null; decisionDate: string | null };

export type SkCollectionJoinOutcome =
  | {
      status: "matched";
      decisionId: string;
      annotation: SkCollectionAnnotation;
    }
  | { status: "unmatched"; record: SkCollectionRecord }
  | {
      status: "ambiguous";
      record: SkCollectionRecord;
      decisionIds: readonly string[];
    };

export class SkCollectionIssueError extends TaggedError(
  "SkCollectionIssueError",
)<{
  message: string;
  issueUrl: string;
  cause?: unknown;
}> {}

export type SkCollectionReadOptions = {
  issue: SkCollectionIssue;
  /** Durable parsed cache supplied by the caller, not an in-process byte cache. */
  cache: SkCollectionIssueCache | null;
  signal?: AbortSignal | undefined;
};

/**
 * One record of the Supreme Administrative Court's decision index. The index
 * annotates a decision the portal source holds; it never supplies its text.
 * Document links are left out because they expire: the ECLI is the record's
 * identity. Keywords and legal sentences each name their source, so either can
 * be withdrawn without the rest of the record.
 */
const skCourtIndexRecordSchema = v.strictObject({
  ecli: v.string(),
  docket: v.string(),
  fileNumber: v.string(),
  decisionDate: v.string(),
  panel: v.string(),
  form: v.string(),
  outcome: v.string(),
  originCourt: v.nullable(v.string()),
  originDocket: v.nullable(v.string()),
  keywords: v.strictObject({
    source: v.literal("court-index"),
    values: v.array(v.string()),
  }),
  issuedUnder: v.nullable(v.string()),
  substantiveProvisions: v.nullable(v.string()),
  proceduralProvisions: v.nullable(v.string()),
  citedCases: v.array(
    v.strictObject({
      section: v.string(),
      type: v.string(),
      stated: v.string(),
      normalized: v.string(),
    }),
  ),
  collection: v.variant("status", [
    v.strictObject({ status: v.literal("not-published") }),
    v.strictObject({ status: v.literal("published"), number: v.string() }),
  ]),
  constitutionalReview: v.variant("status", [
    v.strictObject({ status: v.literal("not-stated") }),
    v.strictObject({ status: v.literal("stated"), docket: v.string() }),
  ]),
  /** The decision's own sentence and the collection's are separate texts. */
  legalSentences: v.array(
    v.strictObject({
      source: v.picklist(["court-index-decision", "court-index-collection"]),
      text: v.string(),
    }),
  ),
  separateOpinion: v.picklist(["stated", "not-stated"]),
  chamber: v.picklist(["ordinary", "grand-or-competence"]),
});

export type SkCourtIndexRecord = v.InferOutput<typeof skCourtIndexRecordSchema>;

/** An identified record whose named publisher fields could not be read. */
const skCourtIndexEntrySchema = v.variant("status", [
  v.strictObject({
    status: v.literal("read"),
    record: skCourtIndexRecordSchema,
  }),
  v.strictObject({
    status: v.literal("unreadable"),
    ecli: v.string(),
    fields: v.array(v.string()),
  }),
]);

export type SkCourtIndexEntry = v.InferOutput<typeof skCourtIndexEntrySchema>;

const SK_COURT_INDEX_DEFECTS = [
  "total-changed",
  "duplicate-ecli",
  "listing-shifted",
  "unidentified-record",
  "unexpected-page",
  "over-limit",
] as const;

export type SkCourtIndexDefect = (typeof SK_COURT_INDEX_DEFECTS)[number];

const pageNumberSchema = v.pipe(v.number(), v.safeInteger(), v.minValue(1));
const totalSchema = v.pipe(v.number(), v.safeInteger(), v.minValue(1));
const passSchema = v.picklist(["collect", "verify"]);

/**
 * The durable state of one walk, saved by the caller after every page. The
 * index pages by offset over a list that can change, so a walk lists it twice
 * and is complete only when both passes name the same decisions.
 */
export const skCourtIndexRunSchema = v.variant("status", [
  v.strictObject({ status: v.literal("not-started"), version: v.number() }),
  v.strictObject({
    status: v.literal("collecting"),
    version: v.number(),
    total: totalSchema,
    nextPage: pageNumberSchema,
    entries: v.array(skCourtIndexEntrySchema),
    unknownFields: v.array(v.string()),
  }),
  v.strictObject({
    status: v.literal("verifying"),
    version: v.number(),
    total: totalSchema,
    nextPage: pageNumberSchema,
    entries: v.array(skCourtIndexEntrySchema),
    unknownFields: v.array(v.string()),
    verified: v.array(v.string()),
  }),
  v.strictObject({
    status: v.literal("complete"),
    version: v.number(),
    total: totalSchema,
    entries: v.array(skCourtIndexEntrySchema),
    unknownFields: v.array(v.string()),
  }),
  v.strictObject({
    status: v.literal("incomplete"),
    version: v.number(),
    defect: v.picklist(SK_COURT_INDEX_DEFECTS),
    pass: passSchema,
    page: pageNumberSchema,
  }),
]);

export type SkCourtIndexRun = v.InferOutput<typeof skCourtIndexRunSchema>;

export type SkCourtIndexReadOutcome =
  | { status: "disabled" }
  | { status: "robots-denied" }
  /** The run was saved by another version of the index reader. */
  | { status: "version-differs"; version: number }
  | { status: "advanced"; run: SkCourtIndexRun };

/** A held decision's identity, as its own source states it. */
export type SkCourtIndexHeldDecision = {
  id: string;
  /** The source holding it; only the portal's decisions can match. */
  adapterKey: string;
  ecli: string | null;
  docket: string;
  fileNumber: string | null;
  decisionDate: string | null;
};

export type SkCourtIndexCrossCheck = {
  field: "docket" | "fileNumber" | "decisionDate";
  index: string;
  held: string | null;
};

type SkCourtIndexIdentity = Pick<
  SkCourtIndexRecord,
  "ecli" | "docket" | "fileNumber" | "decisionDate" | "form"
>;

export type SkCourtIndexOtherHolder = {
  ecli: string;
  decisionId: string;
  adapterKey: string;
};

/** Only `matched` names one decision; every other outcome is for a reader. */
export type SkCourtIndexJoinOutcome =
  | { status: "matched"; ecli: string; decisionId: string }
  | { status: "ambiguous"; ecli: string; decisionIds: readonly string[] }
  | {
      status: "conflicting";
      ecli: string;
      decisionId: string;
      disagreements: readonly SkCourtIndexCrossCheck[];
    }
  /** Docket, file number and date are held, but not under this ECLI. */
  | {
      status: "ecli-differs";
      ecli: string;
      held: readonly { decisionId: string; ecli: string | null }[];
    }
  /** The portal holds no such decision; another source states this ECLI. */
  | {
      status: "held-by-other-source";
      ecli: string;
      held: readonly SkCourtIndexOtherHolder[];
    }
  | ({ status: "not-held" } & SkCourtIndexIdentity)
  | { status: "unreadable"; ecli: string; fields: readonly string[] };

export type SkCollectionConnector = {
  status: "disabled" | "enabled";
  readIssue: (
    options: SkCollectionReadOptions,
  ) => Promise<Result<SkCollectionReadOutcome, SkCollectionIssueError>>;
  /** Reads one page of the decision index and returns the run to save. */
  readIndexPage: (options: {
    run: SkCourtIndexRun;
    signal?: AbortSignal | undefined;
  }) => Promise<Result<SkCourtIndexReadOutcome, SkCollectionIssueError>>;
  join: (
    records: readonly SkCollectionRecord[],
    decisions: readonly SkCollectionDecision[],
  ) => readonly SkCollectionJoinOutcome[];
};
