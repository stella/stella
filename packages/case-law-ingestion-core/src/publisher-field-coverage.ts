// parser-output-unchanged: field diagnostics do not change the retained envelope or decision.
import { isTaggedError, panic, Result } from "better-result";

import {
  ADAPTER_KEYS,
  type AdapterKey,
  IMPORT_SOURCE_KEYS,
  type ImportSourceKey,
} from "./ingestion-constants";
import {
  getIngestionDiagnosticsSink,
  type IngestionDiagnosticsLogFn,
} from "./ingestion-diagnostics-sink";
import {
  type IngestionResult,
  isPersistableSourceDocumentId,
  type SourceFieldInventory,
} from "./ingestion-types";
import { taggedErrorTag } from "./internal-helpers";
import { publisherFieldRetentionAudit } from "./source-exclusion-census";
import {
  decodeSourceRawEnvelope,
  type SourceRawParts,
} from "./source-raw-envelope";

export const PUBLISHER_FIELD_COVERAGE_EVENT = {
  UNMAPPED: "case_law.ingestion.publisher_fields_unmapped",
  READER_FAILED: "case_law.ingestion.publisher_field_reader_failed",
} as const;

type RetainedPublisherPartsOptions = {
  adapterKey: string;
  result: Pick<IngestionResult, "sourceRaw" | "sourceRawBytes">;
};

/** A binary main payload would overwrite the envelope in the raw writer. */
export const retainedPublisherParts = ({
  adapterKey,
  result,
}: RetainedPublisherPartsOptions): SourceRawParts => {
  if (result.sourceRawBytes !== undefined) {
    return panic(
      `${adapterKey}: publisher responses must use an envelope with named binary objects`,
    );
  }
  const parts =
    result.sourceRaw === undefined
      ? null
      : decodeSourceRawEnvelope(result.sourceRaw);
  if (parts === null) {
    return panic(
      `${adapterKey}: publisher record has no retained raw envelope`,
    );
  }
  return parts;
};

const FIELD_LIMIT = 20;
const NAME_LIMIT = 80;
const LOG_CONTROLS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

// A thrown error may carry publisher text even in its name.
const READER_FAILURES: ReadonlySet<string> = new Set([
  "SyntaxError",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "URIError",
  "ParseXmlError",
  "Panic",
]);

// A heading or table cell can contain record text. Only its length is public.
const pageLabel = (field: string) => `<label:${field.length}>`;

// A key with a space is prose, whatever the format it was read from.
const identifier = (field: string) => {
  if (/\s/u.test(field)) {
    return pageLabel(field);
  }
  let name = "";
  let length = 0;
  for (const character of field.replace(LOG_CONTROLS, "")) {
    if (length === NAME_LIMIT) {
      break;
    }
    name += character;
    length += 1;
  }
  return name;
};

const scopedLabel = (prefix: string) => (field: string) =>
  field.startsWith(prefix)
    ? prefix + pageLabel(field.slice(prefix.length))
    : identifier(field);

type PublisherKey = AdapterKey | ImportSourceKey;

// Every new reader must classify where its field names come from.
const diagnosticField = {
  [ADAPTER_KEYS.AT_ASYLGH]: identifier,
  [ADAPTER_KEYS.AT_BKS]: identifier,
  [ADAPTER_KEYS.AT_BVWG]: identifier,
  [ADAPTER_KEYS.AT_COURTS]: identifier,
  [ADAPTER_KEYS.AT_FINDOK]: identifier,
  [ADAPTER_KEYS.AT_LVWG]: identifier,
  [ADAPTER_KEYS.AT_UBAS]: identifier,
  [ADAPTER_KEYS.AT_UMSE]: identifier,
  [ADAPTER_KEYS.AT_UVS]: identifier,
  [ADAPTER_KEYS.AT_VERG]: identifier,
  [ADAPTER_KEYS.AT_VFGH]: identifier,
  [ADAPTER_KEYS.AT_VWGH]: identifier,
  [ADAPTER_KEYS.BR_TJDFT]: identifier,
  [ADAPTER_KEYS.BR_TST]: identifier,
  [ADAPTER_KEYS.COE_ECHR]: identifier,
  [ADAPTER_KEYS.CZ_ISIR]: identifier,
  [ADAPTER_KEYS.CZ_NS_SBIRKA]: pageLabel,
  [ADAPTER_KEYS.CZ_NS]: pageLabel,
  [ADAPTER_KEYS.CZ_NSS]: scopedLabel("registry:"),
  [ADAPTER_KEYS.CZ_REGIONAL]: identifier,
  [ADAPTER_KEYS.CZ_UOHS]: identifier,
  [ADAPTER_KEYS.CZ_US]: pageLabel,
  [ADAPTER_KEYS.ES_TC_BOE]: identifier,
  [ADAPTER_KEYS.EU_ECJ]: identifier,
  [ADAPTER_KEYS.HU_BHGY]: identifier,
  [ADAPTER_KEYS.IT_CONSTITUTIONAL]: identifier,
  [ADAPTER_KEYS.PL_COURTS]: identifier,
  [ADAPTER_KEYS.PL_KIO]: pageLabel,
  [ADAPTER_KEYS.PL_KIS]: identifier,
  [ADAPTER_KEYS.PL_NCOURT]: identifier,
  [ADAPTER_KEYS.PL_NSA]: identifier,
  [ADAPTER_KEYS.PL_SN]: identifier,
  [ADAPTER_KEYS.PL_TK]: pageLabel,
  [ADAPTER_KEYS.PL_UODO]: identifier,
  [ADAPTER_KEYS.PL_UOKIK]: scopedLabel("detail."),
  [ADAPTER_KEYS.SK_COURTS]: identifier,
  [ADAPTER_KEYS.SK_US]: identifier,
  [ADAPTER_KEYS.UK_FCL]: identifier,
  [IMPORT_SOURCE_KEYS.SK_NSS_INDEX]: identifier,
  [IMPORT_SOURCE_KEYS.SK_NSS_SENTENCES]: identifier,
  [IMPORT_SOURCE_KEYS.COURTLISTENER]: identifier,
} satisfies Record<PublisherKey, (field: string) => string>;

