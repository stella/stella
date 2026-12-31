// parser-output-unchanged: Settle publisher reads after validation without changing parsed decisions.
import { panic, Result } from "better-result";
import * as v from "valibot";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import {
  READER_MISS_STATUS,
  type ReaderMiss,
  type TextAbsenceReason,
} from "@stll/api-contract/case-law-text-field";
import {
  inspectPublisherJson,
  readPublisherTextPage,
  settleCheckedPublisherPage,
} from "@stll/case-law-adapters/publisher-page";
import { publisherRequestIntervalMs } from "@stll/case-law-adapters/publisher-policy";
import {
  readCheckedDocumentBytes,
  readPageResponseText,
  readPublisher,
  unreadPublisherError,
} from "@stll/case-law-adapters/publisher-read";
import { adapterCatch } from "@stll/case-law-adapters/utils";
import { ADAPTER_MANIFESTS } from "@stll/case-law-ingestion-core/adapter-manifest";
import {
  ADAPTER_KEYS,
  PARSER_VERSIONS,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  EMPTY_AST,
  encodeSourceRawEnvelope,
  type IngestionResult,
  PUBLISHER_REQUEST,
  type PublisherRequest,
  readStoredRawListing,
  type ReconciliationBuildOutcome,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  SOURCE_TOTAL_PROBE_FAILURE,
  type SourceFieldDisposition,
  sourceTotalListed,
  sourceTotalProbeFailed,
  STORED_RAW_REPARSE_REJECTION,
  STORED_RAW_REPLAY_STATUS,
  type StoredRawReparseInput,
  type StoredRawReparseValue,
  storedSourceSurface,
  type UnreadListedItem,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { createDocumentReadSequence } from "@stll/case-law-ingestion-core/publisher-page";
import type { ReadUnavailableCause } from "@stll/case-law-ingestion-core/read-outcome";
import { restrictOutboundUrl } from "@stll/case-law-ingestion-core/restrict-outbound-url";
import { defineSourceAdapter } from "@stll/case-law-ingestion-core/source-adapter-definition";
import { sourceFingerprint } from "@stll/case-law-ingestion-core/source-fingerprint";
import { readStoredDocumentObject } from "@stll/case-law-ingestion-core/stored-document-replay";
import { courtParagraphNumbers } from "@stll/case-law-parsers/court-paragraph-numbers";
import {
  courtPdfFailure,
  unsettledCourtPdf,
} from "@stll/case-law-parsers/court-pdf-text";
import { createParagraphLineReader } from "@stll/case-law-parsers/document-footnotes";
import {
  assemblePdfParagraphs,
  extractPdfBodyAndNotes,
  PDF_PARAGRAPH_START,
  pdfNotesOf,
  pdfRunInlines,
} from "@stll/case-law-parsers/pdf-bands";
import type { PdfRun } from "@stll/case-law-parsers/pdf-bands";
import { isRtf, readRtf } from "@stll/case-law-parsers/rtf-reader";
import { runContentVisibleText } from "@stll/case-law-parsers/run-content-text";
// parser-output-unchanged: list operations retain element order, numeric bounds and predicate ordering.
// parser-output-unchanged: [cz-uohs] a failed source total keeps the refusal behind it; no decision it builds changes.
// parser-output-unchanged: [cz-uohs] the reconciliation compares a record's listed documents with those its row states; no decision it builds changes.
// parser-output-unchanged: [cz-uohs] The instance code list moves to cz-uohs-instance.ts, shared with the stored-row repair; an entry is matched by its exact IRI, and every stored record states one of the list's two IRIs, so parsed output is unchanged.
// parser-output-unchanged: [cz-uohs] Declare the reconciliation listing's existing one-page bound without changing reads or parsed records.
// parser-output-unchanged: The checked publisher boundary classifies non-data responses and retains the existing projection of served records.
// parser-output-unchanged: [cz-uohs] extracted pure adapter runtime, PL, and AT-RIS modules into @stll/case-law-adapters; parsed output is unchanged.
// parser-output-unchanged: extracted pure adapter runtime, PL, and AT-RIS modules into @stll/case-law-adapters; parsed output is unchanged.
// parser-output-unchanged: pure helper and publisher-gate hook imports moved to @stll/case-law-ingestion-core; parser output unchanged.
// parser-output-unchanged: imports moved to @stll/case-law-ingestion-core; runtime behavior unchanged.
// parser-output-unchanged: jurisdiction parser imports moved to @stll/case-law-parsers.
// parser-output-unchanged: imports moved unchanged to @stll/case-law-parsers.
// parser-output-unchanged: [cz-uohs] exports the printed decision-type set for the type census; parsing is unchanged.
// parser-output-unchanged: adds an explicit exact-document recovery capability; standing crawl and stored replay outputs are unchanged.
// parser-output-unchanged: A null list now reads as empty; records that parsed before keep their exact output.
// parser-output-unchanged: a page states whether the publisher was asked; parsed decision output is unchanged.
// parser-output-unchanged: imports ingestion bindings directly from their existing owner.
// parser-output-unchanged: Stored-object replay reuses the ingestion PDF parser and assembly without changing their output.
import { pushEach } from "@stll/collections";
import type {
  BlockContent as FolioBlockContent,
  Document as FolioDocument,
  Paragraph as FolioParagraph,
  ParagraphContent as FolioParagraphContent,
} from "@stll/docx-core/model";
import { ZipArchive } from "@stll/docx-core/zip";
import {
  caseLawSectionHeading,
  isHeadingTitleShape,
} from "@stll/legal-ast/case-law-heading";
import {
  CZ_JUDGE_NAME_RE,
  czechAuthorityHeadRoles,
  isCzechAuthorityDecisionTitle,
  isCzechAuthoritySignatureLine,
  isCzechInstructionHeading,
  isCzechReasonsHeading,
} from "@stll/legal-ast/czech-document-roles";
import {
  DECISION_IDENTIFIER_TYPES,
  isDecisionIdentifier,
} from "@stll/legal-ast/decision-identifier";
import type {
  Block,
  DocumentAst,
  HeadingLevel,
  Inline,
  ParagraphRole,
} from "@stll/legal-ast/document-ast";
import { projectPlainText } from "@stll/legal-ast/document-ast";
// parser-output-unchanged: the shared owner spells the same positional anchor.
import { positionalBlockAnchor } from "@stll/legal-ast/stable-block-anchors";
import { decodeUtf8 } from "@stll/mojibake/declared-charset";
import { sha256Hex } from "@stll/sha256/bun";
import { parsePlainDate, Temporal } from "@stll/time";

import {
  CZ_UOHS_LETTERHEAD_SPAN,
  czUohsIdentity,
  czUohsLetterheadDate,
  type CzUohsListedNumbers,
} from "@/api/handlers/case-law/ingestion/adapters/cz-uohs-letterhead";
import {
  absentDecisionTextFields,
  checkedDecisionMetadata,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import {
  READ_OUTCOME_METADATA_KEY,
  type ReadOutcome,
  type StoredReadOutcome,
} from "@/api/lib/errors/read-outcome";
import type { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import { parseScannedDocx } from "@/api/lib/file-scan/document-parsers";
import {
  isDocumentParserLimitError,
  isTransientDocxParserError,
} from "@/api/lib/file-scan/docx-parser-errors";
import { publisherDocument } from "@/api/lib/file-scan/publisher-document";
import { logger } from "@/api/lib/observability/logger";
import { isRecord } from "@/api/lib/type-guards";

import { czUohsInstanceOf } from "./cz-uohs-instance";

const LISTING_URL = "https://uohs.gov.cz/opendata/rozhodnuti.jsonld";
const ORIGIN = "https://uohs.gov.cz";
const HOST_POLICY = { type: "exact-origin", origins: [ORIGIN] } as const;
// parser-output-unchanged: request deadlines only; no parsed record changes.
export const CZ_UOHS_PAGE_SIZE = 20;
const PAGE_SIZE = CZ_UOHS_PAGE_SIZE;
/**
 * Version 2 walks the export in detail-number order. A version 1 cursor names
 * an address in the former address order, which says nothing about detail
 * numbers, so none of its fields is kept: the first cycle that reads it takes
 * the highest detail number in that cycle's listing as the frontier and
 * fetches no document. Every record below that frontier the source does not
 * hold is reconciliation's to fetch.
 */
const CURSOR_VERSION = 2;
const FORMER_CURSOR_VERSION = 1;

/** Ceiling for one decision document read. */
export const CZ_UOHS_DOCUMENT_TIMEOUT_MS = 120_000;

/**
 * Ceiling for one read of the export, uncompressed. The whole holding is one
 * document of some 35 MB that arrives in tens of seconds; the shared listing
 * deadline is sized for one page of a paged listing.
 */
export const CZ_UOHS_LISTING_TIMEOUT_MS = 90_000;

/**
 * Decisions one reconciliation walk of the whole export ingests. Each is one
 * gated document read, so a walk stays inside the engine's half-hour ingest
 * budget at the publisher's one-request-per-second pace.
 */
const CZ_UOHS_WHOLE_SOURCE_INGEST_BUDGET = 1000;
// parser-output-unchanged: [cz-uohs] the daily document request ceiling paces reconciliation walks only; parsed output is unchanged.
/**
 * Document requests the export's reconciliation walks make in one UTC day: at
 * the one-a-second gate, about three and a third hours of the office's day.
 */
const CZ_UOHS_DAILY_DOCUMENT_REQUESTS = 12_000;

/**
 * The pipeline's deadline for one crawl page. A page reads every document of
 * its records inline, one gated request at a time, so the deadline leaves room
 * for a full page of documents at the publisher's pace plus one slow read.
 */
const CZ_UOHS_PAGE_TIMEOUT_MS = 300_000;

const CZ_UOHS_COLLECTIONS = [
  "hospodarska-soutez",
  "verejne-zakazky",
  "verejna-podpora",
  "vyznamna-trzni-sila",
  "pristup-k-dopravni-infrastrukture",
] as const;
export type CzUohsCollection = (typeof CZ_UOHS_COLLECTIONS)[number];

const collectionFromUrl = (url: string): CzUohsCollection | undefined =>
  CZ_UOHS_COLLECTIONS.find(
    (collection) => url === `https://uohs.gov.cz/cs/${collection}.html`,
  );

/**
 * The publisher writes `null` for a list it has nothing to put in. One such
 * record must not fail the whole listing, so it reads as an empty list.
 */
const statedList = <TItem extends v.GenericSchema>(item: TItem) =>
  v.nullable(v.array(item), () => []);

const recordSchema = v.looseObject({
  typ: v.unknown(),
  iri: v.string(),
  věc: v.looseObject({ cs: v.string() }),
  číslo_jednací: v.string(),
  spisová_značka: v.string(),
  instance: statedList(v.string()),
  odbor: statedList(v.string()),
  datum_právní_moci: v.optional(
    v.looseObject({ typ: v.string(), datum: v.string() }),
  ),
  účastník: statedList(v.unknown()),
  typ_řízení: statedList(v.string()),
  typ_rozhodnutí: statedList(v.string()),
  dokument: statedList(v.looseObject({ typ: v.string(), url: v.string() })),
});

/**
 * The document requests building a listed record makes at most: one per
 * listed file on the office's origin. A payload that is not a record makes
 * none: its build fails before any request.
 */
const czUohsDocumentRequestsOf = (payload: unknown): number => {
  const parsed = v.safeParse(recordSchema, payload);
  return parsed.success
    ? parsed.output.dokument.filter(
        ({ url }) =>
          restrictOutboundUrl({ hostPolicy: HOST_POLICY, rawUrl: url }) !==
          null,
      ).length
    : 0;
};

/**
 * The documents a listed record states. Null for a payload that is no
 * storable record: a row stores a list, so it equals none.
 */
const czUohsStoredDocumentsOf = (payload: unknown) => {
  const parsed = v.safeParse(recordSchema, payload);
  return parsed.success ? parsed.output.dokument : null;
};

type CzUohsRecord = v.InferOutput<typeof recordSchema>;
type CzUohsPublisherRecord = {
  [TField in keyof typeof recordSchema.entries]: CzUohsRecord[TField];
};

const listingSchema = v.looseObject({ rozhodnutí: v.array(recordSchema) });

export const parseCzUohsListing = (payload: unknown): CzUohsRecord[] =>
  v.parse(listingSchema, payload).rozhodnutí;

/**
 * The collection a decision belongs to, or undefined when its departments do
 * not name exactly one known collection. An unknown department is a new
 * publisher category, not a reason to stop the walk: the decision is still
 * stored, keeping its department URLs, with no collection.
 */
export const czUohsCollectionOf = (
  record: Pick<CzUohsRecord, "odbor">,
): CzUohsCollection | undefined => {
  const values = record.odbor
    .map(collectionFromUrl)
    .filter((value): value is CzUohsCollection => value !== undefined);
  return values.length === 1 ? values.at(0) : undefined;
};

/**
 * Every read asks for the body uncompressed, so the bytes read can be held to
 * the length the response states.
 */
const IDENTITY_ENCODING = { "Accept-Encoding": "identity" } as const;

const publisherReadOptions = (
  stage: "listing" | "document",
  signal?: AbortSignal,
) => ({
  adapterKey: ADAPTER_KEYS.CZ_UOHS,
  fetchStage: stage,
  headers: IDENTITY_ENCODING,
  timeoutMs:
    stage === "document"
      ? CZ_UOHS_DOCUMENT_TIMEOUT_MS
      : CZ_UOHS_LISTING_TIMEOUT_MS,
  signal,
  redirect: "error" as const,
});

/**
 * The proceeding's file number as the office prints it, "ÚOHS-R0003/2018/HS".
 * Older export rows state only the file's serial ("R0003") and carry the
 * whole number at the head of the reference number
 * ("R0003/2018/HS-31751/310/MHf"). A serial alone repeats every year, so it
 * never stands for the file: two proceedings would share one identity.
 *
 * The decision's own letterhead and the export are read together
 * (`czUohsIdentity`): the letterhead prints the file number at the head of its
 * reference, in the old agenda form ("VZ/S9/05") too. Only a decision no
 * vouched reading names keeps the export's stated value.
 */
export const czUohsFileNumber = (
  record: CzUohsListedNumbers,
  body?: string,
): string => czUohsDecisionIdentifiers(record, body)[0].value;

/**
 * The decision's citable identifiers: the file number, then the reference
 * number of this one decision, each as the office prints it. The pipeline
 * keys them for lookup (`normalized_value`); a value stays the printed
 * spelling a reader is shown.
 *
 * The two are different identifiers. The file number names the proceeding
 * and every document in it; the reference number ("číslo jednací") is the
 * office's number for this one document. Where the office prints the
 * reference number after the file number ("ÚOHS-R0003/2018/HS-31751/…"), the
 * whole is still this document's reference number, as the export states it:
 * its file-number part is stored separately as the file number.
 *
 * The reference number of a joined proceeding lists every joined file and
 * can run past the identifier storage bound. It is a secondary lookup key,
 * so one the corpus cannot hold is left out rather than truncated; the file
 * number stays the decision's identity.
 */
export const czUohsDecisionIdentifiers = (
  record: CzUohsListedNumbers,
  body?: string,
) => {
  const identity = czUohsIdentity(record, body);
  // A joined file's full serial list can run past what an identifier holds;
  // the export's shortened value then stays the file number.
  const fileNumber = isDecisionIdentifier({
    type: DECISION_IDENTIFIER_TYPES.AUTHORITY_DECISION_NUMBER,
    value: identity.fileNumber,
  })
    ? identity.fileNumber
    : `ÚOHS-${record.spisová_značka.replace(/^ÚOHS-/u, "")}`;
  // The letterhead's reference is the decision's own number; the export's
  // stay beside it where they differ.
  const references = identity.referenceNumbers
    .map(
      (value) =>
        ({
          type: DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER,
          value: `ÚOHS-${value}`,
        }) as const,
    )
    .filter((reference) => isDecisionIdentifier(reference));
  return [
    {
      type: DECISION_IDENTIFIER_TYPES.AUTHORITY_DECISION_NUMBER,
      value: fileNumber,
    },
    ...references,
  ] as const;
};

type CzUohsNote = { label: string; noteId: string; runs: PdfRun[] };

/** One decision file as read, whatever format the office published it in. */
type CzUohsText = {
  /** The text line by line, letterhead first, its footnotes last. */
  text: string;
  /**
   * The decision's own text without its notes: what it prints about itself
   * (date, title) is read here, never from a note citing another decision.
   */
  body: string;
  /** The decision's paragraphs, each as the runs it is printed in. */
  paragraphs: PdfRun[][];
  notes: CzUohsNote[];
};

const textOfRuns = (runs: readonly PdfRun[]) =>
  runs.map(({ text }) => text).join("");

// The office numbers its reasoning with a hanging indent ("1.  Úřad obdržel").
const readCzUohsPdf = async (bytes: Uint8Array): Promise<CzUohsText> => {
  const { body, notes } = await extractPdfBodyAndNotes(
    bytes,
    PDF_PARAGRAPH_START.INDENT_OR_OUTDENT,
  );
  const read = pdfNotesOf(notes).map(({ label, noteId, lines }) => ({
    label,
    noteId,
    runs: assemblePdfParagraphs(lines).flat(),
  }));
  const bodyLines = body.map((line) =>
    line.type === "blank" ? "" : textOfRuns(line.runs),
  );
  return {
    // The notes are the decision's text too, so search finds them.
    text: [...bodyLines, ...read.map(({ runs }) => textOfRuns(runs).trim())]
      .join("\n")
      .trim(),
    body: bodyLines.join("\n").trim(),
    paragraphs: assemblePdfParagraphs(body),
    notes: read,
  };
};

/**
 * A paragraph of a word-processor file as runs: emphasis and superscript
 * kept, a footnote mark a link to its note, and a field (the office fills the
 * letterhead's file number and date from document properties) read as the
 * value it shows rather than its instruction.
 */
const folioRunsOf = (paragraph: FolioParagraph): PdfRun[] => {
  const runs: PdfRun[] = [];
  const visit = (items: readonly FolioParagraphContent[]): void => {
    for (const item of items) {
      switch (item.type) {
        case "run": {
          const style = {
            bold: item.formatting?.bold === true,
            ...(item.formatting?.italic === true
              ? { italic: true as const }
              : {}),
            ...(item.formatting?.vertAlign === "superscript"
              ? { superscript: true as const }
              : {}),
          };
          for (const content of item.content) {
            if (content.type === "footnoteRef") {
              const label = String(content.id);
              runs.push({
                text: label,
                bold: false,
                superscript: true,
                // The shared note reader names each note `fn-<id>`.
                footnoteReference: { label, noteId: `fn-${label}` },
              });
              continue;
            }
            const text = runContentVisibleText(content);
            if (text.length > 0) {
              runs.push({ text, ...style });
            }
          }
          break;
        }
        case "hyperlink":
          visit(item.children);
          break;
        case "simpleField":
        case "inlineSdt":
        case "inlineWrapper":
        case "insertion":
        case "moveTo":
          visit(item.content);
          break;
        case "complexField":
          for (const run of item.fieldResult) {
            visit([run]);
          }
          break;
        case "mathEquation":
          if (item.plainText) {
            runs.push({ text: item.plainText, bold: false });
          }
          break;
        case "preservedInline":
          if (item.text) {
            runs.push({ text: item.text, bold: false });
          }
          break;
        // Removed text and markers carry nothing the decision states.
        case "deletion":
        case "moveFrom":
        case "bookmarkStart":
        case "bookmarkEnd":
        case "moveFromRangeStart":
        case "moveFromRangeEnd":
        case "moveToRangeStart":
        case "moveToRangeEnd":
        case "commentRangeStart":
        case "commentRangeEnd":
        case "commentReference":
          break;
        default:
          item satisfies never;
          panic("Unhandled ÚOHS document paragraph content");
      }
    }
  };
  visit(paragraph.content);
  return runs;
};

/**
 * A decision published as a word-processor file, through the shared document
 * model: every non-empty paragraph in reading order (table cells included),
 * each footnote once, after the paragraph that cites it.
 */
const readCzUohsFolio = (document: FolioDocument): CzUohsText => {
  const readLines = createParagraphLineReader(document, folioRunsOf);
  const paragraphs: PdfRun[][] = [];
  const notes: CzUohsNote[] = [];
  const visit = (blocks: readonly FolioBlockContent[]): void => {
    for (const block of blocks) {
      switch (block.type) {
        case "paragraph":
          for (const line of readLines(block)) {
            if (line.kind === "body") {
              if (textOfRuns(line.value).trim().length > 0) {
                paragraphs.push(line.value);
              }
              continue;
            }
            const { label, noteId = `fn-${label}`, value } = line.note;
            const note = notes.at(-1);
            if (note?.noteId === noteId) {
              // A note of several paragraphs is one note.
              pushEach(note.runs, [{ text: " ", bold: false }, ...value]);
            } else if (textOfRuns(value).trim().length > 0) {
              notes.push({ label, noteId, runs: value });
            }
          }
          break;
        case "table":
          for (const row of block.rows) {
            for (const cell of row.cells) {
              visit(cell.content);
            }
          }
          break;
        case "blockSdt":
        case "blockCustomXml":
          visit(block.content);
          break;
        case "preservedBlock":
        case "bookmarkStart":
        case "bookmarkEnd":
        case "commentRangeStart":
        case "commentRangeEnd":
        case "moveFromRangeStart":
        case "moveFromRangeEnd":
        case "moveToRangeStart":
        case "moveToRangeEnd":
          break;
        default:
          block satisfies never;
          panic("Unhandled ÚOHS document block");
      }
    }
  };
  visit(document.package.document.content);
  return {
    text: [
      ...paragraphs.map(textOfRuns),
      ...notes.map(({ runs }) => textOfRuns(runs).trim()),
    ]
      .join("\n")
      .trim(),
    body: paragraphs.map(textOfRuns).join("\n").trim(),
    paragraphs,
    notes,
  };
};

/**
 * The formats the office links decision files in, told by their bytes: the
 * export names a file only by its address, and an older file named `.pdf`
 * may be any of them.
 */
const CZ_UOHS_DOCUMENT_FORMAT = {
  PDF: "application/pdf",
  DOCX: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  RTF: "application/rtf",
  /** The legacy binary Word format; no reader in the repository reads it. */
  DOC: "application/msword",
  /** Bytes no signature names: stored as served and read by no reader. */
  UNKNOWN: "application/octet-stream",
} as const;

type CzUohsDocumentFormat =
  (typeof CZ_UOHS_DOCUMENT_FORMAT)[keyof typeof CZ_UOHS_DOCUMENT_FORMAT];

const startsWithBytes = (bytes: Uint8Array, signature: readonly number[]) =>
  signature.every((byte, index) => bytes[index] === byte);

const ZIP_SIGNATURE = [0x50, 0x4b, 0x03, 0x04] as const;
// "%PDF"
const PDF_SIGNATURE = [0x25, 0x50, 0x44, 0x46] as const;
const OLE2_SIGNATURE = [
  0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1,
] as const;
// A PDF header may follow up to a kilobyte of other bytes.
const PDF_HEADER_SPAN = 1024;
/** The part every Word package holds its body in; a ZIP without it is not Word. */
const WORD_DOCUMENT_PART = "word/document.xml";

/**
 * The largest RTF file read. The reader is synchronous and holds the worker
 * for about a second at this size; the office's RTF decisions are a small
 * fraction of it. A larger file is stored and its read is a typed failure.
 */
export const CZ_UOHS_RTF_MAX_BYTES = 16 * 1024 * 1024;

export const czUohsDocumentFormatOf = (
  bytes: Uint8Array,
): CzUohsDocumentFormat => {
  if (isRtf(bytes)) {
    return CZ_UOHS_DOCUMENT_FORMAT.RTF;
  }
  if (startsWithBytes(bytes, ZIP_SIGNATURE)) {
    // The Word reader's own archive owner decides: an archive it refuses, or
    // one without the document part, is stored in a format no reader reads.
    const archive = ZipArchive.readDirectory(bytes);
    return Result.isOk(archive) && archive.value.has(WORD_DOCUMENT_PART)
      ? CZ_UOHS_DOCUMENT_FORMAT.DOCX
      : CZ_UOHS_DOCUMENT_FORMAT.UNKNOWN;
  }
  if (startsWithBytes(bytes, OLE2_SIGNATURE)) {
    return CZ_UOHS_DOCUMENT_FORMAT.DOC;
  }
  const head = bytes.subarray(0, PDF_HEADER_SPAN);
  return head.some((_, offset) =>
    startsWithBytes(head.subarray(offset), PDF_SIGNATURE),
  )
    ? CZ_UOHS_DOCUMENT_FORMAT.PDF
    : CZ_UOHS_DOCUMENT_FORMAT.UNKNOWN;
};

/**
 * What reading one decision file established. `headersRead` says whether the
 * text includes the page headers: a PDF page carries them in its text, the
 * Word and RTF readers read the body and its notes only.
 */
type CzUohsDocumentText =
  | { type: "read"; value: CzUohsText; headersRead: boolean }
  | { type: "unsupported" }
  | { type: "over-ceiling"; maxBytes: number }
  | { type: "parser-limit" };

const readCzUohsDocumentText = async (
  bytes: Uint8Array,
  format: CzUohsDocumentFormat,
): Promise<CzUohsDocumentText> => {
  switch (format) {
    case CZ_UOHS_DOCUMENT_FORMAT.PDF:
      return {
        type: "read",
        value: await readCzUohsPdf(bytes),
        headersRead: true,
      };
    case CZ_UOHS_DOCUMENT_FORMAT.RTF:
      return bytes.length > CZ_UOHS_RTF_MAX_BYTES
        ? { type: "over-ceiling", maxBytes: CZ_UOHS_RTF_MAX_BYTES }
        : {
            type: "read",
            value: readCzUohsFolio(readRtf(bytes)),
            headersRead: false,
          };
    case CZ_UOHS_DOCUMENT_FORMAT.DOCX: {
      try {
        return {
          type: "read",
          headersRead: false,
          value: readCzUohsFolio(
            await parseScannedDocx(
              publisherDocument({
                bytes,
                mimeType: CZ_UOHS_DOCUMENT_FORMAT.DOCX,
                fileName: "decision.docx",
                adapterKey: ADAPTER_KEYS.CZ_UOHS,
              }),
              { detectVariables: false, preloadFonts: false },
              "background",
            ),
          ),
        };
      } catch (error) {
        if (isDocumentParserLimitError(error) && error.reason !== "timeout") {
          logger.info("cz_uohs.parser_limit", { kind: "resource" });
          return { type: "parser-limit" };
        }
        throw error;
      }
    }
    case CZ_UOHS_DOCUMENT_FORMAT.DOC:
    case CZ_UOHS_DOCUMENT_FORMAT.UNKNOWN:
      return { type: "unsupported" };
    default:
      format satisfies never;
      return panic(`Unhandled ÚOHS document format: ${String(format)}`);
  }
};

type CzUohsDocumentInput = {
  paragraphs: readonly PdfRun[][];
  notes: readonly { label: string; noteId: string; runs: PdfRun[] }[];
  caseNumber: string;
  court: string;
  decisionDate: string | undefined;
  decisionType: string | undefined;
  sourceUrl: string;
  documentUrl: string | undefined;
};

/**
 * The decision as a document: one paragraph block per printed paragraph, with
 * the office's own "N." numbering moved into the block by the shared reader.
 */
/**
 * The Office's document identifier printed as a barcode and its caption at
 * the head of the first page (`*UOHSX00BKPME*`): the filing system's, not
 * the decision's words.
 */
const DOCUMENT_BARCODE_RE = /^\*?UOHSX[0-9A-Z]{7}\*?$/iu;

/**
 * Roles by the decision's own parts: the head matter and the operative part
 * through the Czech grammar of an authority's decision, the barcode as
 * apparatus, and the signature under the office the decision is signed
 * under, with the name printed above it. A decision printing no lead-in or
 * no reasons heading keeps the operative part up to its first numbered
 * paragraph of reasons.
 */
const czUohsParagraphRoles = (
  texts: readonly string[],
): (ParagraphRole | undefined)[] => {
  const head = czechAuthorityHeadRoles(texts);
  const numberedReasoningStart = texts.findIndex((text) =>
    /^1\.\s+\p{Lu}/u.test(text),
  );
  return texts.map((text, index): ParagraphRole | undefined => {
    if (DOCUMENT_BARCODE_RE.test(text)) {
      return "apparatus";
    }
    if (head !== undefined) {
      const role = head[index];
      if (role !== undefined) {
        return role;
      }
    } else if (
      numberedReasoningStart !== -1 &&
      index < numberedReasoningStart
    ) {
      return "holding";
    }
    const next = texts[index + 1];
    return isCzechAuthoritySignatureLine(text) ||
      (next !== undefined &&
        isCzechAuthoritySignatureLine(next) &&
        CZ_JUDGE_NAME_RE.test(text) &&
        text.length < 80)
      ? "signature"
      : undefined;
  });
};

type CzUohsHeading = {
  level: HeadingLevel;
  role?: "decision-title" | "section-heading";
};

/**
 * The decision's own headings: its title in the head matter, the reasons
 * and instruction headings, and the reasons' Roman section titles between
 * the two. Each
 * keeps the anchor its paragraph had, so a heading only changes the type.
 */
const czUohsHeadings = (
  texts: readonly string[],
  roles: readonly (ParagraphRole | undefined)[],
): (CzUohsHeading | undefined)[] => {
  let reasoned = false;
  let titled = false;
  return texts.map((text, index): CzUohsHeading | undefined => {
    if (isCzechReasonsHeading(text)) {
      reasoned = true;
      return { level: 2, role: "section-heading" };
    }
    if (isCzechInstructionHeading(text)) {
      // The instruction closes the reasons: what follows is the signature
      // and the distribution, never a section of the reasons.
      reasoned = false;
      titled = true;
      return { level: 2, role: "section-heading" };
    }
    if (
      !titled &&
      !reasoned &&
      roles[index] === "intro" &&
      isCzechAuthorityDecisionTitle(text)
    ) {
      titled = true;
      return { level: 1, role: "decision-title" };
    }
    const section =
      reasoned && roles[index] !== "signature"
        ? caseLawSectionHeading(text)
        : null;
    return section === null ? undefined : { level: section.level };
  });
};

const REASONING_TITLE_MAX_CHARS = 180;

type RepeatedReasoningTitle = {
  sections: Set<number>;
  indices: number[];
  hasFullyBoldOccurrence: boolean;
};

/** The Office repeats the appeal's subheadings when answering each point.
 * That correspondence distinguishes them from standalone bold headings
 * and from emphasis within a numbered paragraph. */
const repeatedReasoningSubheadings = (
  blocks: readonly Block[],
  paragraphs: readonly (readonly PdfRun[])[],
): Block[] => {
  const byTitle = new Map<string, RepeatedReasoningTitle>();
  let section: number | undefined;
  for (const [index, block] of blocks.entries()) {
    if (block.type === "heading" && block.level <= 3) {
      section = block.level === 3 ? index : undefined;
      continue;
    }
    if (
      section === undefined ||
      block.type !== "paragraph" ||
      block.number !== undefined ||
      block.role !== undefined ||
      block.note !== undefined ||
      block.plainText.length > REASONING_TITLE_MAX_CHARS ||
      !/\p{L}\p{M}*\p{L}/u.test(block.plainText) ||
      !isHeadingTitleShape(block.plainText)
    ) {
      continue;
    }
    const previous = blocks[index - 1];
    const next = blocks[index + 1];
    if (
      previous?.type !== "paragraph" ||
      previous.number === undefined ||
      next?.type !== "paragraph" ||
      next.number !== previous.number + 1
    ) {
      continue;
    }
    const runs = paragraphs[index]?.filter(({ text }) => text.trim() !== "");
    if (runs === undefined || !runs.some(({ bold }) => bold)) {
      continue;
    }
    const title = byTitle.get(block.plainText) ?? {
      sections: new Set<number>(),
      indices: [],
      hasFullyBoldOccurrence: false,
    };
    title.sections.add(section);
    title.indices.push(index);
    title.hasFullyBoldOccurrence ||= runs.every(({ bold }) => bold);
    byTitle.set(block.plainText, title);
  }

  const subheadings = new Set(
    [...byTitle.values()].flatMap(
      ({ sections, indices, hasFullyBoldOccurrence }) =>
        sections.size > 1 && hasFullyBoldOccurrence ? indices : [],
    ),
  );
  return blocks.map((block, index): Block => {
    if (block.type !== "paragraph" || !subheadings.has(index)) {
      return block;
    }
    const { id, anchorId, inlines, plainText } = block;
    return {
      id,
      anchorId,
      inlines,
      plainText,
      type: "heading",
      level: 4,
      role: "section-heading",
    };
  });
};

export const czUohsDocumentAst = ({
  paragraphs,
  notes,
  caseNumber,
  court,
  decisionDate,
  decisionType,
  sourceUrl,
  documentUrl,
}: CzUohsDocumentInput): DocumentAst => {
  // The unnumbered letterhead and operative part precede the numbered
  // reasoning; keeping them out of the body-numbering candidate set prevents
  // their typeset paragraphs from counting as an implausibly long lead-in.
  const textOf = (runs: readonly PdfRun[]) =>
    runs
      .map(({ text }) => text)
      .join("")
      .trim();
  const texts = paragraphs.map(textOf);
  const roles = czUohsParagraphRoles(texts);
  const headings = czUohsHeadings(texts, roles);
  const blocks: Block[] = paragraphs.map((runs, index): Block => {
    const id = `b${index + 1}`;
    const anchorId = positionalBlockAnchor({ kind: "p", ordinal: index + 1 });
    const inlines: Inline[] = pdfRunInlines(runs);
    const plainText = projectPlainText(inlines);
    const heading = headings[index];
    if (heading !== undefined) {
      return {
        id,
        anchorId,
        type: "heading",
        level: heading.level,
        ...(heading.role === undefined ? {} : { role: heading.role }),
        inlines,
        plainText,
      };
    }
    const role = roles[index];
    return {
      id,
      anchorId,
      type: "paragraph",
      ...(role === undefined ? {} : { role }),
      inlines,
      plainText,
    };
  });
  for (const { label, noteId, runs } of notes) {
    const inlines = pdfRunInlines(runs);
    const plainText = projectPlainText(inlines);
    blocks.push({
      id: `b${blocks.length + 1}`,
      anchorId: noteId,
      type: "paragraph",
      note: { type: "footnote", label, noteId },
      inlines,
      plainText,
    });
  }
  return {
    version: 1,
    source: {
      system: "uohs.gov.cz",
      documentId: sourceUrl,
      webUrl: sourceUrl,
      printUrl: documentUrl ?? "",
    },
    metadata: {
      caseNumber,
      ecli: null,
      court,
      decisionDate: decisionDate ?? null,
      decisionType: decisionType ?? null,
      keywords: [],
      statutes: [],
    },
    blocks: repeatedReasoningSubheadings(
      courtParagraphNumbers(blocks, {
        parser: ADAPTER_KEYS.CZ_UOHS,
        caseNumber,
        url: sourceUrl,
      }),
      paragraphs,
    ),
  };
};

/** The decision's document, or the empty placeholder when no file yielded text. */
const decisionDocumentAst = (
  canonical: (CzUohsText & { url: string }) | undefined,
  identity: Omit<CzUohsDocumentInput, "paragraphs" | "notes" | "documentUrl">,
) =>
  canonical === undefined
    ? EMPTY_AST
    : czUohsDocumentAst({
        ...identity,
        paragraphs: canonical.paragraphs,
        notes: canonical.notes,
        documentUrl: canonical.url,
      });

/**
 * One recorded decision file as the adapter reads it, for evidence checks.
 * Evidence is a file a reader reads; one in another format is refused.
 */
export const parseCzUohsDocument = async (
  bytes: Uint8Array,
  identity: Pick<CzUohsDocumentInput, "caseNumber" | "sourceUrl">,
): Promise<DocumentAst> => {
  const format = czUohsDocumentFormatOf(bytes);
  const document = await readCzUohsDocumentText(bytes, format);
  if (document.type === "unsupported") {
    return panic(`No reader reads a ÚOHS document in ${format}`);
  }
  if (document.type === "over-ceiling") {
    return panic(
      `ÚOHS evidence file over the ${document.maxBytes}-byte ceiling`,
    );
  }
  if (document.type === "parser-limit") {
    return panic("ÚOHS evidence file exceeded parser safety limits");
  }
  const read = document.value;
  return czUohsDocumentAst({
    ...identity,
    paragraphs: read.paragraphs,
    notes: read.notes,
    court: ADAPTER_MANIFESTS[ADAPTER_KEYS.CZ_UOHS].publisher,
    decisionDate: czUohsLetterheadDate(read.body),
    decisionType: czUohsPrintedDecisionType(read.body),
    documentUrl: undefined,
  });
};

/**
 * The decision's own title line in the letterhead ("ROZHODNUTÍ", "USNESENÍ",
 * "PŘÍKAZ"), as its type in Czech; undefined when the head prints none.
 */
export const CZ_UOHS_PRINTED_DECISION_TYPES: ReadonlySet<string> = new Set([
  "ROZHODNUTÍ",
  "USNESENÍ",
  "PŘÍKAZ",
]);

/**
 * Who the title names as issuing the decision, printed after the type in
 * capitals on the title line ("ROZHODNUTÍ PŘEDSEDY", "ROZHODNUTÍ ÚŘADU PRO
 * OCHRANU HOSPODÁŘSKÉ SOUTĚŽE"); the rest of the issuer may wrap to the next
 * line. The chairman decides on a rozklad, the Office in the first instance.
 */
const CZ_UOHS_TITLE_ISSUER_RE =
  /^(?:PŘEDSEDY(?: ÚŘADU(?: PRO OCHRANU HOSPODÁŘSKÉ SOUTĚŽE)?)?|ÚŘADU(?: PRO OCHRANU HOSPODÁŘSKÉ SOUTĚŽE)?)$/u;

/**
 * The type a title line prints: the bare type word in any case, or the type
 * word followed by its issuer, printed all in capitals so a sentence that
 * opens with "Rozhodnutí Úřadu…" is never read as a title.
 */
const printedTitleTypeOf = (line: string): string | undefined => {
  const upper = line.toLocaleUpperCase("cs");
  if (CZ_UOHS_PRINTED_DECISION_TYPES.has(upper)) {
    return upper;
  }
  const [type = "", ...issuer] = line.split(/\s+/u);
  return line === upper &&
    CZ_UOHS_PRINTED_DECISION_TYPES.has(type) &&
    CZ_UOHS_TITLE_ISSUER_RE.test(issuer.join(" "))
    ? type
    : undefined;
};

export const czUohsPrintedDecisionType = (text: string): string | undefined =>
  text
    .slice(0, CZ_UOHS_LETTERHEAD_SPAN)
    .split("\n")
    .map((line) => printedTitleTypeOf(line.trim()))
    .find((type) => type !== undefined)
    ?.toLocaleLowerCase("cs");

/**
 * What the decision's own text states about it. The date comes from the
 * letterhead, so a text without one is a source that publishes none; the
 * type is the printed title, since the export names it only by a code-list
 * address (which stays in metadata). An unread document says neither.
 */
const czUohsPrintedFacts = (
  body: string | undefined,
): { decisionDate: string | undefined; decisionType: string | undefined } =>
  body === undefined
    ? { decisionDate: undefined, decisionType: undefined }
    : {
        decisionDate: czUohsLetterheadDate(body),
        decisionType: czUohsPrintedDecisionType(body),
      };

/** Where a ÚOHS decision date was read from; the export states none. */
const CZ_UOHS_DECISION_DATE_SOURCE = "document";

/**
 * The reader's own miss, bound to the parser that missed. Nothing in the
 * export says a decision carries no date or no printed title, so a text this
 * reader found neither in is never stated as the office publishing none.
 */
const readerMissOf = (read: { headersRead: boolean }): ReaderMiss => ({
  status: READER_MISS_STATUS,
  parserVersion: PARSER_VERSIONS[ADAPTER_KEYS.CZ_UOHS],
  headersRead: read.headersRead,
});

/**
 * How the decision date was established: read from the document, missed by
 * the reader of a document it read, or unknown while no document is read.
 */
const decisionDateMetadata = (
  decisionDate: string | undefined,
  read: { headersRead: boolean } | undefined,
) => {
  if (decisionDate !== undefined) {
    return { decisionDateSource: CZ_UOHS_DECISION_DATE_SOURCE };
  }
  return read === undefined
    ? {}
    : { decisionDateAvailability: readerMissOf(read) };
};

/**
 * The export names the type only by a code-list address, kept in metadata;
 * a read text with no printed title is the reader's miss, typed as such.
 */
const decisionTypeMetadata = (
  decisionType: string | undefined,
  read: { headersRead: boolean } | undefined,
) =>
  decisionType !== undefined || read === undefined
    ? {}
    : { decisionTypeAvailability: readerMissOf(read) };

type CzUohsDocumentRead =
  | {
      type: "publisher";
      signal: AbortSignal | undefined;
      observeRequest?: (outcome: ReadOutcome<Uint8Array>) => void;
    }
  | { type: "stored"; documents: ReadonlyMap<string, Uint8Array> }
  /** No document is read: the row the listing alone describes. */
  | { type: "listing" };

type ReadCzUohsDocumentOptions = {
  input: Exclude<CzUohsDocumentRead, { type: "listing" }>;
  part: string;
  url: string;
};

const readCzUohsDocument = async ({
  input,
  part,
  url,
}: ReadCzUohsDocumentOptions): Promise<ReadOutcome<Uint8Array> | null> => {
  const target = restrictOutboundUrl({ hostPolicy: HOST_POLICY, rawUrl: url });
  if (target === null) {
    return null;
  }
  switch (input.type) {
    case "publisher": {
      const outcome = await readCheckedDocumentBytes(
        await readPublisher(target, {
          ...publisherReadOptions("document", input.signal),
          redirect: "error",
        }),
        {
          adapterKey: ADAPTER_KEYS.CZ_UOHS,
          signal: input.signal,
          refusalScope: "document",
          inspect: (body) =>
            czUohsDocumentFormatOf(body) !== CZ_UOHS_DOCUMENT_FORMAT.UNKNOWN ||
            !/<(?:!doctype\s+html|html|form)\b/iu.test(
              decodeUtf8(body.subarray(0, 1024)),
            )
              ? Result.ok(body)
              : Result.err({ type: "expected-content-missing" }),
        },
      );
      input.observeRequest?.(outcome);
      return outcome;
    }
    case "stored":
      return {
        type: "present",
        value:
          input.documents.get(part) ??
          panic(`Stored ÚOHS document not loaded: ${part}`),
      };
    default:
      input satisfies never;
      return panic(`Unhandled ÚOHS document input: ${String(input)}`);
  }
};

/**
 * Why a decision holds no text for good, stored under
 * {@link CZ_UOHS_DOCUMENT_ABSENCE_KEY}: the record lists no file, or every
 * file it lists is in a format no reader in the repository reads (the file
 * itself is stored, so a later reader selects exactly these rows).
 */
export const CZ_UOHS_DOCUMENT_ABSENCE = {
  NO_DOCUMENT_PUBLISHED: "no-document-published",
  UNSUPPORTED_FORMAT: "unsupported-format",
} as const;

const CZ_UOHS_DOCUMENT_ABSENCE_KEY = "documentAbsence";

const documentAbsenceMetadata = ({
  listed,
  textRead,
  failures,
}: {
  listed: number;
  textRead: boolean;
  failures: readonly { type: string }[];
}) => {
  if (listed === 0) {
    return {
      [CZ_UOHS_DOCUMENT_ABSENCE_KEY]:
        CZ_UOHS_DOCUMENT_ABSENCE.NO_DOCUMENT_PUBLISHED,
    };
  }
  // A failed download or parse is no settled absence: it is read again.
  return !textRead &&
    failures.length > 0 &&
    failures.every(({ type }) => type === "unsupported-format")
    ? {
        [CZ_UOHS_DOCUMENT_ABSENCE_KEY]:
          CZ_UOHS_DOCUMENT_ABSENCE.UNSUPPORTED_FORMAT,
      }
    : {};
};

/**
 * The export's placeholder for a date of legal force it does not know: the
 * start of the Unix epoch, which no decision of the office can carry.
 */
const LEGAL_FORCE_DATE_PLACEHOLDER = "1970-01-01";

/**
 * The date of legal force as the export states it, as a date of its own
 * (never the decision date, which the document states). A record without
 * one, or with the placeholder or a value that is no date, keeps `null` and
 * says why; the stated value stays in the stored listing.
 */
const legalForceDateMetadata = (stated: CzUohsRecord["datum_právní_moci"]) => {
  if (stated === undefined) {
    return {
      legalForceDate: null,
      legalForceDateAvailability: { status: "not-published-by-source" },
    };
  }
  if (stated.datum === LEGAL_FORCE_DATE_PLACEHOLDER) {
    return {
      legalForceDate: null,
      legalForceDateAvailability: { status: "placeholder-by-source" },
    };
  }
  return parsePlainDate(stated.datum) !== null
    ? { legalForceDate: stated.datum }
    : {
        legalForceDate: null,
        legalForceDateAvailability: { status: "unreadable-by-adapter" },
      };
};

/** Why one listed file yielded no text, kept per file on the decision. */
type CzUohsDocumentFailure =
  | {
      index: number;
      type: "fetch-failed" | "parse-failed";
      reason: string;
      url: string;
    }
  | {
      index: number;
      type: "unsupported-format";
      contentType: CzUohsDocumentFormat;
      url: string;
    };

type CzUohsFileRead =
  | { type: "read"; text: CzUohsText; headersRead: boolean }
  | {
      type: "failed";
      failure: CzUohsDocumentFailure;
      /** Why the file needs a person, where its pages do not settle its text. */
      unsettled?: string | undefined;
    };

/** One stored file read by the reader for its format. */
const readCzUohsFile = async ({
  bytes,
  format,
  index,
  url,
}: {
  bytes: Uint8Array;
  format: CzUohsDocumentFormat;
  index: number;
  url: string;
}): Promise<CzUohsFileRead> => {
  const extracted = await Result.tryPromise({
    try: async () => await readCzUohsDocumentText(bytes, format),
    catch: (error) => ({
      transientDocx: isTransientDocxParserError(error),
      pdf: courtPdfFailure(error),
    }),
  });
  if (Result.isError(extracted)) {
    const reason = String(extracted.error.pdf);
    return {
      type: "failed",
      failure: { index, type: "parse-failed", reason, url },
      unsettled: extracted.error.transientDocx
        ? "document parser temporarily unavailable"
        : unsettledCourtPdf(extracted.error.pdf),
    };
  }
  const document = extracted.value;
  if (document.type === "over-ceiling") {
    return {
      type: "failed",
      failure: {
        index,
        type: "parse-failed",
        reason: `RTF file over the ${document.maxBytes}-byte reading ceiling`,
        url,
      },
    };
  }
  if (document.type === "parser-limit") {
    return {
      type: "failed",
      failure: {
        index,
        type: "parse-failed",
        reason: "Document processing limit exceeded",
        url,
      },
    };
  }
  if (document.type === "unsupported") {
    // Stored as served: a later reader for the format re-reads it from the
    // stored object.
    return {
      type: "failed",
      failure: { index, type: "unsupported-format", contentType: format, url },
    };
  }
  return document.value.text.length === 0
    ? {
        type: "failed",
        failure: { index, type: "parse-failed", reason: "empty-text", url },
      }
    : {
        type: "read",
        text: document.value,
        headersRead: document.headersRead,
      };
};

type AssembleCzUohsDecisionOptions = {
  record: CzUohsRecord;
  read: CzUohsDocumentRead;
};

/**
 * A record whose document read did not complete. It is never stored as the
 * record's text or its absence: the crawl hands it to the pipeline as an
 * unread listed item and reconciliation parks it, and both ask for it again.
 */
type CzUohsUnread = { type: "unread"; cause: ReadUnavailableCause };

type CzUohsAssembled = {
  decision: IngestionResult;
  /** Why a file needs a person, where its pages do not settle its text. */
  unsettled: string | undefined;
  /** A file listed before the one the text is from gave none, or none did. */
  textAfterUnreadFile: boolean;
};

/**
 * Why the summary is absent: not yet read, listed with no file, or read and
 * not parsed.
 */
const textAbsenceOf = (
  { dokument }: CzUohsRecord,
  { type }: CzUohsDocumentRead,
): TextAbsenceReason => {
  if (type === "listing") {
    return TEXT_ABSENCE_REASON.MISSING_TEXT;
  }
  // A record that lists no file has none that failed.
  return dokument.length === 0
    ? TEXT_ABSENCE_REASON.NOT_PUBLISHED
    : TEXT_ABSENCE_REASON.PARSE_FAILED;
};

/** Whether a file listed before the one the text is from, or any, gave none. */
const failsBefore = (
  failures: readonly CzUohsDocumentFailure[],
  textIndex = Number.POSITIVE_INFINITY,
): boolean => failures.some(({ index }) => index < textIndex);

const assembleCzUohsDecision = async ({
  record,
  read,
}: AssembleCzUohsDecisionOptions): Promise<
  Result<CzUohsAssembled, CzUohsUnread>
> => {
  const collection = czUohsCollectionOf(record);
  const primaryDocumentUrl = record.dokument.at(0)?.url;
  const rawObjectEntries: [
    string,
    { bytes: Uint8Array; contentType: string },
  ][] = [];
  const provenanceEntries: [string, { url: string; sha256: string }][] = [];
  const documentFailures: CzUohsDocumentFailure[] = [];
  let documentReadOutcome: StoredReadOutcome | undefined;
  // The document the decision text is read from, with the URL it came from.
  let canonical:
    | (CzUohsText & { index: number; url: string; headersRead: boolean })
    | undefined;
  let unsettled: string | undefined;
  const documentInput = read.type === "listing" ? undefined : read;
  const listedDocuments = documentInput === undefined ? [] : record.dokument;
  for (const [index, document] of listedDocuments.entries()) {
    if (documentInput === undefined) {
      break;
    }
    const part = index === 0 ? "document" : `document-${index}`;
    const documentUrl = document.url;
    const outcome = await readCzUohsDocument({
      input: documentInput,
      part,
      url: documentUrl,
    });
    if (outcome === null) {
      documentFailures.push({
        index,
        type: "fetch-failed",
        reason: "document escaped publisher origin",
        url: documentUrl,
      });
      continue;
    }
    // A read that did not complete (a status, a body that would not decode
    // or fell short of its stated length) says nothing about the record: the
    // record is unread, and the reads after it are not made.
    if (outcome.type === "unavailable") {
      return Result.err({ type: "unread", cause: outcome.cause });
    }
    if (outcome.type !== "present") {
      documentReadOutcome =
        outcome.type === "refused"
          ? { ...outcome, scope: "document" }
          : outcome;
      documentFailures.push({
        index,
        type: "fetch-failed",
        reason: unreadPublisherError({
          outcome,
          message: "ÚOHS PDF could not be read",
          adapterKey: ADAPTER_KEYS.CZ_UOHS,
          cursor: null,
        }).message,
        url: documentUrl,
      });
      continue;
    }
    const documentBytes = outcome.value;
    const format = czUohsDocumentFormatOf(documentBytes);
    rawObjectEntries.push([
      part,
      { bytes: documentBytes, contentType: format },
    ]);
    provenanceEntries.push([
      part,
      { url: documentUrl, sha256: sha256Hex(documentBytes) },
    ]);
    const file = await readCzUohsFile({
      bytes: documentBytes,
      format,
      index,
      url: documentUrl,
    });
    if (file.type === "failed") {
      documentFailures.push(file.failure);
      unsettled ??= file.unsettled;
    } else if (unsettled === undefined) {
      // The first successfully parsed document in publisher order is the
      // canonical decision text; every document is still retained below. No
      // document stands in for an earlier one that waits for a person.
      canonical ??= {
        ...file.text,
        index,
        url: documentUrl,
        headersRead: file.headersRead,
      };
    }
  }
  const sourceRawObjects = Object.fromEntries(rawObjectEntries);
  const documentProvenance = Object.fromEntries(provenanceEntries);
  // The export is one JSON-LD document for every decision; each decision
  // keeps its own record, every key included. Provenance names where each
  // stored part came from and its digest, never when it was read, so an
  // unchanged decision keeps its fingerprint across reads.
  const rawRecord = JSON.stringify(record);
  const sourceRaw = encodeSourceRawEnvelope({
    listing: rawRecord,
    provenance: JSON.stringify({
      listing: { url: LISTING_URL, sha256: sha256Hex(rawRecord) },
      documents: documentProvenance,
    }),
  });
  const fulltext = canonical?.text;
  // A link to the document points at the file the text was read from; the
  // first listed file only when none of them yielded text.
  const decisionDocumentUrl = canonical?.url ?? primaryDocumentUrl;
  // What the decision prints about itself is read from its own text.
  const ownText = canonical?.body;
  const identifiers = czUohsDecisionIdentifiers(record, ownText);
  const caseNumber = identifiers[0].value;
  const { decisionDate, decisionType } = czUohsPrintedFacts(ownText);
  const decision = plainTextIngestionResult({
    caseNumber,
    caseNumberType: "case-number",
    identifiers,
    sourceDocumentId: record.iri,
    court: ADAPTER_MANIFESTS[ADAPTER_KEYS.CZ_UOHS].publisher,
    country: "CZE",
    language: "cs",
    ...(decisionDate === undefined ? {} : { decisionDate }),
    ...(decisionType === undefined ? {} : { decisionType }),
    instance: czUohsInstanceOf(record),
    ...(fulltext === undefined ? {} : { fulltext }),
    ...(read.type === "listing" ? { isListingOnly: true } : {}),
    sourceUrl: record.iri,
    ...(decisionDocumentUrl === undefined
      ? {}
      : { documentUrl: decisionDocumentUrl }),
    textFields: absentDecisionTextFields(textAbsenceOf(record, read)),
    metadata: checkedDecisionMetadata({
      subject: record.věc,
      referenceNumber: record.číslo_jednací,
      fileNumber: record.spisová_značka,
      instance: record.instance,
      department: record.odbor,
      collection: collection ?? null,
      // An authority decision carries no ECLI, and the export states none.
      ecliAvailability: { status: "not_published" },
      ...decisionDateMetadata(decisionDate, canonical),
      ...decisionTypeMetadata(decisionType, canonical),
      ...legalForceDateMetadata(record.datum_právní_moci),
      proceedingTypes: record.typ_řízení,
      decisionTypes: record.typ_rozhodnutí,
      participants: record.účastník,
      recordTypes: record.typ,
      documents: record.dokument,
      ...documentAbsenceMetadata({
        listed: record.dokument.length,
        textRead: fulltext !== undefined,
        failures: documentFailures,
      }),
      ...(documentFailures.length === 0
        ? {}
        : {
            documentExtraction: {
              type: "failed",
              failures: documentFailures,
            },
          }),
      ...(documentReadOutcome === undefined
        ? {}
        : { [READ_OUTCOME_METADATA_KEY]: documentReadOutcome }),
    }),
    rawHash: sourceFingerprint({
      sourceRaw,
      ...(Object.keys(sourceRawObjects).length === 0
        ? {}
        : { sourceRawObjects }),
    }),
    parserVersion: PARSER_VERSIONS[ADAPTER_KEYS.CZ_UOHS],
    documentAst: decisionDocumentAst(canonical, {
      caseNumber,
      court: ADAPTER_MANIFESTS[ADAPTER_KEYS.CZ_UOHS].publisher,
      decisionDate,
      decisionType,
      sourceUrl: record.iri,
    }),
    sourceRaw,
    ...(Object.keys(sourceRawObjects).length === 0 ? {} : { sourceRawObjects }),
    sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  });
  return Result.ok({
    decision,
    unsettled,
    textAfterUnreadFile: failsBefore(documentFailures, canonical?.index),
  });
};

export const buildCzUohsDecision = async (
  record: CzUohsRecord,
  signal?: AbortSignal,
): Promise<Result<IngestionResult, CzUohsUnread>> => {
  const assembled = await assembleCzUohsDecision({
    record,
    read: { type: "publisher", signal },
  });
  return assembled.map(({ decision }) => decision);
};

/** The row the record's listing alone describes, for an unread record. */
const czUohsListingRow = async (
  record: CzUohsRecord,
): Promise<UnreadListedItem["listing"]> => {
  const assembled = await assembleCzUohsDecision({
    record,
    read: { type: "listing" },
  });
  if (Result.isError(assembled)) {
    return panic("A ÚOHS listing row reads no document");
  }
  const { decision } = assembled.value;
  return decision.isListingOnly === true &&
    decision.sourceDocumentId !== undefined
    ? {
        ...decision,
        sourceDocumentId: decision.sourceDocumentId,
        isListingOnly: true,
      }
    : panic("A ÚOHS listing row is keyed and listing-only");
};

/** The reconciliation outcome of building one listed record. */
const czUohsBuildOutcome = async (
  record: CzUohsRecord,
  signal?: AbortSignal,
): Promise<ReconciliationBuildOutcome> => {
  const assembled = await assembleCzUohsDecision({
    record,
    read: { type: "publisher", signal },
  });
  if (Result.isError(assembled)) {
    return { type: "detail-unavailable" };
  }
  const { decision, textAfterUnreadFile } = assembled.value;
  return {
    type: "built",
    decision,
    ...(textAfterUnreadFile ? { textAfterUnreadFile } : {}),
  };
};

const reparseCzUohsStoredRaw = async (
  stored: StoredRawReparseInput,
): Promise<StoredRawReparseValue> => {
  const read = readStoredRawListing({
    stored,
    part: "listing",
    identityOf: (listing) =>
      typeof listing["iri"] === "string" ? listing["iri"] : undefined,
  });
  if (read.type === "rejected") {
    return read;
  }
  const parsed = v.safeParse(recordSchema, read.listing);
  if (!parsed.success) {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.INCOMPLETE_METADATA,
      detail: "the stored listing does not contain a complete ÚOHS record",
    };
  }
  const documents = new Map<string, Uint8Array>();
  for (const [index, document] of parsed.output.dokument.entries()) {
    if (
      restrictOutboundUrl({ hostPolicy: HOST_POLICY, rawUrl: document.url }) ===
      null
    ) {
      continue;
    }
    const part = index === 0 ? "document" : `document-${index}`;
    const readObject = await readStoredDocumentObject(stored, part);
    if (Result.isError(readObject)) {
      return readObject;
    }
    const bytes = readObject.value;
    if (bytes === null) {
      return {
        type: "rejected",
        rejection: STORED_RAW_REPARSE_REJECTION.INCOMPLETE_METADATA,
        status: STORED_RAW_REPLAY_STATUS.METADATA_ONLY,
        detail: `the stored record has no document object for ${part}`,
      };
    }
    documents.set(part, bytes);
  }
  // A record whose listing names no document is whole in its listing: it
  // rebuilds from the listing alone, as ingestion built it. One that names
  // documents and has none stored is not.
  if (documents.size === 0 && parsed.output.dokument.length > 0) {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.INCOMPLETE_METADATA,
      status: STORED_RAW_REPLAY_STATUS.METADATA_ONLY,
      detail: "the stored record names no document object",
    };
  }
  const assembled = await assembleCzUohsDecision({
    record: parsed.output,
    read: { type: "stored", documents },
  });
  if (Result.isError(assembled)) {
    return panic("A stored ÚOHS document is always read");
  }
  const { decision: result, unsettled } = assembled.value;
  if (unsettled !== undefined) {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.UNSETTLED_DOCUMENT,
      detail: unsettled,
    };
  }
  // The row is the publisher document (its IRI), which the envelope proved
  // above; a file number an earlier release spelled otherwise (a lowercased
  // lookup key) is that row's older spelling, never another decision.
  return {
    type: "parsed",
    result,
    ...(result.caseNumber === stored.caseNumber
      ? {}
      : { legacyCaseNumber: stored.caseNumber }),
  };
};

