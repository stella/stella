import * as v from "valibot";

import { toPlainText } from "@stll/case-law-ingestion-core/plain-text";
import { DECISION_PRIMARY_REFERENCE_TYPES } from "@stll/legal-ast/decision-identifier";
import { persistedDecisionSectionsSchema } from "@stll/legal-ast/document-types";

import type { NewDecisionRowColumns } from "@/api/handlers/case-law/ingestion/pipeline/decision-row-columns";
import { decisionFallbackState } from "@/api/lib/case-law/fallback-decision-identity";
import { persistedCorpusAstSchema } from "@/api/lib/legal-search/corpus-ast";
import { PACK_MEMBER_KINDS } from "@/api/lib/legal-search/corpus-pack";

/**
 * A decision a bulk source names by the publisher's id holds no fallback
 * identity; its columns are the ones the fallback owner writes for it.
 */
const PUBLISHER_IDENTIFIED_FALLBACK_COLUMNS = decisionFallbackState({
  storage: { type: "document", sourceDocumentId: "" },
  persistedSourceDocumentId: undefined,
}).columns;
/**
 * The new-row columns of a decision named by the publisher's id: neither a
 * fallback decision key nor a cohort key, which is what tells the fallback
 * owner's states apart.
 */
type PublisherIdentifiedRowColumns = Extract<
  NewDecisionRowColumns,
  { fallbackIdentityKey: null; fallbackCohortKey: null }
> & { sourceDocumentId: string };
// SAFETY: built from the keys of PUBLISHER_IDENTIFIED_FALLBACK_COLUMNS, one
// null schema per key; Object.fromEntries cannot carry the key set in its type.
const FALLBACK_COLUMNS = Object.fromEntries(
  Object.keys(PUBLISHER_IDENTIFIED_FALLBACK_COLUMNS).map((column) => [
    column,
    v.null(),
  ]),
) as {
  [
    Column in keyof typeof PUBLISHER_IDENTIFIED_FALLBACK_COLUMNS
  ]: v.NullSchema<undefined>;
};

/**
 * The bulk transform's output, read by the bulk loader.
 *
 * The transform plans each decision offline with the online planners and
 * records what the online write would derive before it asks any store; the
 * loader adds what only the store can decide (the row id, slug, observation
 * order, raw object key and pack addresses) and writes through the online
 * writers. A shard is complete only once its manifest exists: the manifest
 * is written last, so a reader that lists shards by manifest never reads a
 * half-written one.
 */
export const BULK_TRANSFORM_CONTRACT_VERSION = 1;

/** The files of one shard, by their names inside the shard. */
export const BULK_SHARD_FILES = {
  DECISIONS: "decisions.jsonl.zst",
  QUARANTINE: "quarantine.jsonl.zst",
  MEMBERS: "members.bin",
  MANIFEST: "shard.json",
} as const;

const SHA256 = v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/u));

/** A run or shard name: one path segment of a directory or an object key. */
export const BULK_NAME = v.pipe(
  v.string(),
  v.regex(/^[a-z0-9][a-z0-9-]{0,63}$/u, "A bulk name is one lowercase segment"),
);
const COUNT = v.pipe(v.number(), v.integer(), v.minValue(0));

/** A byte range of the shard's member file and the digest of those bytes. */
const MEMBER_RANGE = {
  sha256: SHA256,
  offset: COUNT,
  length: v.pipe(COUNT, v.minValue(1)),
};

/** A pack member's exact stored bytes: already a zstd frame, as stored. */
const BULK_PACK_MEMBER = v.strictObject({
  kind: v.picklist(PACK_MEMBER_KINDS),
  ...MEMBER_RANGE,
});
export type BulkPackMember = v.InferOutput<typeof BULK_PACK_MEMBER>;

/**
 * The raw envelope, stored uncompressed, so it travels as one zstd frame of
 * the stored bytes: the loader decodes it, checks `decodedBytes`, and
 * stores what it decoded.
 */
const BULK_RAW_MEMBER = v.strictObject({
  kind: v.literal("raw"),
  encoding: v.literal("zstd"),
  decodedBytes: COUNT,
  ...MEMBER_RANGE,
});
export type BulkRawMember = v.InferOutput<typeof BULK_RAW_MEMBER>;

const OPTIONAL_TEXT = v.optional(v.string());

