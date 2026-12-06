// parser-output-unchanged: threads an optional static metadata URL schema; ordinary source assembly is unchanged
// parser-output-unchanged: the existing quarantine identity pattern is shared with stored replay.
import { stripDangerousChars } from "@stll/legal-ast/text-sanitize";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";

import { absentDecisionTextFields, TEXT_ABSENCE_REASON } from "./decision-text";
import {
  EMPTY_AST,
  isPersistableSourceDocumentId,
  type RawIngestionResult,
  toPlainTextIngestionResult,
} from "./ingestion-types";

const PLAIN_TEXT_QUARANTINE_ID_PREFIX = "plaintext-quarantine:";
export const PLAIN_TEXT_QUARANTINE_ID_PATTERN = `^${PLAIN_TEXT_QUARANTINE_ID_PREFIX}[0-9a-f]{64}$`;
const plainTextQuarantineIdentity = new RegExp(
  PLAIN_TEXT_QUARANTINE_ID_PATTERN,
  "u",
);

export const isPlainTextQuarantineSourceDocumentId = (value: string): boolean =>
  plainTextQuarantineIdentity.test(value);

const persistableIdentity = (value: string) =>
  isPersistableSourceDocumentId(value) && stripDangerousChars(value) === value;

/** A rejected label stays explicit and replayable without aborting synchronous source assembly. */
export const plainTextIngestionResult = <T extends RawIngestionResult>(
  raw: T,
  metadataUrlSchema?: unknown,
) => {
  const result = toPlainTextIngestionResult(raw, metadataUrlSchema);
  if (result.isOk()) {
    return result.value;
  }
  const error = result.error;
  const quarantineId = `${PLAIN_TEXT_QUARANTINE_ID_PREFIX}${hashSha256Hex(JSON.stringify([raw.country, raw.rawHash, raw.sourceRaw]))}`;
  const sourceDocumentId =
    raw.sourceDocumentId !== undefined &&
    persistableIdentity(raw.sourceDocumentId)
      ? raw.sourceDocumentId
      : quarantineId;
  const { parserVersion } = raw;
  const quarantine = toPlainTextIngestionResult({
    country: raw.country,
    language: raw.language,
    courtId: raw.courtId,
    caseNumberType: raw.caseNumberType,
    decisionDate: raw.decisionDate,
    parserVersion,
    rawHash: raw.rawHash,
    sourceUrl: raw.sourceUrl,
    documentUrl: raw.documentUrl,
    legacySourceUrls: raw.legacySourceUrls,
    sourceRaw: raw.sourceRaw,
    sourceRawContentType: raw.sourceRawContentType,
    sourceRawBytes: raw.sourceRawBytes,
    sourceRawObjects: raw.sourceRawObjects,
    plainTextOutcome: { type: "accepted" as const },
    sourceDocumentId,
    sourceDocumentIdAliases:
      raw.sourceDocumentIdAliases?.filter(persistableIdentity),
    sourceDocumentIdRepairAliases:
      raw.sourceDocumentIdRepairAliases?.filter(persistableIdentity),
    caseNumber: quarantineId,
    caseNumberIsPlaceholder: true,
    isListingOnly: true,
    documentDelivery: undefined,
    court: "",
    sheetNumber: undefined,
    ecli: undefined,
    legacyEcli: undefined,
    legacyCaseNumber: undefined,
    decisionType: undefined,
    identifiers: undefined,
    publisherCitedCases: undefined,
    judges: undefined,
    fulltext: undefined,
    documentAst: EMPTY_AST,
    sections: undefined,
    citationScopes: undefined,
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    metadata: {
      listedOnly: true,
      listedOnlyReason: "item_build_failed",
      detailStatus: "item_build_failed",
      plainTextFailureReason: error.reason,
    },
  }).unwrap("Plain-text quarantine contains only constructed safe labels");
  return {
    ...quarantine,
    plainTextOutcome: { type: "item_build_failed", error } as const,
  };
};