type CzUohsListing = {
  records: CzUohsRecord[];
  snapshotId: string;
};

// parser-output-unchanged: a cached page does not renew the listing observation; its records are unchanged.
type CzUohsCrawlListing = CzUohsListing & {
  fresh: boolean;
};

type CzUohsCursor = {
  version: typeof CURSOR_VERSION;
  afterId?: string;
  parkedOn?: string;
  snapshotId?: string;
};

const listingSnapshots = new Map<string, CzUohsListing>();

const DETAIL_NUMBER = /\/detail-(?<number>\d+)\.html$/u;

/**
 * The detail number the office gives each decision page, which it allocates
 * in publication order across every collection. The walk follows it, so a
 * decision published after the walk parked comes after its frontier whatever
 * collection it is filed in.
 */
const czUohsDetailNumber = (iri: string): number | undefined => {
  const digits = DETAIL_NUMBER.exec(iri)?.groups?.["number"];
  if (digits === undefined) {
    return undefined;
  }
  const number = parseIntegerToken(digits, { sign: "unsigned" });
  return Result.isOk(number) ? number.value : undefined;
};

/**
 * The walk's order: by detail number, then by address. An address without a
 * detail number sorts first, so a walk from the start takes it; the whole
 * export's reconciliation slice lists it on every walk.
 */