/** Columns a new row names even when the observation has no value for them. */
type AbsentableColumn =
  | "sheetNumber"
  | "ecli"
  | "decisionType"
  | "decisionDate"
  | "sourceUrl"
  | "documentUrl"
  | "sourceRawPartPresence";

/**
 * A field the row stores as plain text: read back through the plain-text
 * owner, and refused unless it already is plain text, so the reader never
 * rewrites what the planner recorded.
 */
const PLAIN_TEXT = v.pipe(
  v.string(),
  v.rawTransform(({ dataset, addIssue, NEVER }) => {
    const text = toPlainText(dataset.value);
    if (text.isErr() || text.value !== dataset.value) {
      addIssue({ message: "A plain-text column holds text as stored" });
      return NEVER;
    }
    return text.value;
  }),
);
const PART_PRESENCE = v.picklist(["present", "absent", "not-applicable"]);

/** {@link NewDecisionRowColumns}, as JSON carries them. */
const ROW_COLUMNS = v.strictObject({
  caseNumber: v.string(),
  caseNumberType: v.picklist(DECISION_PRIMARY_REFERENCE_TYPES),
  citationKey: v.nullable(v.string()),
  docketFamilyKey: v.nullable(v.string()),
  nssReporterNumber: v.nullable(v.string()),
  nssReporterYear: v.nullable(v.string()),
  nssReporterIssue: v.nullable(v.string()),
  nssKeywordSearchCode: v.nullable(v.string()),
  nssRegistryCaseNumber: v.nullable(v.string()),
  nssRegistryReferral: v.nullable(v.string()),
  nssRegistryReferralDate: v.nullable(v.string()),
  nssRegistryAgainstCases: v.nullable(v.string()),
  nssRegistryStatus: v.nullable(v.string()),
  nssRegistryAnnotation: v.nullable(v.string()),
  /** The publisher's id: a bulk decision is named by nothing else. */
  sourceDocumentId: v.pipe(v.string(), v.minLength(1)),
  ...FALLBACK_COLUMNS,
  sheetNumber: v.optional(PLAIN_TEXT),
  ecli: v.optional(PLAIN_TEXT),
  court: PLAIN_TEXT,
  courtId: v.nullable(v.string()),
  country: v.string(),
  language: v.string(),
  languageGroupKey: v.string(),
  decisionDate: v.optional(v.nullable(v.string())),
  decisionType: v.optional(PLAIN_TEXT),
  sourceUrl: OPTIONAL_TEXT,
  documentUrl: OPTIONAL_TEXT,
  metadata: v.record(v.string(), v.unknown()),
  parserVersion: COUNT,
  citationExtractionVersion: v.nullable(COUNT),
  sourceRawContentType: v.nullable(v.string()),
  sourceRawPartPresence: v.optional(
    v.nullable(
      v.strictObject({
        notice: PART_PRESENCE,
        formex: PART_PRESENCE,
        historicalSkip: v.exactOptional(
          v.picklist(["ineligible", "object-missing", "no-raw"]),
        ),
      }),
    ),
  ),
  sourceHash: v.string(),
  sourceHashVersion: COUNT,
  sourceObservationHash: v.string(),
}) satisfies v.GenericSchema<
  unknown,
  Omit<PublisherIdentifiedRowColumns, AbsentableColumn>
>;

/**
 * {@link ROW_COLUMNS} with the absentable columns' keys restored: JSON drops
 * an absent value's key, and the row names each column either way.
 *
 * What the reader admits is a row the online insert takes; the planner
 * writing `newDecisionRowColumns` into it checks the other direction.
 */
const ROW = v.pipe(
  ROW_COLUMNS,
  v.transform(
    ({
      sheetNumber,
      ecli,
      decisionType,
      decisionDate,
      sourceUrl,
      documentUrl,
      sourceRawPartPresence,
      ...rest
    }) => ({
      ...rest,
      sheetNumber,
      ecli,
      decisionType,
      decisionDate,
      sourceUrl,
      documentUrl,
      sourceRawPartPresence,
    }),
  ),
) satisfies v.GenericSchema<unknown, PublisherIdentifiedRowColumns>;

