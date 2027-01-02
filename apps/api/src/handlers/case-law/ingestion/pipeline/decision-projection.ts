import { panic, Result } from "better-result";
import type { InferOk } from "better-result";

import type { ExtractionWarnings } from "@stll/api-contract/case-law-extraction-warnings";
import type { DecisionLanguageIdentity } from "@stll/case-law-ingestion-core/adapter-manifest";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import {
  CITATION_SCOPE_METADATA_KEY,
  citationScopeEnvelope,
  CitationScopesRejectedError,
} from "@stll/case-law-parsers/citation-scopes";
import {
  markupResidueIn,
  markupResidueWarnings,
} from "@stll/case-law-parsers/markup-residue";
import {
  TEXT_ENCODING_INCOMPLETE,
  TEXT_MISDECODED,
  textEncodingReport,
} from "@stll/case-law-parsers/text-encoding";
import {
  AST_MARKUP_RESIDUE,
  storedDecisionSignal,
} from "@stll/case-law-parsers/validate-ast";
// parser-output-unchanged: list operations retain element order, numeric bounds and predicate ordering.
/**
 * What a write stores for a decision's own row, decided from the observation
 * alone: the prepared result, its citations and identifiers, its docket and
 * language columns, and the quality of the document it stores.
 *
 * Apart from the write's storage and database steps, so an offline plan
 * reads it without storage or database settings.
 */
import { pushEach } from "@stll/collections";
import { hasReadableAst } from "@stll/legal-ast/document-ast";
import type { DocumentAst } from "@stll/legal-ast/document-ast";

import {
  type CitationSourceKey,
  citingDecisionIdentityForSource,
  type DecisionCitationExtraction,
  type DecisionCitationRejection,
  decisionIdentifiersFromMetadata,
  extractDecisionCitations,
  normalizeDecisionIdentifierIn,
} from "@/api/handlers/case-law/ingestion/citation-extractor";
import { withoutSelfCitations } from "@/api/handlers/case-law/ingestion/pipeline/citations";
import type {
  CorpusWritePayload,
  loadPendingMirrorPayload,
} from "@/api/handlers/case-law/ingestion/pipeline/corpus-mirror";
import { decisionDocketColumns } from "@/api/handlers/case-law/ingestion/pipeline/decision-docket-columns";
import { nssPublisherColumns } from "@/api/handlers/case-law/ingestion/pipeline/nss-publisher-columns";
import type { SafeId } from "@/api/lib/branded-types";
import { toPlainTextMetadataObject } from "@/api/lib/case-law/plain-text";
import type { PlainTextError } from "@/api/lib/case-law/plain-text";
import { fitsSearchCandidateRow } from "@/api/lib/case-law/search-candidate-row-bound-sql";
import {
  UNPERSISTABLE_DECISION_FIELDS,
  UnpersistableDecisionFieldError,
} from "@/api/lib/errors/tagged-errors";
import { decisionLanguageGroupKey } from "@/api/lib/legal-search/decision-language-identity";
import { decisionSections } from "@/api/lib/legal-search/decision-payload";
import { parsePrimaryReferenceType } from "@/api/lib/legal-search/decision-primary-reference";
import { logger } from "@/api/lib/observability/logger";

/** What the projection of one observation is planned from. */
type DecisionProjectionInput = {
  /** What the source declares groups its language versions. */
  languageIdentity: DecisionLanguageIdentity;
  metadataUrlSchema?: unknown;
  result: IngestionResult;
  sourceId: SafeId<"caseLawSource">;
  sourceKey: CitationSourceKey;
};

/** The writer contract without the head-matter order rule, with content. */
export const hasPreparedUsableAst = (
  ast: IngestionResult["documentAst"] | null,
): ast is DocumentAst => hasReadableAst(ast);

export type PendingMirrorPayload = InferOk<
  Awaited<ReturnType<typeof loadPendingMirrorPayload>>
>;