const compareCzUohsWalkOrder = (left: string, right: string): number => {
  const byNumber =
    (czUohsDetailNumber(left) ?? -1) - (czUohsDetailNumber(right) ?? -1);
  if (byNumber !== 0 || left === right) {
    return byNumber;
  }
  return left < right ? -1 : 1;
};

const todayUtc = (): string => Temporal.Now.plainDateISO("UTC").toString();

export const encodeCzUohsCursor = (cursor: CzUohsCursor): string =>
  JSON.stringify(cursor);

const cursorFields = {
  afterId: v.optional(v.string()),
  parkedOn: v.optional(v.string()),
  snapshotId: v.optional(v.string()),
};
const cursorSchema = v.variant("version", [
  v.strictObject({ version: v.literal(CURSOR_VERSION), ...cursorFields }),
  v.strictObject({
    version: v.literal(FORMER_CURSOR_VERSION),
    ...cursorFields,
  }),
]);

/** A cursor this version writes, or the mark of one the former version wrote. */
type CzUohsPosition =
  CzUohsCursor | { readonly version: typeof FORMER_CURSOR_VERSION };

// A cursor this adapter did not write is refused: restarting the walk would
// silently re-fetch every decision.
const parseCzUohsCursor = (
  cursor: string | null,
): Result<CzUohsPosition, AdapterFetchError> =>
  cursor === null
    ? Result.ok({ version: CURSOR_VERSION })
    : Result.try({
        try: (): CzUohsPosition => {
          const parsed = v.parse(cursorSchema, JSON.parse(cursor));
          if (parsed.version === FORMER_CURSOR_VERSION) {
            return { version: FORMER_CURSOR_VERSION };
          }
          const { afterId, parkedOn, snapshotId } = parsed;
          return {
            version: CURSOR_VERSION,
            ...(afterId === undefined ? {} : { afterId }),
            ...(parkedOn === undefined ? {} : { parkedOn }),
            ...(snapshotId === undefined ? {} : { snapshotId }),
          };
        },
        catch: adapterCatch(ADAPTER_KEYS.CZ_UOHS, cursor),
      });