const recordIdentity = (sourceDocumentId: string | undefined) =>
  sourceDocumentId !== undefined &&
  isPersistableSourceDocumentId(sourceDocumentId) &&
  sourceDocumentId.replace(LOG_CONTROLS, "") === sourceDocumentId
    ? { sourceDocumentId }
    : {};

type PublisherFieldCoverageOptions = {
  adapterKey: PublisherKey;
  sourceDocumentId?: string | undefined;
  inventory: Pick<SourceFieldInventory, "fields">;
  observedFields: readonly string[];
  report: IngestionDiagnosticsLogFn;
};

/** Counts are additive per observed record; publisher values never enter logs. */
export const recordPublisherFieldCoverage = ({
  adapterKey,
  inventory,
  observedFields,
  sourceDocumentId,
  report,
}: PublisherFieldCoverageOptions) => {
  const audit = publisherFieldRetentionAudit(inventory, observedFields);
  switch (audit.status) {
    case "unavailable":
      report(PUBLISHER_FIELD_COVERAGE_EVENT.READER_FAILED, {
        adapterKey,
        ...recordIdentity(sourceDocumentId),
        recordCount: 1,
        retainedRaw: true,
        readerFailure: audit.reason,
      });
      return audit;
    case "audited":
      if (audit.unmappedFields.length > 0) {
        report(PUBLISHER_FIELD_COVERAGE_EVENT.UNMAPPED, {
          adapterKey,
          ...recordIdentity(sourceDocumentId),
          recordCount: 1,
          unmappedFieldCount: audit.unmappedFields.length,
          unmappedFields: audit.unmappedFields
            .map(diagnosticField[adapterKey])
            .toSorted()
            .slice(0, FIELD_LIMIT),
          retainedRaw: true,
        });
      }
      return audit;
    default:
      audit satisfies never;
      return panic("Unhandled publisher field retention observation");
  }
};

type InspectPublisherFieldCoverageOptions = {
  adapterKey: PublisherKey;
  result: RetainedPublisherPartsOptions["result"] &
    Pick<IngestionResult, "sourceDocumentId">;
  inventory: SourceFieldInventory;
  report?: IngestionDiagnosticsLogFn;
};

/**
 * Observe the payload before any projection. Unknown fields stay in the same
 * envelope; a reader broken by publisher drift must not prevent its archive.
 */
export const inspectPublisherFieldCoverage = async ({
  adapterKey,
  inventory,
  result,
  report,
}: InspectPublisherFieldCoverageOptions): Promise<void> => {
  const parts = retainedPublisherParts({ adapterKey, result });
  const observed = await Result.tryPromise({
    try: async () => await inventory.listSourceFields(parts),
    catch: (cause) => cause,
  });
  if (Result.isError(observed)) {
    const emit = report ?? getIngestionDiagnosticsSink().error;
    const tag = taggedErrorTag(observed.error);
    emit(PUBLISHER_FIELD_COVERAGE_EVENT.READER_FAILED, {
      adapterKey,
      ...recordIdentity(result.sourceDocumentId),
      recordCount: 1,
      retainedRaw: true,
      readerFailure:
        isTaggedError(observed.error) || READER_FAILURES.has(tag)
          ? tag
          : "UnknownError",
    });
    return;
  }
  recordPublisherFieldCoverage({
    adapterKey,
    sourceDocumentId: result.sourceDocumentId,
    inventory,
    observedFields: observed.value,
    report: report ?? getIngestionDiagnosticsSink().error,
  });
};
