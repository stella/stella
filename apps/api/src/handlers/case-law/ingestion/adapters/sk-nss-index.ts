import { panic, Result, TaggedError } from "better-result";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { IMPORT_SOURCE_MANIFESTS } from "@stll/case-law-ingestion-core/adapter-manifest";
import { IMPORT_SOURCE_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  encodeSourceRawEnvelope,
  type IngestionResult,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  type SourceFieldDisposition,
  type SourceFieldInventory,
  type SourceSurfaceCensus,
  STORED_RAW_REPARSE_REJECTION,
  STORED_RAW_REPLAY_STATUS,
  type StoredRawReparseInput,
  type StoredRawReparseValue,
  storedSourceSurface,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { sourceFingerprint } from "@stll/case-law-ingestion-core/source-fingerprint";
import { readStoredDocumentObject } from "@stll/case-law-ingestion-core/stored-document-replay";
import { readStoredRawReparseResult } from "@stll/case-law-ingestion-core/stored-raw-reparse-boundary";
import {
  courtPdfOutcome,
  unsettledCourtPdf,
} from "@stll/case-law-parsers/court-pdf-text";
import {
  NO_SK_OMITTED_LINES,
  type SkOmittedLines,
} from "@stll/case-law-parsers/sk-courts";
import { declareFingerprintFields } from "@stll/errors";
import { hasUsableAst } from "@stll/legal-ast/document-ast";

import {
  readSkCourtIndexFacts,
  type SkCourtIndexKnownRow,
} from "@/api/handlers/case-law/ingestion/adapters/sk-court-index";
import {
  COURT,
  identityOf,
  INDEX_RECORD_PART,
  listRecordFields,
  NO_DOCUMENT_URL,
  rejected,
  rowField,
  SEARCH_PAGE,
  storedRow,
} from "@/api/handlers/case-law/ingestion/adapters/sk-nss-record";
import { RETENTION_PROJECTION_FAILURE } from "@/api/handlers/case-law/ingestion/retention/retention-policy";
import { printedHeaderJudge } from "@/api/handlers/case-law/ingestion/retention/sources/sk-courts-document";
import {
  checkSkDocument,
  type SkDocumentCheck,
} from "@/api/handlers/case-law/ingestion/sk-document-check";
import { checkedDecisionMetadata } from "@/api/lib/case-law/decision-text";
import { decisionTypeKey } from "@/api/lib/case-law/decision-type-key";
import type {
  SkCourtIndexFacts,
  SkCourtIndexReadEntry,
  SkCourtIndexRow,
} from "@/api/lib/legal-search/sk-collection-enrichment";
import {
  type BackfilledDocument,
  parsePendingDocument,
} from "@/api/lib/legal-search/sk-document-parser";

const DOCUMENT_PDF_PART = "document-pdf";

/** Version of the decision built from an index record and its PDF. */
export const SK_NSS_INDEX_PARSER_VERSION = 3;

/**
 * Fields that carry the court's keywords and sentences. They stay out of the
 * decision's payload and are stored whole with the sentences, so either can be
 * withdrawn without the other.
 */
const SENTENCE_FIELDS = [
  "hesla_pre_evidenciu",
  "keywords_clean",
  "pravna_veta",
  "ZR_pravna_veta",
  "highlights",
] as const satisfies readonly (keyof SkCourtIndexKnownRow)[];

const decisionRowOf = (row: SkCourtIndexRow): SkCourtIndexRow => {
  const withheld: readonly string[] = SENTENCE_FIELDS;
  return Object.fromEntries(
    Object.entries(row).filter(([field]) => !withheld.includes(field)),
  );
};

/** What the decision is built from: the row it stores and what that states. */
type IndexDecision = { facts: SkCourtIndexFacts; row: SkCourtIndexRow };

const indexDecisionOf = (row: SkCourtIndexRow): IndexDecision | null => {
  const facts = readSkCourtIndexFacts(row);
  return facts === null ? null : { facts, row };
};

/** A parsed PDF, with the header rows the parser kept out of its text. */
type ReadDocument = {
  document: BackfilledDocument;
  omittedLines: SkOmittedLines;
};

const assembleDecision = (
  { facts, row }: IndexDecision,
  pdfBytes: Uint8Array,
  { document, omittedLines }: ReadDocument,
): IngestionResult => {
  const sourceRaw = encodeSourceRawEnvelope({
    [INDEX_RECORD_PART]: JSON.stringify(row),
  });
  const sourceRawObjects = {
    [DOCUMENT_PDF_PART]: { bytes: pdfBytes, contentType: PDF_MIME_TYPE },
  };
  return plainTextIngestionResult({
    ...identityOf(facts),
    metadata: checkedDecisionMetadata({
      ...NO_DOCUMENT_URL,
      caseNumber: facts.docket,
      ecli: facts.ecli,
      court: COURT,
      decisionDate: facts.decisionDate,
      decisionType: facts.form,
      decisionTypeKey: decisionTypeKey(facts.form),
      identifikacneCislo: facts.fileNumber,
      // The index names the panel; only the PDF's own header names the judge.
      judge: printedHeaderJudge(omittedLines.metadataRows) ?? undefined,
      originCourt: facts.originCourt ?? undefined,
      originCaseNumber: facts.originDocket ?? undefined,
      courtIndex: {
        panel: facts.panel,
        outcome: facts.outcome,
        issuedUnder: facts.issuedUnder,
        substantiveProvisions: facts.substantiveProvisions,
        proceduralProvisions: facts.proceduralProvisions,
        citedCases: facts.citedCases,
        collection: facts.collection,
        constitutionalReview: facts.constitutionalReview,
        separateOpinion: facts.separateOpinion,
        chamber: facts.chamber,
      },
    }),
    fulltext: document.fulltext,
    documentAst: document.documentAst,
    sections: document.sections,
    rawHash: sourceFingerprint({ sourceRaw, sourceRawObjects }),
    parserVersion: SK_NSS_INDEX_PARSER_VERSION,
    sourceRaw,
    sourceRawObjects,
    sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  });
};

type ParsedDocument =
  | ({ status: "parsed" } & ReadDocument)
  | { status: "no-text" }
  /** The PDF's pages do not settle its text; a person has to look. */
  | { status: "unsettled"; detail: string }
  | { status: "rejected"; detail: string };

const parseDocument = async (
  facts: SkCourtIndexFacts,
  pdfBytes: Uint8Array,
): Promise<ParsedDocument> => {
  let omittedLines = NO_SK_OMITTED_LINES;
  const read = await courtPdfOutcome(
    async () =>
      await parsePendingDocument(
        {
          caseNumber: facts.docket,
          ecli: facts.ecli,
          court: COURT,
          decisionDate: facts.decisionDate,
          decisionType: facts.form,
        },
        pdfBytes,
        (omitted) => {
          omittedLines = omitted;
        },
      ),
  );
  const unsettled = Result.isError(read)
    ? unsettledCourtPdf(read.error)
    : undefined;
  if (unsettled !== undefined) {
    return { status: "unsettled", detail: unsettled };
  }
  // A file that does not open says nothing about the record: the load fails
  // it and asks for it again.
  const parsed = read.unwrap("The court PDF could not be opened.");
  if (Result.isError(parsed)) {
    return {
      status: "rejected",
      detail: `${parsed.error.code}: ${parsed.error.paths.join(", ")}`,
    };
  }
  const document = parsed.value;
  return document === undefined || !hasUsableAst(document.documentAst)
    ? { status: "no-text" }
    : { status: "parsed", document, omittedLines };
};

/** A fetched PDF that gives no decision to store; `message` says what is missing. */
export class SkNssIndexIncompleteError extends TaggedError(
  "SkNssIndexIncompleteError",
)<{
  reason:
    | "no-text"
    | "rejected"
    | "check-failed"
    | "unchecked"
    /** The comparison itself stopped; it says nothing about the document. */
    | "check-interrupted";
  message: string;
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

const incompleteCheck = (
  check: Exclude<SkDocumentCheck, { status: "passed" }>,
) =>
  check.status === "failed"
    ? new SkNssIndexIncompleteError({
        reason: "check-failed",
        message: check.codes.join(", "),
      })
    : new SkNssIndexIncompleteError({
        reason:
          check.reason === RETENTION_PROJECTION_FAILURE.WORKER_FAILED
            ? "check-interrupted"
            : "unchecked",
        message: check.reason,
      });

/**
 * One decision from its index record and its PDF, by the parser every Slovak
 * decision PDF goes through. A PDF without readable text, or whose text the
 * parser did not keep whole, is an incomplete outcome and never a decision.
 */
export const buildSkNssIndexDecision = async (
  { row }: Pick<SkCourtIndexReadEntry, "row">,
  pdfBytes: Uint8Array,
): Promise<Result<IngestionResult, SkNssIndexIncompleteError>> => {
  const decision =
    indexDecisionOf(decisionRowOf(row)) ??
    panic("A read index row states its decision");
  const { facts } = decision;
  const parsed = await parseDocument(facts, pdfBytes);
  switch (parsed.status) {
    case "no-text":
      return Result.err(
        new SkNssIndexIncompleteError({
          reason: "no-text",
          message: "The PDF holds no readable text",
        }),
      );
    case "unsettled":
    case "rejected":
      return Result.err(
        new SkNssIndexIncompleteError({
          reason: "rejected",
          message: parsed.detail,
        }),
      );
    case "parsed":
      break;
    default:
      parsed satisfies never;
      return panic("Unhandled Slovak document outcome");
  }
  const { document, omittedLines } = parsed;
  const check = await checkSkDocument({
    pdfBytes,
    blocks: hasUsableAst(document.documentAst)
      ? document.documentAst.blocks
      : [],
    header: {
      omittedLines,
      decision: {
        court: COURT,
        caseNumber: facts.docket,
        ecli: facts.ecli,
        decisionDate: facts.decisionDate,
        identifikacneCislo: facts.fileNumber,
        judge: printedHeaderJudge(omittedLines.metadataRows),
      },
    },
  });
  return check.status === "passed"
    ? Result.ok(assembleDecision(decision, pdfBytes, parsed))
    : Result.err(incompleteCheck(check));
};

const reparseDecision = async (
  stored: StoredRawReparseInput,
): Promise<StoredRawReparseValue> => {
  const row = storedRow(stored);
  const decision = row === null ? null : indexDecisionOf(row);
  if (decision === null) {
    return rejected(
      STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT,
      "The stored payload holds no index record",
    );
  }
  const { facts } = decision;
  if (facts.ecli !== stored.sourceDocumentId) {
    return rejected(
      STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
      "The stored index record names another decision",
    );
  }
  const read = await readStoredDocumentObject(stored, DOCUMENT_PDF_PART);
  if (Result.isError(read)) {
    return read;
  }
  if (read.value === null) {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.INCOMPLETE_METADATA,
      status: STORED_RAW_REPLAY_STATUS.METADATA_ONLY,
      detail: "The stored payload names no document object",
    };
  }
  const parsed = await parseDocument(facts, read.value);
  switch (parsed.status) {
    case "parsed":
      return {
        type: "parsed",
        result: assembleDecision(decision, read.value, parsed),
      };
    case "no-text":
      return rejected(
        STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT,
        "The stored PDF parsed without document layout",
      );
    case "unsettled":
      return rejected(
        STORED_RAW_REPARSE_REJECTION.UNSETTLED_DOCUMENT,
        parsed.detail,
      );
    case "rejected":
      return rejected(STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT, parsed.detail);
    default:
      parsed satisfies never;
      return panic("Unhandled Slovak document outcome");
  }
};

const metadataField = (key: string): SourceFieldDisposition => ({
  disposition: "stored",
  target: { type: "metadata", key },
});

const indexField = (field: string): SourceFieldDisposition => ({
  disposition: "stored",
  target: { type: "metadata", key: "courtIndex", path: [field] },
});

const READ_AS = "The metadata states it in the record's own terms";
const NOT_READ =
  "It restates a read field, or describes the search or the file";

const SK_NSS_INDEX_SOURCE_FIELDS = {
  ecli: { disposition: "stored", target: { type: "identity" } },
  spis: metadataField("caseNumber"),
  ics: metadataField("identifikacneCislo"),
  datumrozhodnutia: metadataField("decisionDate"),
  forma: metadataField("decisionType"),
  sud1stupna: metadataField("originCourt"),
  spis1stupna: metadataField("originCaseNumber"),
  senat: indexField("panel"),
  sposobvybavenia: indexField("outcome"),
  rozhodnutie_vydane_podla: indexField("issuedUnder"),
  dotknute_hmotnopravne_ustanovenia: indexField("substantiveProvisions"),
  dotknute_procesnopravne_ustanovenia: indexField("proceduralProvisions"),
  case_law_citations: rowField("case_law_citations", READ_AS),
  is_zbierkove: rowField("is_zbierkove", READ_AS),
  ZR_znacka: rowField("ZR_znacka", READ_AS),
  is_preskumane_us: rowField("is_preskumane_us", READ_AS),
  us_spis: rowField("us_spis", READ_AS),
  has_rsos: rowField("has_rsos", READ_AS),
  is_special_senat: rowField("is_special_senat", READ_AS),
  has_pravna_veta: rowField(
    "has_pravna_veta",
    "The sentences themselves are stored apart from the decision",
  ),
  votum_anonymizovane: rowField(
    "votum_anonymizovane",
    "The metadata states only whether a separate opinion exists",
  ),
  pdf_size_bytes: rowField("pdf_size_bytes", NOT_READ),
  pdf_zr_size_bytes: rowField("pdf_zr_size_bytes", NOT_READ),
  ZR: rowField("ZR", NOT_READ),
  rsos: rowField("rsos", NOT_READ),
  us_zmienka: rowField("us_zmienka", NOT_READ),
  score: rowField("score", NOT_READ),
} as const satisfies Record<
  keyof Omit<SkCourtIndexKnownRow, (typeof SENTENCE_FIELDS)[number]>,
  SourceFieldDisposition
>;

const SK_NSS_INDEX_INVENTORY: SourceFieldInventory = {
  status: "declared",
  fields: SK_NSS_INDEX_SOURCE_FIELDS,
  listSourceFields: listRecordFields,
};

export const skNssIndexImport = {
  key: IMPORT_SOURCE_KEYS.SK_NSS_INDEX,
  name: IMPORT_SOURCE_MANIFESTS[IMPORT_SOURCE_KEYS.SK_NSS_INDEX].name,
  country: IMPORT_SOURCE_MANIFESTS[IMPORT_SOURCE_KEYS.SK_NSS_INDEX].country,
  language: "sk",
  reparseStoredRaw: async (stored: StoredRawReparseInput) =>
    readStoredRawReparseResult(await reparseDecision(stored)),
  sourceFields: SK_NSS_INDEX_INVENTORY,
  sourceSurfaces: {
    surfaces: {
      "index-record": storedSourceSurface(INDEX_RECORD_PART),
      "document-pdf": storedSourceSurface(DOCUMENT_PDF_PART),
      "search-page": SEARCH_PAGE,
    },
  } satisfies SourceSurfaceCensus,
} as const;