type ReportStoredDocumentQualityOptions = {
  result: Pick<
    IngestionResult,
    "caseNumber" | "language" | "sourceUrl" | "documentUrl"
  >;
  payload: Pick<CorpusWritePayload, "text" | "ast">;
  sourceId: SafeId<"caseLawSource">;
  preserveStoredDocument: boolean;
  pendingMirrorPayload: PendingMirrorPayload | null;
};

/**
 * Report a stored decision with no text, text without structure, or markup
 * that survived into its text.
 *
 * The retention check (`retention/retention-check.ts`) reports the
 * quality of every parsed document against its source's projection,
 * but a source whose parser never runs builds no document for it to
 * check. Emit the same signal here so every stored decision is
 * accounted for, and
 * split the severity the same way: no text is an error, text without
 * structure is a warning. A refresh that preserves the stored document
 * reports nothing: it did not store an empty decision, it left a full
 * one alone, and these errors are what an operator sweeps for.
 */
export const storedDocumentQuality = ({
  result,
  payload: { text: fulltext, ast: documentAst },
  sourceId,
  preserveStoredDocument,
  pendingMirrorPayload,
}: ReportStoredDocumentQualityOptions): {
  warnings: ExtractionWarnings | undefined;
  /** Log what the stored document's quality says; the write calls it. */
  report: () => void;
} => {
  if (preserveStoredDocument || pendingMirrorPayload !== null) {
    return { warnings: undefined, report: () => undefined };
  }
  const reports: (() => void)[] = [];
  const warnings = markupResidueWarnings(fulltext ?? "");
  const astBlocks = hasPreparedUsableAst(documentAst)
    ? documentAst.blocks.length
    : 0;
  const signal = storedDecisionSignal({
    hasFulltext: Boolean(fulltext),
    astBlocks,
  });
  if (signal) {
    warnings.push({
      rule: fulltext ? "ast-missing" : "document-empty",
      count: 1,
      firstOffsets: [],
    });
    const subject = {
      sourceId,
      caseNumber: result.caseNumber,
      language: result.language,
      url: result.sourceUrl ?? result.documentUrl ?? "",
      fulltextLength: fulltext?.length ?? 0,
    };
    reports.push(() => {
      if (signal.level === "error") {
        logger.error(signal.event, subject);
      } else {
        logger.warn(signal.event, subject);
      }
    });
  }

  // Same reasoning for markup that survived into the text: the retention
  // check reports a parsed document's blocks, so this covers the
  // decisions no parser produced — the source's payload stored verbatim
  // as the document. Skipped where a stored document is being preserved,
  // which stores no text of its own.
  const storedResidue =
    astBlocks > 0 || !fulltext ? undefined : markupResidueIn(fulltext);
  if (storedResidue) {
    reports.push(() => {
      logger.error(AST_MARKUP_RESIDUE, {
        sourceId,
        caseNumber: result.caseNumber,
        language: result.language,
        url: result.sourceUrl ?? result.documentUrl ?? "",
        residueRule: storedResidue.rule,
        residueAnchorId: "fulltext",
        residueExcerpt: storedResidue.excerpt,
      });
    });
  }

  // Text read through the wrong character set, by the adapter or upstream.
  // Checked on every stored text, parsed or not: the parser sees the text
  // after decoding and cannot tell either.
  const encoding = !fulltext
    ? undefined
    : textEncodingReport(fulltext, result.language);
  const subject = {
    sourceId,
    caseNumber: result.caseNumber,
    language: result.language,
    url: result.sourceUrl ?? result.documentUrl ?? "",
  };
  if (encoding) {
    pushEach(warnings, encoding.warnings);
  }
  switch (encoding?.type) {
    case undefined:
      break;
    case "misdecoded": {
      const { fields } = encoding;
      reports.push(() => {
        logger.error(TEXT_MISDECODED, { ...subject, ...fields });
      });
      break;
    }
    case "incomplete": {
      const { fields } = encoding;
      reports.push(() => {
        logger.warn(TEXT_ENCODING_INCOMPLETE, { ...subject, ...fields });
      });
      break;
    }
    default:
      encoding satisfies never;
      panic("Unhandled text encoding report");
  }
  return {
    warnings,
    report: () => {
      for (const report of reports) {
        report();
      }
    },
  };
};

