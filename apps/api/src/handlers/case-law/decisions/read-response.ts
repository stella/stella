import * as v from "valibot";

import {
  decisionAiUseSchema,
  decisionBodySourceSchema,
} from "@stll/api-contract/case-law-body-source";
import { courtSentenceRecordsSchema } from "@stll/api-contract/case-law-court-sentences";
import { COURT_TIER_LABELS } from "@stll/api-contract/case-law-court-tiers";
import { DECISION_FACT_METADATA_KEYS } from "@stll/api-contract/case-law-decision-facts";
import { DECISION_READ_RESOLUTION } from "@stll/api-contract/case-law-decision-resolution";
import { extractionWarningsSchema } from "@stll/api-contract/case-law-extraction-warnings";
import { DECISION_JUDGE_ROLES } from "@stll/api-contract/case-law-judges";
import { publisherMetadataConflictsWireSchema } from "@stll/api-contract/case-law-publisher-metadata-conflicts";
import { decisionReviewsSchema } from "@stll/api-contract/case-law-reviews";
import {
  DECISION_BODY_UNAVAILABLE_REASON,
  DECISION_TEXT_INCOMPLETE_REASONS,
  DECISION_TEXT_WITHHELD_REASON,
  TEXT_ABSENCE_REASONS,
  TEXT_FIELD_TYPE,
} from "@stll/api-contract/case-law-text-field";
import { sourceAttributionSchema } from "@stll/api-contract/source-attribution";
import {
  DECISION_IDENTIFIER_MAX_LENGTH,
  DECISION_IDENTIFIER_SHOWN_MAX_COUNT,
  DECISION_IDENTIFIER_TYPES,
  DECISION_PRIMARY_REFERENCE_TYPES,
  decisionIdentifierOmissionCountsSchema,
} from "@stll/legal-ast/decision-identifier";
import {
  DECISION_SECTION_TYPES,
  emptyAstSchema,
} from "@stll/legal-ast/document-types";
import {
  DOCUMENT_WINDOW_KIND,
  type DocumentWindowKind,
  documentWindowSchema,
  WHOLE_DOCUMENT_WINDOW,
  windowDocumentText,
} from "@stll/legal-ast/document-window";
import { SERVER_RENDER_DOCUMENT_WINDOW } from "@stll/legal-ast/document-window-budget";