/** One admitted decision, planned as the online write would plan it. */
const BULK_DECISION_RECORD_FIELDS = v.strictObject({
  contractVersion: v.literal(BULK_TRANSFORM_CONTRACT_VERSION),
  sourceKey: v.string(),
  sourceDocumentId: v.string(),
  row: ROW,
  /** The raw envelope the row's raw pointer stores, as the online raw write stores it. */
  raw: v.strictObject({ contentType: v.string(), member: BULK_RAW_MEMBER }),
  /**
   * The canonical payload: a document's goes to the corpus as pack members;
   * one with no document settles in the row's own columns with no corpus
   * pointers, as online (`planCorpusPayload`'s postgres-only plan).
   */
  payload: v.variant("type", [
    v.strictObject({
      type: v.literal("corpus"),
      contentHash: SHA256,
      fulltextBytes: v.nullable(COUNT),
      /** text, sections and ast, in that order: the members a pack takes. */
      members: v.pipe(
        v.array(BULK_PACK_MEMBER),
        v.check(
          (members) =>
            members.map(({ kind }) => kind).join(",") ===
            PACK_MEMBER_KINDS.join(","),
          "A payload carries exactly the text, sections and ast members",
        ),
      ),
    }),
    v.strictObject({
      type: v.literal("inline"),
      text: v.nullable(v.string()),
      sections: persistedDecisionSectionsSchema,
      ast: persistedCorpusAstSchema,
      fulltextBytes: v.nullable(COUNT),
    }),
  ]),
  /** Recorded among the payload columns, as online. */
  extractionWarnings: v.optional(v.array(v.unknown())),
  identifierRows: v.array(
    v.strictObject({
      type: v.string(),
      value: v.string(),
      normalizedValue: v.string(),
    }),
  ),
  /** Extracted and unresolved: resolution reads the graph, so the gate resolves. */
  citations: v.array(v.record(v.string(), v.unknown())),
  judges: v.optional(v.array(v.record(v.string(), v.unknown()))),
  /** The parse proof's own inputs; the loader records them with the raw key it writes. */
  parseProof: v.strictObject({
    sharedTextRuleEvidence: v.optional(v.unknown()),
  }),
});

/** A decision the loader inserts: the id it reserves under is the row's own. */
export const BULK_DECISION_RECORD = v.pipe(
  BULK_DECISION_RECORD_FIELDS,
  v.check(
    (record) => record.sourceDocumentId === record.row.sourceDocumentId,
    "A decision record names the id its row stores",
  ),
);
export type BulkDecisionRecord = v.InferOutput<typeof BULK_DECISION_RECORD>;

/** A record the transform could not admit, kept with the reason it gave. */
export const BULK_QUARANTINE_RECORD = v.strictObject({
  contractVersion: v.literal(BULK_TRANSFORM_CONTRACT_VERSION),
  sourceKey: v.string(),
  /** The publisher's id, when the record names one the transform could read. */
  sourceDocumentId: v.nullable(v.string()),
  stage: v.picklist(["map", "observe", "identity", "plan", "payload"]),
  /** The refusing error's tag, never a new string. */
  reason: v.string(),
  message: v.string(),
  raw: v.nullable(
    v.strictObject({ contentType: v.string(), member: BULK_RAW_MEMBER }),
  ),
});
export type BulkQuarantineRecord = v.InferOutput<typeof BULK_QUARANTINE_RECORD>;

const SHARD_FILE = v.strictObject({ sha256: SHA256, bytes: COUNT });

/** A complete shard's manifest; its presence is what makes the shard complete. */
export const BULK_SHARD_MANIFEST = v.strictObject({
  contractVersion: v.literal(BULK_TRANSFORM_CONTRACT_VERSION),
  runId: BULK_NAME,
  shardId: BULK_NAME,
  sourceKey: v.string(),
  parserVersion: COUNT,
  sourceFingerprintVersion: COUNT,
  /** The stella commit whose planners wrote the shard. */
  stellaSha: v.string(),
  decisions: COUNT,
  quarantined: COUNT,
  files: v.strictObject({
    [BULK_SHARD_FILES.DECISIONS]: SHARD_FILE,
    [BULK_SHARD_FILES.QUARANTINE]: SHARD_FILE,
    [BULK_SHARD_FILES.MEMBERS]: SHARD_FILE,
  }),
  /** Where the shard's input came from, as the run names it. */
  input: v.record(v.string(), v.unknown()),
});
export type BulkShardManifest = v.InferOutput<typeof BULK_SHARD_MANIFEST>;