/** Replace an untrusted scope envelope with the one attached to the final AST. */
const preparedCitationMetadata = (
  {
    metadata,
    citationScopes,
  }: Pick<IngestionResult, "metadata" | "citationScopes">,
  documentAst: IngestionResult["documentAst"],
) => {
  const {
    [CITATION_SCOPE_METADATA_KEY]: _untrustedScope,
    ...ordinaryMetadata
  } = metadata;
  return citationScopes && hasPreparedUsableAst(documentAst)
    ? {
        ...ordinaryMetadata,
        [CITATION_SCOPE_METADATA_KEY]: citationScopeEnvelope(
          documentAst,
          citationScopes,
        ),
      }
    : ordinaryMetadata;
};

/**
 * The citations a document makes, read out of its sections the way its
 * country cites, with its AST where it has a usable one. The one owner of
 * the extraction step: a write reads an observation's document through it,
 * and a stored re-derivation the row's stored document.
 */
export const readDocumentCitations = ({
  citationScopes,
  country,
  decisionNumber,
  decisionYear,
  documentAst,
  language,
  sections,
  sourceKey,
}: Pick<IngestionResult, "citationScopes" | "country" | "language"> & {
  decisionNumber?: number | undefined;
  decisionYear?: number | undefined;
  documentAst: IngestionResult["documentAst"] | null;
  sections: ReturnType<typeof decisionSections>;
  sourceKey: CitationSourceKey;
}): Result<DecisionCitationExtraction, DecisionCitationRejection> => {
  if (citationScopes && !hasPreparedUsableAst(documentAst)) {
    return Result.err(
      new CitationScopesRejectedError({
        message: "Citation scopes require a document AST",
        defect: "invalid-envelope",
        opinionId: "",
      }),
    );
  }
  return extractDecisionCitations({
    country,
    language,
    sourceKey,
    decisionYear,
    decisionNumber,
    sections: sections.map(({ index, text }) => ({
      index,
      text,
    })),
    documentAst: hasPreparedUsableAst(documentAst) ? documentAst : undefined,
    citationScopes,
  });
};

/**
 * The result as a write stores it: its citations read out of its document,
 * that document annotated with them, and its metadata in plain text with
 * the scope envelope of that document. The one owner of this step: replay
 * compares what a write would store through it too.
 */
const prepareDecisionResult = ({
  metadataUrlSchema,
  result,
  sourceKey,
}: Pick<
  DecisionProjectionInput,
  "metadataUrlSchema" | "result" | "sourceKey"
>): Result<
  {
    citations: DecisionCitationExtraction["citations"];
    /** The metadata before it is made plain text, as the write keys it. */
    metadata: ReturnType<typeof preparedCitationMetadata>;
    result: IngestionResult;
    /** The observation's sections, as citations were read from them. */
    sections: ReturnType<typeof decisionSections>;
  },
  DecisionCitationRejection | PlainTextError
> => {
  const sections = decisionSections(result);
  const { decisionYear, decisionNumber } = citingDecisionIdentityForSource(
    sourceKey,
    result,
  );
  const extraction = readDocumentCitations({
    country: result.country,
    language: result.language,
    sourceKey,
    decisionYear,
    decisionNumber,
    sections,
    documentAst: result.documentAst,
    citationScopes: result.citationScopes,
  });
  if (Result.isError(extraction)) {
    return Result.err(extraction.error);
  }
  const finalAst = extraction.value.documentAst ?? result.documentAst;
  const metadata = preparedCitationMetadata(result, finalAst);
  const plainMetadata = toPlainTextMetadataObject(metadata, metadataUrlSchema);
  if (plainMetadata.isErr()) {
    return Result.err(plainMetadata.error);
  }
  return Result.ok({
    citations: extraction.value.citations,
    metadata,
    result: { ...result, documentAst: finalAst, metadata: plainMetadata.value },
    sections,
  });
};