import type { readDecisionHandler } from "@/api/handlers/case-law/decisions/get";
import { safePublicHandlerResponseSchemasWithStatusText } from "@/api/lib/api-handlers";
import { provisionQuotationsSchema } from "@/api/lib/case-law/provision-quotations";
import {
  DECISION_READER_PROSE_BYTES,
  projectReaderTextField,
  readerTextFields,
} from "@/api/lib/case-law/reader-text-fields";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { TelemetryError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { responseByteBound } from "@/api/lib/search/response-byte-bound";
import {
  boundedString,
  nullableBoundedString,
  nullableText,
  truncateTextBytes,
} from "@/api/lib/search/response-text-bounds";
import { isRecord } from "@/api/lib/type-guards";

import {
  boeRelationshipsSchema,
  projectBoeRelationships,
} from "./boe-relationships";

type ReadableDecision = Extract<
  Awaited<ReturnType<typeof readDecisionHandler>>,
  { documentPending: boolean }
>;

// Varchar bounds reserve four UTF-8 bytes per stored Unicode character.
// Unbounded publisher prose receives a display budget; storage stays whole.
const DECISION_READER_TEXT_BYTES = {
  caseNumber: 256 * 4,
  slug: 256 * 4,
  ecli: 256 * 4,
  court: 512 * 4,
  courtId: 128 * 4,
  courtAbbreviation: 512 * 4,
  country: 3 * 4,
  language: 8 * 4,
  languageGroupKey: 512 * 4,
  decisionDate: 32,
  decisionType: 128 * 4,
  projectionDigest: 128,
  sourceUrl: 8192,
  sourceAttributionUrl: 8192,
  documentUrl: 8192,
} as const satisfies Record<
  Exclude<
    {
      [Key in keyof ReadableDecision]-?: ReadableDecision[Key] extends
        string | null
        ? Key
        : never;
    }[keyof ReadableDecision],
    | "id"
    | "caseNumberType"
    | "fulltext"
    | "citationsNextCursor"
    | "courtTier"
    | "documentAstSource"
    | "textIncompleteReason"
    | "textWithheldReason"
    | "bodyUnavailableReason"
  >,
  number
>;

const PROSE_BYTES = DECISION_READER_PROSE_BYTES;
const LABEL_BYTES = 2048;
const URL_BYTES = 8192;
const CURSOR_BYTES = 2048;
const METADATA_KEY_BYTES = 512;
const METADATA_DEPTH = 4;
const METADATA_NODES = 32;
/** A BCP 47 tag the corpus stores, with margin. */
const SOURCE_LANGUAGE_TAG_BYTES = 32;
/** More than any publisher's official-language count. */
const SOURCE_LANGUAGES_MAX = 64;
const JUDGES_MAX = 128;

const metadataScalarSchema = v.union([
  boundedString(PROSE_BYTES),
  v.number(),
  v.boolean(),
  v.null(),
]);

const metadataValueSchema = (depth: number): v.GenericSchema => {
  if (depth === 0) {
    return metadataScalarSchema;
  }
  const child = metadataValueSchema(depth - 1);
  return v.union([
    metadataScalarSchema,
    v.pipe(v.array(child), v.maxLength(METADATA_NODES)),
    v.pipe(
      v.record(boundedString(METADATA_KEY_BYTES), child),
      v.maxEntries(METADATA_NODES),
    ),
  ]);
};

// The stored metadata contract is open; this finite wire schema bounds every
// nested value without exposing recursive references to the response guard.
const metadataSchema = v.pipe(
  v.record(
    boundedString(METADATA_KEY_BYTES),
    metadataValueSchema(METADATA_DEPTH),
  ),
  v.maxEntries(METADATA_NODES),
);

const textFieldSchema = v.union([
  v.object({
    type: v.literal(TEXT_FIELD_TYPE.PRESENT),
    text: boundedString(PROSE_BYTES),
  }),
  v.object({
    type: v.literal(TEXT_FIELD_TYPE.ABSENT),
    reason: v.picklist([...TEXT_ABSENCE_REASONS]),
  }),
]);

const languageAlternateSchema = v.object({
  id: boundedString(36),
  caseNumber: boundedString(DECISION_READER_TEXT_BYTES.caseNumber),
  caseNumberType: v.picklist([...DECISION_PRIMARY_REFERENCE_TYPES]),
  country: boundedString(DECISION_READER_TEXT_BYTES.country),
  court: boundedString(DECISION_READER_TEXT_BYTES.court),
  decisionDate: nullableBoundedString(DECISION_READER_TEXT_BYTES.decisionDate),
  language: boundedString(DECISION_READER_TEXT_BYTES.language),
  slug: nullableBoundedString(DECISION_READER_TEXT_BYTES.slug),
  hasDocument: v.boolean(),
} satisfies Record<
  keyof ReadableDecision["languageAlternates"][number],
  v.GenericSchema
>);

const caseFileDocumentSchema = v.object({
  id: resourceIdSchema("caseLawDecision"),
  caseNumber: boundedString(DECISION_READER_TEXT_BYTES.caseNumber),
  country: boundedString(DECISION_READER_TEXT_BYTES.country),
  court: boundedString(DECISION_READER_TEXT_BYTES.court),
  decisionDate: nullableBoundedString(DECISION_READER_TEXT_BYTES.decisionDate),
  decisionType: nullableBoundedString(DECISION_READER_TEXT_BYTES.decisionType),
  ecli: nullableBoundedString(DECISION_READER_TEXT_BYTES.ecli),
  language: boundedString(DECISION_READER_TEXT_BYTES.language),
  languageGroupKey: nullableBoundedString(
    DECISION_READER_TEXT_BYTES.languageGroupKey,
  ),
  slug: nullableBoundedString(DECISION_READER_TEXT_BYTES.slug),
  languageAlternates: v.pipe(
    v.array(v.pick(languageAlternateSchema, ["language"])),
    v.maxLength(LIMITS.caseLawLanguageAlternatesPerGroupMax),
  ),
} satisfies Record<
  keyof ReadableDecision["caseFile"]["items"][number],
  v.GenericSchema
>);

const readableDecisionResponseSchema = v.object({
  textIncompleteReason: v.nullable(
    v.picklist([...DECISION_TEXT_INCOMPLETE_REASONS]),
  ),
  textWithheldReason: v.nullable(v.enum(DECISION_TEXT_WITHHELD_REASON)),
  documentPending: v.boolean(),
  hasDocument: v.boolean(),
  documentReadFailed: v.boolean(),
  documentUnavailable: v.boolean(),
  bodyUnavailableReason: v.optional(
    v.nullable(v.enum(DECISION_BODY_UNAVAILABLE_REASON)),
  ),
  id: resourceIdSchema("caseLawDecision"),
  resolution: v.union([
    v.object({ type: v.literal(DECISION_READ_RESOLUTION.DIRECT) }),
    v.object({
      type: v.literal(DECISION_READ_RESOLUTION.ABSORBED_SUPPLEMENT),
      absorbedDecisionId: resourceIdSchema("caseLawDecision"),
      anchorPrefix: boundedString(LABEL_BYTES),
    }),
    v.object({
      type: v.literal(DECISION_READ_RESOLUTION.RETIRED_COPY),
      retiredDecisionId: resourceIdSchema("caseLawDecision"),
    }),
  ]),
  caseNumber: boundedString(DECISION_READER_TEXT_BYTES.caseNumber),
  caseNumberType: v.picklist([...DECISION_PRIMARY_REFERENCE_TYPES]),
  slug: nullableBoundedString(DECISION_READER_TEXT_BYTES.slug),
  ecli: nullableBoundedString(DECISION_READER_TEXT_BYTES.ecli),
  identifiers: v.pipe(
    v.array(
      v.object({
        type: v.enum(DECISION_IDENTIFIER_TYPES),
        value: boundedString(DECISION_IDENTIFIER_MAX_LENGTH * 4),
      }),
    ),
    v.minLength(1),
    v.maxLength(DECISION_IDENTIFIER_SHOWN_MAX_COUNT),
  ),
  /** Identifiers the decision stores beyond those listed. */
  identifiersOmitted: v.exactOptional(
    v.pipe(v.number(), v.integer(), v.minValue(1)),
  ),
  identifiersOmittedByType: v.exactOptional(
    decisionIdentifierOmissionCountsSchema,
  ),
  court: boundedString(DECISION_READER_TEXT_BYTES.court),
  courtId: nullableBoundedString(DECISION_READER_TEXT_BYTES.courtId),
  courtAbbreviation: nullableBoundedString(
    DECISION_READER_TEXT_BYTES.courtAbbreviation,
  ),
  courtTier: v.picklist([...COURT_TIER_LABELS]),
  country: boundedString(DECISION_READER_TEXT_BYTES.country),
  language: boundedString(DECISION_READER_TEXT_BYTES.language),
  languageGroupKey: nullableBoundedString(
    DECISION_READER_TEXT_BYTES.languageGroupKey,
  ),
  decisionDate: nullableBoundedString(DECISION_READER_TEXT_BYTES.decisionDate),
  decisionType: nullableBoundedString(DECISION_READER_TEXT_BYTES.decisionType),
  citationCount: v.nullable(v.number()),
  appealReviews: decisionReviewsSchema,
  extractionWarnings: extractionWarningsSchema,
  documentAst: v.unknown(),
  bodySource: decisionBodySourceSchema,
  fulltext: v.nullable(v.string()),
  projectionDigest: nullableBoundedString(
    DECISION_READER_TEXT_BYTES.projectionDigest,
  ),
  documentAstSource: v.union([v.literal("store"), v.literal("row"), v.null()]),
  sections: v.nullable(
    v.array(
      v.object({
        index: v.number(),
        type: v.picklist([...DECISION_SECTION_TYPES]),
        title: nullableBoundedString(LABEL_BYTES),
        blockIndices: v.array(v.pipe(v.number(), v.integer(), v.minValue(0))),
      }),
    ),
  ),
  sourceUrl: nullableBoundedString(DECISION_READER_TEXT_BYTES.sourceUrl),
  sourceAttribution: v.exactOptional(sourceAttributionSchema),
  sourceAttributionUrl: nullableBoundedString(
    DECISION_READER_TEXT_BYTES.sourceAttributionUrl,
  ),
  documentUrl: nullableBoundedString(DECISION_READER_TEXT_BYTES.documentUrl),
  metadata: metadataSchema,
  provisionQuotations: v.exactOptional(provisionQuotationsSchema),
  publisherMetadataConflicts: v.exactOptional(
    publisherMetadataConflictsWireSchema,
  ),
  /**
   * Language tags the publisher lists for the decision's work, sorted; null
   * when the source states no such list for this row.
   */
  sourceLanguages: v.nullable(
    v.pipe(
      v.array(boundedString(SOURCE_LANGUAGE_TAG_BYTES)),
      v.maxLength(SOURCE_LANGUAGES_MAX),
    ),
  ),
  headnote: textFieldSchema,
  textFields: v.object({
    abstract: textFieldSchema,
    headnote: textFieldSchema,
    legalSentence: textFieldSchema,
    summary: textFieldSchema,
  }),
  courtLegalSentences: v.exactOptional(courtSentenceRecordsSchema),
  createdAt: boundedString(32),
  updatedAt: boundedString(32),
  source: v.object({
    id: resourceIdSchema("caseLawSource"),
    name: boundedString(256 * 4),
    adapterKey: boundedString(64 * 4),
    // `aiUse.publisherFields` under the name released readers ask for. It says
    // nothing about the text, which another source may have supplied.
    allowsDerivedAi: v.boolean(),
  }),
  aiUse: decisionAiUseSchema,
  judges: v.pipe(
    v.array(
      v.object({
        role: v.picklist([...DECISION_JUDGE_ROLES]),
        name: boundedString(LABEL_BYTES),
        judgeId: v.nullable(resourceIdSchema("caseLawJudge")),
        portrait: v.nullable(
          v.object({
            url: boundedString(URL_BYTES),
            attribution: boundedString(LABEL_BYTES),
          }),
        ),
      }),
    ),
    v.maxLength(JUDGES_MAX),
  ),
  citationsFrom: v.pipe(
    v.array(
      v.object({
        id: resourceIdSchema("caseLawCitation"),
        citationText: boundedString(PROSE_BYTES),
        citedDecisionId: v.nullable(resourceIdSchema("caseLawDecision")),
        sectionIndex: v.nullable(v.number()),
      }),
    ),
    v.maxLength(LIMITS.caseLawDecisionCitationPageSize),
  ),
  citationsTo: v.pipe(
    v.array(
      v.object({
        id: resourceIdSchema("caseLawCitation"),
        citationText: boundedString(PROSE_BYTES),
        citingDecisionId: resourceIdSchema("caseLawDecision"),
        sectionIndex: v.nullable(v.number()),
      }),
    ),
    v.maxLength(LIMITS.caseLawDecisionCitationPageSize),
  ),
  citationsNextCursor: nullableBoundedString(CURSOR_BYTES),
  caseFile: v.object({
    items: v.pipe(
      v.array(caseFileDocumentSchema),
      v.maxLength(LIMITS.caseLawCaseFilePageSize),
    ),
    nextCursor: nullableBoundedString(CURSOR_BYTES),
    limit: v.pipe(v.number(), v.maxValue(LIMITS.caseLawCaseFilePageSize)),
  }),
  languageAlternates: v.pipe(
    v.array(languageAlternateSchema),
    v.maxLength(LIMITS.caseLawLanguageAlternatesPerGroupMax),
  ),
} satisfies Record<keyof ReadableDecision, v.GenericSchema>);

export const readDecisionSuccessResponseSchema = v.object({
  ...readableDecisionResponseSchema.entries,
  metadataOmitted: v.exactOptional(
    v.pipe(v.number(), v.integer(), v.minValue(1)),
  ),
  boeRelationships: v.exactOptional(boeRelationshipsSchema),
  // A whole read returns the complete official document; a `head` read
  // returns its opening within a fixed budget, then the headings after it.
  documentWindow: documentWindowSchema,
});

export const readDecisionResponseSchema =
  safePublicHandlerResponseSchemasWithStatusText(
    readDecisionSuccessResponseSchema,
  );

// Whole-document fields have their own intentional ingestion boundary.
export const DECISION_READER_NON_DOCUMENT_MAX_BYTES = responseByteBound(
  v.omit(readDecisionSuccessResponseSchema, [
    "documentAst",
    "fulltext",
    "sections",
  ]),
);

const METADATA_OMISSION = failureSink({
  event: "case_law.decision_metadata_omitted",
  expected: [],
});

// Valibot records discard these keys on the wire.
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const INDEXING_KEY = "publisherBlocked";
/** Read first, in this order, so the node budget cuts other metadata. */
const PRIORITY_KEYS: readonly string[] = [
  INDEXING_KEY,
  ...DECISION_FACT_METADATA_KEYS,
];

/**
 * Count a skipped subtree at its root, without walking discarded descendants.
 * Each shortened key or scalar also counts once. The count lives outside the
 * publisher's namespace and costs no publisher nodes.
 */
const projectMetadata = ({
  metadata,
  id,
  country,
}: Pick<ReadableDecision, "metadata" | "id" | "country">) => {
  let remaining = METADATA_NODES;
  let exceptionalOmissions = 0;
  let skippedNodes = 0;
  const project = (value: unknown, depth: number): unknown => {
    if (typeof value === "string") {
      const text = truncateTextBytes(value, PROSE_BYTES);
      if (text !== value) {
        exceptionalOmissions += 1;
      }
      return text;
    }
    if (
      typeof value === "number" ||
      typeof value === "boolean" ||
      value === null
    ) {
      return value;
    }
    if (depth > 0) {
      if (Array.isArray(value)) {
        const items: unknown[] = [];
        while (remaining > 0 && items.length < value.length) {
          remaining -= 1;
          items.push(project(value[items.length], depth - 1));
        }
        skippedNodes += value.length - items.length;
        return items;
      }
      if (isRecord(value)) {
        return record(value, depth - 1);
      }
    }
    exceptionalOmissions += 1;
    return null;
  };

  function record(input: Readonly<Record<string, unknown>>, depth: number) {
    const stored = Object.keys(input);
    // Keep the indexing control, then the facts the reader prints, ahead of
    // any other publisher subtree.
    const keys =
      depth === METADATA_DEPTH
        ? [
            ...PRIORITY_KEYS.filter((key) => Object.hasOwn(input, key)),
            ...stored.filter((key) => !PRIORITY_KEYS.includes(key)),
          ]
        : stored;
    const shown = new Map<string, unknown>();
    let visited = 0;
    for (const key of keys) {
      if (remaining === 0) {
        break;
      }
      visited += 1;
      remaining -= 1;
      const name = truncateTextBytes(key, METADATA_KEY_BYTES);
      // An exact sibling owns its name even when it comes later or falls
      // outside the node budget. Never label another branch with its key.
      if (
        RESERVED_KEYS.has(name) ||
        shown.has(name) ||
        (name !== key && Object.hasOwn(input, name))
      ) {
        exceptionalOmissions += 1;
        continue;
      }
      if (name !== key) {
        exceptionalOmissions += 1;
      }
      shown.set(name, project(input[key], depth));
      // The indexing control is visited first. A cut inside it is always
      // exceptional, even when it only exhausted the node budget.
      if (depth === METADATA_DEPTH && key === INDEXING_KEY) {
        exceptionalOmissions += skippedNodes;
        skippedNodes = 0;
      }
    }
    skippedNodes += keys.length - visited;
    return Object.fromEntries(shown);
  }

  const projected = record(metadata, METADATA_DEPTH);
  const metadataOmitted = exceptionalOmissions + skippedNodes;
  if (metadataOmitted === 0) {
    return { metadata: projected };
  }
  if (exceptionalOmissions > 0) {
    observeFailure(
      new TelemetryError({
        message: "Decision metadata exceeded its reader projection",
      }),
      {
        sink: METADATA_OMISSION,
        ctx: { decisionId: id, jurisdiction: country },
      },
    );
  } else {
    logger.info("case_law.decision_metadata_bounded", {
      country,
      skippedNodes,
      nodeLimit: METADATA_NODES,
    });
  }
  return { metadata: projected, metadataOmitted };
};

/**
 * The document a read carries. `head` is what a page rendered on a server
 * reads (see `SERVER_RENDER_DOCUMENT_WINDOW`); a document within it is
 * returned whole.
 */
const decisionDocument = (
  { documentAst, fulltext }: Pick<ReadableDecision, "documentAst" | "fulltext">,
  window: DocumentWindowKind,
) => {
  if (window === DOCUMENT_WINDOW_KIND.whole) {
    return { documentAst, fulltext, documentWindow: WHOLE_DOCUMENT_WINDOW };
  }
  const windowed = windowDocumentText(
    {
      // An absent or empty AST carries no blocks to bound.
      documentAst:
        documentAst !== null &&
        !v.is(emptyAstSchema, documentAst) &&
        documentAst.blocks.length > 0
          ? documentAst
          : null,
      fulltext,
    },
    SERVER_RENDER_DOCUMENT_WINDOW,
  );
  return {
    documentAst: windowed.documentAst ?? documentAst,
    fulltext: windowed.fulltext,
    documentWindow: windowed.documentWindow,
  };
};

export const projectDecisionReader = (
  { identifiersOmitted = 0, ...decision }: ReadableDecision,
  window: DocumentWindowKind = DOCUMENT_WINDOW_KIND.whole,
) => {
  const text = DECISION_READER_TEXT_BYTES;
  const identifier = (value: (typeof decision.identifiers)[number]) => ({
    ...value,
    value: truncateTextBytes(value.value, DECISION_IDENTIFIER_MAX_LENGTH * 4),
  });
  const document = decisionDocument(decision, window);
  const { metadata, boeRelationships } = projectBoeRelationships(
    decision.source.adapterKey,
    decision.metadata,
  );
  // The wire carries the AST opaque, as the schema declares: clients rebuild
  // the derivable block text with `parseDocumentAst` on arrival.
  const documentAst: unknown = document.documentAst;
  return {
    ...decision,
    documentAst,
    fulltext: document.fulltext,
    documentWindow: document.documentWindow,
    createdAt: decision.createdAt.toISOString(),
    updatedAt: decision.updatedAt.toISOString(),
    resolution:
      decision.resolution.type === DECISION_READ_RESOLUTION.ABSORBED_SUPPLEMENT
        ? {
            ...decision.resolution,
            anchorPrefix: truncateTextBytes(
              decision.resolution.anchorPrefix,
              LABEL_BYTES,
            ),
          }
        : decision.resolution,
    caseNumber: truncateTextBytes(decision.caseNumber, text.caseNumber),
    slug: nullableText(decision.slug, text.slug),
    ecli: nullableText(decision.ecli, text.ecli),
    identifiers: decision.identifiers.map(identifier),
    ...(identifiersOmitted === 0 ? {} : { identifiersOmitted }),
    court: truncateTextBytes(decision.court, text.court),
    courtId: nullableText(decision.courtId, text.courtId),
    courtAbbreviation: nullableText(
      decision.courtAbbreviation,
      text.courtAbbreviation,
    ),
    country: truncateTextBytes(decision.country, text.country),
    language: truncateTextBytes(decision.language, text.language),
    languageGroupKey: nullableText(
      decision.languageGroupKey,
      text.languageGroupKey,
    ),
    decisionDate: nullableText(decision.decisionDate, text.decisionDate),
    decisionType: nullableText(decision.decisionType, text.decisionType),
    citationCount: decision.citationCount,
    projectionDigest: nullableText(
      decision.projectionDigest,
      text.projectionDigest,
    ),
    sections:
      decision.sections?.map((section) => ({
        index: section.index,
        type: section.type,
        title: nullableText(section.title, LABEL_BYTES),
        blockIndices: section.blockIndices,
      })) ?? null,
    sourceUrl: nullableText(decision.sourceUrl, text.sourceUrl),
    ...(decision.sourceAttribution === undefined
      ? {}
      : { sourceAttribution: decision.sourceAttribution }),
    sourceAttributionUrl: nullableText(
      decision.sourceAttributionUrl,
      text.sourceAttributionUrl,
    ),
    documentUrl: nullableText(decision.documentUrl, text.documentUrl),
    ...projectMetadata({
      metadata,
      id: decision.id,
      country: decision.country,
    }),
    ...(boeRelationships === undefined ? {} : { boeRelationships }),
    ...(decision.provisionQuotations === undefined
      ? {}
      : { provisionQuotations: decision.provisionQuotations }),
    sourceLanguages:
      decision.sourceLanguages
        ?.slice(0, SOURCE_LANGUAGES_MAX)
        .map((tag) => truncateTextBytes(tag, SOURCE_LANGUAGE_TAG_BYTES)) ??
      null,
    headnote: projectReaderTextField(decision.headnote),
    textFields: readerTextFields(decision.textFields),
    source: {
      ...decision.source,
      name: truncateTextBytes(decision.source.name, 256 * 4),
      adapterKey: truncateTextBytes(decision.source.adapterKey, 64 * 4),
      allowsDerivedAi: decision.aiUse.publisherFields,
    },
    aiUse: decision.aiUse,
    judges: decision.judges.slice(0, JUDGES_MAX).map((judge) => ({
      role: judge.role,
      judgeId: judge.judgeId,
      name: truncateTextBytes(judge.name, LABEL_BYTES),
      portrait:
        judge.portrait === null
          ? null
          : {
              url: truncateTextBytes(judge.portrait.url, URL_BYTES),
              attribution: truncateTextBytes(
                judge.portrait.attribution,
                LABEL_BYTES,
              ),
            },
    })),
    citationsFrom: decision.citationsFrom.map((citation) => ({
      ...citation,
      citationText: truncateTextBytes(citation.citationText, PROSE_BYTES),
    })),
    citationsTo: decision.citationsTo.map((citation) => ({
      ...citation,
      citationText: truncateTextBytes(citation.citationText, PROSE_BYTES),
    })),
    caseFile: {
      ...decision.caseFile,
      items: decision.caseFile.items.map((item) => ({
        ...item,
        caseNumber: truncateTextBytes(item.caseNumber, text.caseNumber),
        country: truncateTextBytes(item.country, text.country),
        court: truncateTextBytes(item.court, text.court),
        decisionDate: nullableText(item.decisionDate, text.decisionDate),
        decisionType: nullableText(item.decisionType, text.decisionType),
        ecli: nullableText(item.ecli, text.ecli),
        language: truncateTextBytes(item.language, text.language),
        languageGroupKey: nullableText(
          item.languageGroupKey,
          text.languageGroupKey,
        ),
        slug: nullableText(item.slug, text.slug),
        languageAlternates: item.languageAlternates.map(({ language }) => ({
          language: truncateTextBytes(language, text.language),
        })),
      })),
    },
    languageAlternates: decision.languageAlternates.map((alternate) => ({
      id: truncateTextBytes(alternate.id, 36),
      caseNumber: truncateTextBytes(alternate.caseNumber, text.caseNumber),
      caseNumberType: alternate.caseNumberType,
      country: truncateTextBytes(alternate.country, text.country),
      court: truncateTextBytes(alternate.court, text.court),
      decisionDate: nullableText(alternate.decisionDate, text.decisionDate),
      language: truncateTextBytes(alternate.language, text.language),
      slug: nullableText(alternate.slug, text.slug),
      hasDocument: alternate.hasDocument,
    })),
  };
};
