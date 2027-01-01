import { panic, Result } from "better-result";

import {
  decodeSourceRawEnvelopeObjects,
  type StoredRawResultReader,
} from "@stll/case-law-ingestion-core/ingestion-types";
import {
  isUnreadablePdfError,
  NO_SK_OMITTED_LINES,
} from "@stll/case-law-parsers/sk-courts";
import { hasUsableAst } from "@stll/legal-ast/document-ast";
import { decodeUtf8 } from "@stll/mojibake/declared-charset";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  checkSkDocument,
  type SkDocumentCheck,
} from "@/api/handlers/case-law/ingestion/sk-document-check";
import { checkedPayloadReader } from "@/api/lib/case-law/checked-payload-reader";
import {
  bindAdmittedCaseLawEnvelopeObjects,
  caseLawPayloadOwnerFromRow,
  readAdmittedCaseLawStoredRaw,
} from "@/api/lib/case-law/payload-read-admission";
import type { PortalDocument } from "@/api/lib/case-law/portal-document";
import { storedDocumentParts } from "@/api/lib/case-law/stored-document";
import { errorTag } from "@/api/lib/errors/utils";
import { corpusTombstoneReaderForTx } from "@/api/lib/legal-search/corpus-tombstones";
import { parsePendingDocument } from "@/api/lib/legal-search/sk-document-parser";
import { SK_DOCUMENT_RAW_PART } from "@/api/lib/legal-search/sk-document-raw";

/** Whether the portal's stored text may answer for the index's copy. */
export type PortalDocumentCheck =
  | { status: "ready"; contentHash: string }
  /** The portal's row has no text or no captured document yet. */
  | { status: "waiting-for-text" }
  | { status: "text-withdrawn" }
  | Exclude<SkDocumentCheck, { status: "passed" }>
  | { status: "unreadable"; reason: string };

export type PortalDocumentReaders = {
  readStoredRaw: (
    ...args: Parameters<typeof readAdmittedCaseLawStoredRaw>
  ) => ReturnType<StoredRawResultReader>;
  readTree: (
    ...args: Parameters<typeof storedDocumentParts>
  ) => ReturnType<ReturnType<typeof storedDocumentParts>["tree"]>;
};

const STORED_READERS: PortalDocumentReaders = {
  readStoredRaw: readAdmittedCaseLawStoredRaw,
  readTree: async (...args) => await storedDocumentParts(...args).tree(),
};

const RAW_READ_TIMEOUT_MS = 30_000;

/**
 * Compare the portal's stored document with the PDF stored beside it. The
 * PDF is parsed again only to learn which printed header rows the parser
 * leaves out; the text compared is the stored one.
 */
export const checkPortalDocument = async (
  document: PortalDocument,
  scopedDb: ScopedDb,
  { readStoredRaw, readTree }: PortalDocumentReaders = STORED_READERS,
): Promise<PortalDocumentCheck> => {
  const { contentHash, sourceRawS3Key } = document;
  if (document.textWithdrawnAt !== null) {
    return { status: "text-withdrawn" };
  }
  if (contentHash === null || sourceRawS3Key === null) {
    return { status: "waiting-for-text" };
  }
  const owner = caseLawPayloadOwnerFromRow({
    decisionId: document.id,
    generation: document.updateToken,
    redactedAt: document.redactedAt,
    textWithdrawnAt: document.textWithdrawnAt,
  });
  const { read: readRaw } = checkedPayloadReader(
    async (key) =>
      await readStoredRaw(
        owner,
        key,
        undefined,
        AbortSignal.timeout(RAW_READ_TIMEOUT_MS),
      ),
  );
  const envelope = await readRaw(sourceRawS3Key);
  if (Result.isError(envelope)) {
    return { status: "unreadable", reason: envelope.error.message };
  }
  if (envelope.value === null) {
    return { status: "unreadable", reason: "The stored payload is absent" };
  }
  const reference = decodeSourceRawEnvelopeObjects(decodeUtf8(envelope.value))[
    SK_DOCUMENT_RAW_PART
  ];
  if (reference === undefined) {
    return { status: "waiting-for-text" };
  }
  const pdf = await bindAdmittedCaseLawEnvelopeObjects({
    owner,
    envelope: envelope.value,
    read: readRaw,
  })(reference.location);
  if (Result.isError(pdf)) {
    return { status: "unreadable", reason: pdf.error.message };
  }
  if (pdf.value === null) {
    return { status: "unreadable", reason: "The stored document is absent" };
  }
  const tree = await readTree(document, {
    owner,
    readTombstones: async (locations) =>
      await scopedDb(
        async (tx) => await corpusTombstoneReaderForTx(tx)(locations),
      ),
  });
  if (tree.type === "unreadable") {
    return { status: "unreadable", reason: "The stored text was not read" };
  }
  if (tree.value === null || !hasUsableAst(tree.value)) {
    return { status: "waiting-for-text" };
  }
  let omittedLines = NO_SK_OMITTED_LINES;
  const { value: pdfBytes } = pdf;
  // A damaged file throws where it is opened: it holds back this pair alone.
  // Anything else thrown would fail every document alike and ends the run.
  const attempted = await Result.tryPromise({
    try: async () =>
      await parsePendingDocument(document, pdfBytes, (omitted) => {
        omittedLines = omitted;
      }),
    catch: (error) => error,
  });
  if (Result.isError(attempted)) {
    if (!isUnreadablePdfError(attempted.error)) {
      return panic("The stored document was not checked", attempted.error);
    }
    return { status: "unreadable", reason: errorTag(attempted.error.cause) };
  }
  if (Result.isError(attempted.value)) {
    return { status: "unreadable", reason: attempted.value.error.code };
  }
  const check = await checkSkDocument({
    pdfBytes,
    blocks: tree.value.blocks,
    header: {
      omittedLines,
      decision: {
        court: document.court,
        caseNumber: document.caseNumber,
        ecli: document.ecli,
        decisionDate: document.decisionDate,
        identifikacneCislo: document.fileNumber,
        judge: document.judge,
      },
    },
  });
  return check.status === "passed" ? { status: "ready", contentHash } : check;
};