/**
 * What a write stores for a decision's own row, decided from the observation
 * alone: the prepared result, its identifiers and the citations it makes,
 * its docket and publisher columns, and its language group. The one owner
 * of this projection: the write plans with it, and replay compares what it
 * would store through it.
 */
export const planDecisionProjection = ({
  languageIdentity,
  metadataUrlSchema,
  result,
  sourceId,
  sourceKey,
  onCitations,
}: DecisionProjectionInput & {
  /** Told the citations the document makes, as soon as they are read. */
  onCitations?: (citations: DecisionCitationExtraction["citations"]) => void;
}): Result<
  {
    caseNumberType: ReturnType<typeof parsePrimaryReferenceType>;
    citations: DecisionCitationExtraction["citations"];
    docketColumns: ReturnType<typeof decisionDocketColumns> &
      ReturnType<typeof nssPublisherColumns>;
    identifierRows: ReturnType<typeof plannedIdentifiers>["identifierRows"];
    languageGroupKey: ReturnType<typeof decisionLanguageGroupKey>;
    preparedMetadata: ReturnType<typeof preparedCitationMetadata>;
    preparedResult: IngestionResult;
    sections: ReturnType<typeof decisionSections>;
  },
  DecisionCitationRejection | PlainTextError | UnpersistableDecisionFieldError
> => {
  const prepared = prepareDecisionResult({
    metadataUrlSchema,
    result,
    sourceKey,
  });
  if (Result.isError(prepared)) {
    return Result.err(prepared.error);
  }
  const {
    citations: extractedCitations,
    metadata: preparedMetadata,
    result: preparedResult,
    sections,
  } = prepared.value;
  const caseNumberType = parsePrimaryReferenceType(result.caseNumberType);
  const { decisionIdentifiers, identifierRows } = plannedIdentifiers(
    result,
    caseNumberType,
  );
  const citations = withoutSelfCitations(
    extractedCitations,
    decisionIdentifiers,
  );
  onCitations?.(citations);

  const languageGroupKey = decisionLanguageGroupKey({
    caseNumber: result.caseNumber,
    ecli: result.ecli,
    languageIdentity,
    sourceDocumentId: result.sourceDocumentId,
    sourceId,
  });
  if (
    !fitsSearchCandidateRow({
      court: result.court,
      decisionType: result.decisionType,
      languageGroupKey,
    })
  ) {
    return Result.err(
      new UnpersistableDecisionFieldError({
        message: "Decision search candidate exceeds storage byte limits",
        field: UNPERSISTABLE_DECISION_FIELDS.SEARCH_CANDIDATE_BYTES,
      }),
    );
  }
  return Result.ok({
    caseNumberType,
    citations,
    docketColumns: {
      ...decisionDocketColumns({
        caseNumber: result.caseNumber,
        caseNumberType,
        country: result.country,
      }),
      // Written wherever the docket columns are: the insert and the refresh.
      ...nssPublisherColumns(preparedMetadata),
    },
    identifierRows,
    languageGroupKey,
    preparedMetadata,
    preparedResult,
    sections,
  });
};

/**
 * The identifier rows a decision is written with, each keyed by the function
 * every reader normalizes a reference with.
 */
export const plannedIdentifiers = (
  result: IngestionResult,
  caseNumberType: ReturnType<typeof parsePrimaryReferenceType>,
) => {
  const decisionIdentifiers = decisionIdentifiersFromMetadata({
    caseNumber: result.caseNumber,
    caseNumberType,
    ecli: result.ecli ?? null,
    identifiers: result.identifiers,
    jurisdiction: result.country,
  });
  return {
    decisionIdentifiers,
    identifierRows: decisionIdentifiers.map((identifier) => ({
      type: identifier.type,
      value: identifier.value,
      normalizedValue: normalizeDecisionIdentifierIn(
        result.country,
        identifier,
      ),
    })),
  };
};
