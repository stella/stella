// parser-output-unchanged: a decision whose document marks missing text is refused; no parser writes the mark, so no stored row's output changes.
// parser-output-unchanged: Storage checks and docket normalization moved unchanged to decision-storage-fields.
// parser-output-unchanged: the identifier count bound reads the stored cap; a record naming more than 32 identifiers was refused before, so no stored row's output changes.
import { panic, Result } from "better-result";

import { DECISION_DOCUMENT_ROLE_METADATA_KEY } from "@stll/api-contract/decision-document-role";
import { DECISION_INSTANCE_METADATA_KEY } from "@stll/api-contract/decision-instance";
import {
  EMPTY_AST,
  type IngestionResult,
  isPersistableSourceDocumentId,
  type RawIngestionResult,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { toPlainTextMetadataObject } from "@stll/case-law-ingestion-core/plain-text";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import {
  courtListenerClusterReference,
  DECISION_IDENTIFIER_STORED_MAX_COUNT,
  DECISION_IDENTIFIER_TYPES,
  type DecisionIdentifier,
  type DecisionIdentifiers,
  persistedDecisionIdentifier,
} from "@stll/legal-ast/decision-identifier";
import {
  type DocumentAst,
  documentSpacingReading,
  normalizeEditionHyphens,
  withProjectedPlainText,
} from "@stll/legal-ast/document-ast";
import { withStableBlockAnchors } from "@stll/legal-ast/stable-block-anchors";
import { holdsTextGap } from "@stll/legal-ast/text-gap";
import {
  normalizeWordHyphens,
  normalizeWordHyphensInDecision,
} from "@stll/legal-ast/word-hyphens";
import { collapseSpacedLetters } from "@stll/text-normalize";

import { fitsCitationStorageField } from "@/api/lib/case-law/citation-storage-bounds";
import {
  absentTextField,
  DECISION_TEXT_FIELD,
  type DecisionTextFields,
  presentTextField,
  storeDecisionTextFields,
  TEXT_ABSENCE_REASON,
  TEXT_FIELD_TYPE,
  type TextField,
} from "@/api/lib/case-law/decision-text";
import { isDocketShapedDecisionType } from "@/api/lib/case-law/decision-type-key";
import { canonicalDecisionDate } from "@/api/lib/dates";
import {
  STORED_CORPUS_VALIDATION_CODE,
  StoredCorpusValidationError,
  UNPERSISTABLE_DECISION_FIELDS,
  UnpersistableDecisionFieldError,
} from "@/api/lib/errors/tagged-errors";
import { prepareCorpusAst } from "@/api/lib/legal-search/corpus-ast";
import type { PreparedCorpusAst } from "@/api/lib/legal-search/corpus-ast";
import {
  sanitizeMetadata,
  stripDangerousChars,
} from "@/api/lib/legal-search/corpus-sanitize";
import { storeDecisionIdentifiersInMetadata } from "@/api/lib/legal-search/decision-identifier-metadata";
import { parsePrimaryReferenceType } from "@/api/lib/legal-search/decision-primary-reference";
import { storedCaseNumberOf } from "@/api/lib/legal-search/decision-storage-fields";
import {
  OBSERVATION_DETAIL,
  observationDetailOf,
  PARTIAL_OBSERVATION_FIELD,
  PARTIAL_OBSERVATION_KEY,
  type PartialObservation,
} from "@/api/lib/legal-search/partial-observation-sql";
import { isRecord } from "@/api/lib/type-guards";

const DECISION_TYPE_NOISE =
  /česk[áa]\s+republik[ay]|jm[ée]nem\s+republik[ay]/giu;

// An address is a column read out of place (a code-list IRI), never a type.
const URL_SHAPED = /^[a-z][a-z\d+.-]*:\/\//iu;

/**
 * A decision type as one value every adapter stores the same way: lowercase,
 * without the republic formula, and a publisher list folded into one field
 * ("uznesenie,uznesenie") naming each type once. A value shaped like an
 * address or a docket is no type at all, so none is stored; the adapter keeps
 * what the publisher stated in metadata.
 */
export const normalizeDecisionType = (
  raw: string | undefined,
): string | undefined => {
  if (!raw) {
    return undefined;
  }
  const stated = raw.replace(DECISION_TYPE_NOISE, "").trim().toLowerCase();
  const value = [
    ...new Set(
      stated
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part.length > 0),
    ),
  ].join(", ");
  if (
    value.length === 0 ||
    URL_SHAPED.test(value) ||
    isDocketShapedDecisionType(value)
  ) {
    return undefined;
  }
  return value;
};