const readListing = async (
  cursor: string | null,
  signal?: AbortSignal,
): Promise<Result<CzUohsListing, AdapterFetchError>> => {
  const context = { adapterKey: ADAPTER_KEYS.CZ_UOHS, cursor };
  const response = await readPublisher(LISTING_URL, {
    ...publisherReadOptions("listing", signal),
    refusalScope: "source",
  });
  const read =
    response.type === "present"
      ? await readPageResponseText(response.value, signal)
      : response;
  if (read.type !== "present") {
    return Result.err(
      unreadPublisherError({
        ...context,
        outcome: read,
        message: "ÚOHS listing could not be read",
      }),
    );
  }
  return await settleCheckedPublisherPage(
    readPublisherTextPage<CzUohsListing>({
      ...context,
      ...read.value,
      refusalScope: "source",
      isEmpty: ({ records }) => records.length === 0,
      inspect: (body) =>
        inspectPublisherJson(body, (json) => {
          const parsed = v.safeParse(listingSchema, json);
          return parsed.success
            ? {
                records: parsed.output.rozhodnutí.toSorted((left, right) =>
                  compareCzUohsWalkOrder(left.iri, right.iri),
                ),
                snapshotId: sha256Hex(body),
              }
            : null;
        }),
    }),
    context,
    signal,
  );
};