const sanitizeDecisionIdentifier = (
  identifier: DecisionIdentifier,
): DecisionIdentifier => {
  // parser-output-unchanged: the same check, read from its one owner.
  const sanitized = persistedDecisionIdentifier(identifier);
  if (sanitized === undefined) {
    throw new UnpersistableDecisionFieldError({
      message: "Decision identifier is not persistable",
      field: UNPERSISTABLE_DECISION_FIELDS.IDENTIFIER,
    });
  }
  return sanitized;
};

const sanitizeDecisionIdentifiers = (
  identifiers: DecisionIdentifiers | undefined,
): DecisionIdentifiers | undefined => {
  if (identifiers === undefined) {
    return undefined;
  }
  if (identifiers.length > DECISION_IDENTIFIER_STORED_MAX_COUNT) {
    throw new UnpersistableDecisionFieldError({
      message: "Decision has too many publisher identifiers",
      field: UNPERSISTABLE_DECISION_FIELDS.IDENTIFIER_COUNT,
    });
  }
  const [first, ...rest] = identifiers;
  return [
    sanitizeDecisionIdentifier(first),
    ...rest.map(sanitizeDecisionIdentifier),
  ];
};

export const partialObservationFromMetadata = (
  metadata: unknown,
): PartialObservation => {
  const value = isRecord(metadata)
    ? metadata[PARTIAL_OBSERVATION_KEY]
    : undefined;
  const caseNumberIsPlaceholder =
    isRecord(value) &&
    value[PARTIAL_OBSERVATION_FIELD.CASE_NUMBER_IS_PLACEHOLDER] === true;
  if (
    isRecord(value) &&
    value[PARTIAL_OBSERVATION_FIELD.IS_LISTING_ONLY] === true
  ) {
    return { caseNumberIsPlaceholder, detail: OBSERVATION_DETAIL.LISTING_ONLY };
  }
  const detail = isRecord(value)
    ? value[PARTIAL_OBSERVATION_FIELD.DETAIL]
    : undefined;
  if (
    detail === OBSERVATION_DETAIL.SECONDARY_REFUSED ||
    detail === OBSERVATION_DETAIL.SECONDARY_PENDING
  ) {
    return { caseNumberIsPlaceholder, detail };
  }
  return { caseNumberIsPlaceholder, detail: OBSERVATION_DETAIL.COMPLETE };
};

/**
 * Metadata for a first write of a decision that carries no document: the
 * marker set, any marker field the adapter's own flags produced kept. The
 * JavaScript twin of `metadataMarkedListingOnly`.
 */
export const markListingOnly = (
  metadata: Record<string, unknown>,
): Record<string, unknown> => {
  const stored = metadata[PARTIAL_OBSERVATION_KEY];
  return {
    ...metadata,
    [PARTIAL_OBSERVATION_KEY]: {
      ...(isRecord(stored) ? stored : {}),
      [PARTIAL_OBSERVATION_FIELD.IS_LISTING_ONLY]: true,
      [PARTIAL_OBSERVATION_FIELD.DETAIL]: OBSERVATION_DETAIL.LISTING_ONLY,
    },
  };
};

const deepSanitize = (value: unknown): unknown => {
  if (typeof value === "string") {
    return stripDangerousChars(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => deepSanitize(item));
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([entryKey, entryValue]) => [
        entryKey,
        deepSanitize(entryValue),
      ]),
    );
  }
  return value;
};

const isPreparedDocumentAst = (
  ast: PreparedCorpusAst["ast"],
): ast is DocumentAst => ast !== null && Array.isArray(ast.blocks);

type PersistedMetadataValueOptions = {
  key: string;
  value: unknown;
  metadataUrlSchema: unknown;
};

/**
 * A value an adapter states under a metadata key, as its row keeps it, so a
 * listing can be compared with a stored row. It takes the write's steps in the
 * write's order: the adapter's plain-text assembly, then the cleaning and the
 * assembly with the source's address rules in {@link sanitizeResult}. A value
 * an assembly refuses stays as stated.
 */