const listingForCursor = async (
  cursor: string | null,
  position: CzUohsCursor,
  signal?: AbortSignal,
): Promise<Result<CzUohsCrawlListing, AdapterFetchError>> => {
  const cached =
    position.snapshotId === undefined
      ? undefined
      : listingSnapshots.get(position.snapshotId);
  if (cached !== undefined && position.parkedOn === undefined) {
    return Result.ok({ ...cached, fresh: false });
  }
  const read = await readListing(cursor, signal);
  if (Result.isError(read)) {
    return read;
  }
  listingSnapshots.clear();
  listingSnapshots.set(read.value.snapshotId, read.value);
  return Result.ok({ ...read.value, fresh: true });
};

export const czUohsAdapter = defineSourceAdapter({
  key: ADAPTER_KEYS.CZ_UOHS,
  reparseStoredRaw: reparseCzUohsStoredRaw,
  documentStage: "inline",
  pageTimeoutMs: CZ_UOHS_PAGE_TIMEOUT_MS,
  language: "cs",
  minRequestIntervalMs: publisherRequestIntervalMs(ADAPTER_KEYS.CZ_UOHS),
  sourceSurfaces: {
    surfaces: {
      listing: storedSourceSurface("listing"),
      document: storedSourceSurface("document"),
    },
  },
  sourceFields: {
    status: "declared",
    fields: {
      typ: {
        disposition: "stored",
        target: { type: "metadata", key: "recordTypes" },
      },
      iri: { disposition: "stored", target: { type: "identity" } },
      věc: {
        disposition: "stored",
        target: { type: "metadata", key: "subject" },
      },
      číslo_jednací: {
        disposition: "stored",
        target: { type: "metadata", key: "referenceNumber" },
      },
      spisová_značka: {
        disposition: "stored",
        target: { type: "metadata", key: "fileNumber" },
      },
      instance: {
        disposition: "stored",
        target: { type: "metadata", key: "instance" },
      },
      odbor: {
        disposition: "stored",
        target: { type: "metadata", key: "department" },
      },
      datum_právní_moci: {
        disposition: "stored",
        target: { type: "metadata", key: "legalForceDate" },
      },
      účastník: {
        disposition: "stored",
        target: { type: "metadata", key: "participants" },
      },
      typ_řízení: {
        disposition: "stored",
        target: { type: "metadata", key: "proceedingTypes" },
      },
      typ_rozhodnutí: {
        disposition: "stored",
        target: { type: "metadata", key: "decisionTypes" },
      },
      dokument: {
        disposition: "stored",
        target: { type: "metadata", key: "documents" },
      },
    } as const satisfies Record<
      keyof CzUohsPublisherRecord,
      SourceFieldDisposition
    >,
    listSourceFields: ({ listing }) => {
      const parsed: unknown = JSON.parse(listing ?? "{}");
      return isRecord(parsed) ? Object.keys(parsed) : [];
    },
  },
  fetchPage: async (cursor, _config, signal) => {
    const parsedPosition = parseCzUohsCursor(cursor);
    if (Result.isError(parsedPosition)) {
      return parsedPosition;
    }
    const parsed = parsedPosition.value;
    if (parsed.version === FORMER_CURSOR_VERSION) {
      const listing = await readListing(cursor, signal);
      if (Result.isError(listing)) {
        return listing;
      }
      // The listing is in walk order, so its last record holds the highest
      // detail number. Parked from here: the next cycle that asks reads the
      // export again and takes only what the office published above it.
      const frontier = listing.value.records.at(-1)?.iri;
      return Result.ok({
        decisions: [],
        publisherRequest: PUBLISHER_REQUEST.ANSWERED,
        completeListingCount: listing.value.records.length,
        nextCursor:
          frontier === undefined
            ? cursor
            : encodeCzUohsCursor({
                version: CURSOR_VERSION,
                afterId: frontier,
                snapshotId: listing.value.snapshotId,
                parkedOn: todayUtc(),
              }),
      });
    }
    const position = parsed;
    const encoded = encodeCzUohsCursor(position);
    if (position.parkedOn !== undefined && position.parkedOn >= todayUtc()) {
      return Result.ok({
        decisions: [],
        publisherRequest: PUBLISHER_REQUEST.NONE,
        nextCursor: encoded,
      });
    }
    const listing = await listingForCursor(cursor, position, signal);
    if (Result.isError(listing)) {
      return listing;
    }
    // A parked walk resumes after its frontier: one listing read per cycle,
    // new documents only (rule 19); reconciliation covers the rest.
    const afterId = position.afterId;
    const remaining = listing.value.records.filter(
      (record) =>
        afterId === undefined ||
        compareCzUohsWalkOrder(record.iri, afterId) > 0,
    );
    const selected = remaining.slice(0, PAGE_SIZE);
    const decisions: IngestionResult[] = [];
    const unreadItems: UnreadListedItem[] = [];
    let publisherRequest: PublisherRequest = listing.value.fresh
      ? PUBLISHER_REQUEST.ANSWERED
      : PUBLISHER_REQUEST.NONE;
    const observeRequest = (outcome: ReadOutcome<Uint8Array>) => {
      if (outcome.type !== "unavailable") {
        publisherRequest = PUBLISHER_REQUEST.ANSWERED;
      } else if (publisherRequest === PUBLISHER_REQUEST.NONE) {
        publisherRequest = PUBLISHER_REQUEST.FAILED;
      }
    };
    const readDocument = createDocumentReadSequence(ADAPTER_KEYS.CZ_UOHS);
    for (const record of selected) {
      const assembled = await readDocument(
        async () =>
          await assembleCzUohsDecision({
            record,
            read: { type: "publisher", signal, observeRequest },
          }),
        { accepted: (result) => result.isOk() },
      );
      if (Result.isOk(assembled)) {
        decisions.push(assembled.value.decision);
      } else {
        unreadItems.push({
          listing: await czUohsListingRow(record),
          outcome: { type: "unavailable", cause: assembled.error.cause },
        });
      }
    }
    const lastId = selected.at(-1)?.iri ?? afterId;
    const reachedTip = selected.length < PAGE_SIZE;
    return Result.ok({
      decisions,
      ...(unreadItems.length === 0 ? {} : { unreadItems }),
      publisherRequest,
      ...(listing.value.fresh
        ? { completeListingCount: listing.value.records.length }
        : {}),
      nextCursor: encodeCzUohsCursor({
        version: CURSOR_VERSION,
        ...(lastId === undefined ? {} : { afterId: lastId }),
        snapshotId: listing.value.snapshotId,
        ...(reachedTip ? { parkedOn: todayUtc() } : {}),
      }),
    });
  },
  getTotalCount: async (signal) => {
    const listing = await readListing(null, signal);
    if (Result.isOk(listing)) {
      return sourceTotalListed(listing.value.records.length);
    }
    return listing.error.httpStatus === undefined
      ? sourceTotalProbeFailed(
          SOURCE_TOTAL_PROBE_FAILURE.UNREADABLE_PAYLOAD,
          listing.error,
        )
      : sourceTotalProbeFailed(
          SOURCE_TOTAL_PROBE_FAILURE.HTTP_STATUS,
          listing.error,
        );
  },
  buildStoredDocument: async ({ stored, signal }) => {
    const read = readStoredRawListing({
      stored,
      part: "listing",
      identityOf: (listing) =>
        typeof listing["iri"] === "string" ? listing["iri"] : undefined,
    });
    if (read.type === "rejected") {
      return { type: "incomplete-locator", detail: read.detail };
    }
    const parsed = v.safeParse(recordSchema, read.listing);
    return parsed.success
      ? await czUohsBuildOutcome(parsed.output, signal)
      : {
          type: "incomplete-locator",
          detail: "Stored listing is not a complete ÚOHS record",
        };
  },
  reconciliation: {
    // The publisher exposes one atomic listing, so its one slice contains
    // every collection and makes every newly published record tip-visible.
    firstSlice: "all",
    sliceOf: () => "all",
    nextSlice: () => null,
    previousSlice: () => null,
    tipWindowDays: 1,
    wholeSource: {
      slice: "all",
      ingestBudget: CZ_UOHS_WHOLE_SOURCE_INGEST_BUDGET,
      listingPageLimit: 1,
      crawlRecovery: "same-complete-listing",
      dailyDocumentRequests: CZ_UOHS_DAILY_DOCUMENT_REQUESTS,
      documentRequestsOf: czUohsDocumentRequestsOf,
    },
    // A row without text is owed again on every walk, unless it states why it
    // has none for good: its record lists no document, or only ones no reader
    // reads. That row, like one that holds text, is owed again when the
    // documents its record lists change.
    heldRequiresDetail: true,
    // parser-output-unchanged: [cz-uohs] Declare which stored absence reasons complete a record; parsed output is unchanged.
    heldWithoutDocument: {
      metadataKey: CZ_UOHS_DOCUMENT_ABSENCE_KEY,
      reasons: [
        CZ_UOHS_DOCUMENT_ABSENCE.NO_DOCUMENT_PUBLISHED,
        CZ_UOHS_DOCUMENT_ABSENCE.UNSUPPORTED_FORMAT,
      ],
    },
    revisionOf: (payload) => payload,
    storedListingRevisionKey: "documents",
    storedListingRevisionOf: czUohsStoredDocumentsOf,
    listSlicePage: async ({ slice, page, signal }) => {
      if (slice !== "all" || page !== 0) {
        return { items: [], totalPages: 0 };
      }
      const listing = await readListing(null, signal);
      if (Result.isError(listing)) {
        return await Promise.reject(listing.error);
      }
      return {
        items: listing.value.records.map((payload) => ({
          identity: {
            type: "document",
            sourceDocumentId: payload.iri,
          },
          payload,
        })),
        totalPages: listing.value.records.length === 0 ? 0 : 1,
      };
    },
    buildDecision: async (payload, signal) =>
      isRecord(payload)
        ? await czUohsBuildOutcome(v.parse(recordSchema, payload), signal)
        : { type: "unkeyable" },
  },
});