export const persistedMetadataValueOf = ({
  key,
  value,
  metadataUrlSchema,
}: PersistedMetadataValueOptions): unknown => {
  const persisted = toPlainTextMetadataObject({ [key]: value }).andThen(
    (assembled) =>
      toPlainTextMetadataObject(sanitizeMetadata(assembled), metadataUrlSchema),
  );
  return persisted.isOk() ? (persisted.value[key] ?? null) : value;
};

/**
 * Metadata keys only the pipeline writes, from the typed result: whatever an
 * adapter's own metadata holds under them is dropped first.
 */
const PIPELINE_OWNED_METADATA_KEYS: ReadonlySet<string> = new Set([
  PARTIAL_OBSERVATION_KEY,
  DECISION_DOCUMENT_ROLE_METADATA_KEY,
  DECISION_INSTANCE_METADATA_KEY,
]);

const decisionReferenceOf = (result: RawIngestionResult) => {
  const { sourceDocumentId } = result;
  const identifiers = sanitizeDecisionIdentifiers(result.identifiers);
  const caseNumber = storedCaseNumberOf(result);
  const caseNumberType = parsePrimaryReferenceType(result.caseNumberType);
  if (
    (caseNumberType === DECISION_IDENTIFIER_TYPES.SOURCE_RECORD &&
      (!sourceDocumentId ||
        result.country !== "USA" ||
        caseNumber !== courtListenerClusterReference(sourceDocumentId))) ||
    identifiers?.some(
      (identifier) =>
        identifier.type === DECISION_IDENTIFIER_TYPES.SOURCE_RECORD &&
        (caseNumberType !== identifier.type || identifier.value !== caseNumber),
    )
  ) {
    throw new UnpersistableDecisionFieldError({
      message: "Source reference does not identify this publisher record",
      field: UNPERSISTABLE_DECISION_FIELDS.IDENTIFIER,
    });
  }
  return { caseNumber, caseNumberType, identifiers };
};

// A later spread can supply a value after the parser refuted it. Resolve
// both instructions before identity planning and protected replacement.
const withDetailRefutations = (
  { refutedFields, ...result }: RawIngestionResult,
  detail: PartialObservation["detail"],
): RawIngestionResult => {
  const open =
    detail === OBSERVATION_DETAIL.LISTING_ONLY
      ? undefined
      : refutedFields?.filter((key) => result[key] === undefined);
  return open === undefined || open.length === 0
    ? result
    : { ...result, refutedFields: open };
};

const sanitizeTextField = (field: TextField): TextField => {
  switch (field.type) {
    case TEXT_FIELD_TYPE.ABSENT:
      return field;
    case TEXT_FIELD_TYPE.PRESENT: {
      const text = stripDangerousChars(field.text).trim();
      return text.length === 0
        ? absentTextField(TEXT_ABSENCE_REASON.PARSE_FAILED)
        : presentTextField(text);
    }
    default: {
      field satisfies never;
      return panic(`Unhandled decision text field: ${String(field)}`);
    }
  }
};

/**
 * Sanitize text fields before DB insertion. Postgres rejects null bytes in
 * text columns. Keeping this at the ingestion boundary means adapters and
 * backfill jobs produce the same canonical representation.
 *
 * This is also where `decisionDate` is bounded: adapters normalize dates
 * differently or not at all, and the date column accepts an impossible year
 * as readily as a real one, so a value that cannot be a decision date is
 * dropped here rather than at each publisher boundary.
 *
 * The docket is read against its jurisdiction's grammar here too, for the
 * same reason (`observedDocketOf`). The adapter's metadata keeps the docket
 * as the publisher wrote it.
 *
 * Whether the source can identify the decision is not asked here but where
 * a decision is observed (`readObservedDecision`), which every path that
 * keys a row goes through; the direct callers refresh a row already stored.
 *
 * Word's hyphen codes are read before the controls are stripped, for a
 * direct caller's text and for the stored raw alike, so a replay of the
 * stored raw reads the same text the first read stored.
 */
export const sanitizeResult = (
  input: RawIngestionResult,
  metadataUrlSchema?: unknown,
): Result<IngestionResult, StoredCorpusValidationError> => {
  // Only a statute's text marks a place where words are missing: not every
  // view of a decision reads the mark, so a decision that carries one is
  // refused whole rather than stored for a view that cannot show it. Asked
  // first, as the hyphen reader below takes no mark.
  if (
    isPreparedDocumentAst(input.documentAst) &&
    holdsTextGap(input.documentAst)
  ) {
    return Result.err(
      new StoredCorpusValidationError({
        message: "A decision's document marks missing text",
        code: STORED_CORPUS_VALIDATION_CODE,
        paths: ["$.blocks"],
      }),
    );
  }
  const { spacingReading, ...result } = normalizeWordHyphensInDecision(input);
  const strip = (value: string | undefined): string | undefined =>
    value ? stripDangerousChars(value) : undefined;

  // A listed document must survive a bad date, so an unusable value is
  // dropped to null instead of failing the row. The bounds are the
  // jurisdiction's own.
  const boundDecisionDate = (raw: string | undefined): string | undefined => {
    if (raw === undefined) {
      return undefined;
    }
    return canonicalDecisionDate(raw, result.country) ?? undefined;
  };

  // Block text is derived here, not sanitized in place: `projectPlainText`
  // recomputes every rebuildable `plainText` from the `inlines` stored
  // beside it, so the two can never drift and a public read may drop the
  // field entirely. It runs after `deepSanitize` because sanitization
  // rewrites inline text (no-break spaces become spaces), which can turn a
  // run into a collapsible one.
  const sanitizedDocumentAst = deepSanitize(
    isPreparedDocumentAst(result.documentAst) &&
      result.documentAst.furtherEditions
      ? normalizeEditionHyphens(result.documentAst)
      : result.documentAst,
  );
  const preparedAstResult = prepareCorpusAst({
    ast: sanitizedDocumentAst,
    fallbackText: result.fulltext,
    parserVersion: result.parserVersion,
  });
  if (preparedAstResult.isErr()) {
    return preparedAstResult;
  }
  const preparedAst = preparedAstResult.value;
  const readableAst = preparedAst.ast;
  // Anchors are made stable here, at the one boundary every write and every
  // replay comparison reads through, so a stored row and a reparse of it are
  // compared in the same anchors and a replay reaches a fixed point.
  const documentAst = isPreparedDocumentAst(readableAst)
    ? withStableBlockAnchors(withProjectedPlainText(readableAst))
    : EMPTY_AST;

  const reading =
    spacingReading ??
    (isPreparedDocumentAst(documentAst)
      ? documentSpacingReading(documentAst)
      : undefined);
  const { caseNumber, caseNumberType, identifiers } =
    decisionReferenceOf(result);
  const textFields = {
    [DECISION_TEXT_FIELD.ABSTRACT]: sanitizeTextField(
      result.textFields[DECISION_TEXT_FIELD.ABSTRACT],
    ),
    [DECISION_TEXT_FIELD.HEADNOTE]: sanitizeTextField(
      result.textFields[DECISION_TEXT_FIELD.HEADNOTE],
    ),
    [DECISION_TEXT_FIELD.LEGAL_SENTENCE]: sanitizeTextField(
      result.textFields[DECISION_TEXT_FIELD.LEGAL_SENTENCE],
    ),
    [DECISION_TEXT_FIELD.SUMMARY]: sanitizeTextField(
      result.textFields[DECISION_TEXT_FIELD.SUMMARY],
    ),
  } as const satisfies DecisionTextFields;
  const storedMetadata = storeDecisionTextFields({
    metadata: result.metadata,
    textFields,
  });
  const metadata = storeDecisionIdentifiersInMetadata(
    Object.fromEntries(
      Object.entries(sanitizeMetadata(storedMetadata)).filter(
        ([key]) => !PIPELINE_OWNED_METADATA_KEYS.has(key),
      ),
    ),
    identifiers,
  );
  if (result.documentRole !== undefined) {
    metadata[DECISION_DOCUMENT_ROLE_METADATA_KEY] = result.documentRole;
  }
  if (result.instance !== undefined) {
    metadata[DECISION_INSTANCE_METADATA_KEY] = result.instance;
  }
  // Adapter metadata describes the publisher. Keep ingestion quality in a
  // reserved pipeline-owned marker so every court gets the same partial-row
  // upgrade/downgrade semantics without relying on court-specific keys.
  const observationDetail = observationDetailOf(result);
  if (
    result.caseNumberIsPlaceholder === true ||
    observationDetail !== OBSERVATION_DETAIL.COMPLETE
  ) {
    metadata[PARTIAL_OBSERVATION_KEY] = {
      caseNumberIsPlaceholder: result.caseNumberIsPlaceholder === true,
      detail: observationDetail,
      isListingOnly: observationDetail === OBSERVATION_DETAIL.LISTING_ONLY,
    };
  }

  const sourceDocumentId = strip(result.sourceDocumentId);
  if (
    result.sourceDocumentId !== undefined &&
    sourceDocumentId !== result.sourceDocumentId
  ) {
    throw new UnpersistableDecisionFieldError({
      message: "Publisher document identity cannot be sanitized",
      field: UNPERSISTABLE_DECISION_FIELDS.SOURCE_DOCUMENT_ID,
    });
  }
  if (
    sourceDocumentId !== undefined &&
    !isPersistableSourceDocumentId(sourceDocumentId)
  ) {
    throw new UnpersistableDecisionFieldError({
      message: "Publisher document identity exceeds storage limits",
      field: UNPERSISTABLE_DECISION_FIELDS.SOURCE_DOCUMENT_ID_LENGTH,
    });
  }

  const court = stripDangerousChars(result.court);
  if (!fitsCitationStorageField("caseNumber", caseNumber)) {
    throw new UnpersistableDecisionFieldError({
      message: "Decision number exceeds storage limits",
      field: UNPERSISTABLE_DECISION_FIELDS.CASE_NUMBER_LENGTH,
    });
  }
  if (!fitsCitationStorageField("court", court)) {
    throw new UnpersistableDecisionFieldError({
      message: "Decision court exceeds storage limits",
      field: UNPERSISTABLE_DECISION_FIELDS.COURT_LENGTH,
    });
  }

  const decisionType = normalizeDecisionType(strip(result.decisionType));
  const ecli = strip(result.ecli);
  // The write planner checks aggregate index bytes against its actual language group key.

  return Result.ok(
    plainTextIngestionResult(
      {
        ...withDetailRefutations(result, observationDetail),
        observationDetail,
        caseNumber,
        court,
        caseNumberType,
        identifiers,
        sourceDocumentId,
        sourceDocumentIdAliases: result.sourceDocumentIdAliases?.filter(
          (identity): identity is string =>
            strip(identity) === identity &&
            isPersistableSourceDocumentId(identity),
        ),
        sourceDocumentIdRepairAliases:
          result.sourceDocumentIdRepairAliases?.filter(
            (identity): identity is string =>
              strip(identity) === identity &&
              isPersistableSourceDocumentId(identity),
          ),
        legacySourceUrls: result.legacySourceUrls
          ?.map((url) => strip(url))
          .filter((url): url is string => url !== undefined),
        legacyEcli: strip(result.legacyEcli),
        legacyCaseNumber: strip(result.legacyCaseNumber),
        sheetNumber: strip(result.sheetNumber),
        fulltext: result.fulltext
          ? collapseSpacedLetters(strip(result.fulltext) ?? "", reading)
          : undefined,
        ecli,
        decisionDate: boundDecisionDate(result.decisionDate),
        decisionType,
        sourceUrl: strip(result.sourceUrl),
        documentUrl: strip(result.documentUrl),
        metadata,
        textFields,
        publisherCitedCases: result.publisherCitedCases?.map((cited) =>
          stripDangerousChars(cited),
        ),
        sections: result.sections?.map((section) => ({
          ...section,
          title:
            section.title === null ? null : stripDangerousChars(section.title),
          text: collapseSpacedLetters(strip(section.text) ?? "", reading),
        })),
        documentAst,
        citationScopes:
          preparedAst.type === "text-only" ? undefined : result.citationScopes,
        sourceRaw: strip(
          result.sourceRaw === undefined
            ? undefined
            : normalizeWordHyphens(result.sourceRaw),
        ),
      },
      metadataUrlSchema,
    ),
  );
};
