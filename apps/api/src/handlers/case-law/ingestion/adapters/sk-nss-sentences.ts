import { IMPORT_SOURCE_MANIFESTS } from "@stll/case-law-ingestion-core/adapter-manifest";
import { IMPORT_SOURCE_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  EMPTY_AST,
  encodeSourceRawEnvelope,
  excludedSourceSurface,
  type IngestionResult,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  type SourceFieldDisposition,
  type SourceFieldInventory,
  type SourceSurfaceCensus,
  STORED_RAW_REPARSE_REJECTION,
  type StoredRawReparseInput,
  type StoredRawReparseOutcome,
  storedSourceSurface,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { sourceFingerprint } from "@stll/case-law-ingestion-core/source-fingerprint";

import {
  readSkCourtIndexRow,
  type SkCourtIndexKnownRow,
} from "@/api/handlers/case-law/ingestion/adapters/sk-court-index";
import {
  identityOf,
  INDEX_RECORD_PART,
  listRecordFields,
  NO_DOCUMENT_URL,
  rejected,
  rowField,
  SEARCH_PAGE,
  storedRow,
} from "@/api/handlers/case-law/ingestion/adapters/sk-nss-record";
import { checkedDecisionMetadata } from "@/api/lib/case-law/decision-text";
import {
  SK_COURT_SENTENCES_METADATA_KEY,
  type SkCourtIndexReadEntry,
} from "@/api/lib/legal-search/sk-collection-enrichment";

/** Version of the attached record; bump when what is attached changes. */
export const SK_NSS_SENTENCES_PARSER_VERSION = 1;

/** The court's sentences and keywords, to attach to the decision of that ECLI. */
export const buildSkNssSentences = ({
  record,
  row,
}: Pick<SkCourtIndexReadEntry, "record" | "row">): IngestionResult => {
  const { ecli, keywords, legalSentences } = record;
  const sourceRaw = encodeSourceRawEnvelope({
    [INDEX_RECORD_PART]: JSON.stringify(row),
  });
  return plainTextIngestionResult({
    ...identityOf(record),
    metadata: checkedDecisionMetadata({
      ...NO_DOCUMENT_URL,
      [SK_COURT_SENTENCES_METADATA_KEY]: { ecli, keywords, legalSentences },
    }),
    documentAst: EMPTY_AST,
    rawHash: sourceFingerprint({ sourceRaw }),
    parserVersion: SK_NSS_SENTENCES_PARSER_VERSION,
    sourceRaw,
    sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  });
};

const reparseSentences = (
  stored: StoredRawReparseInput,
): StoredRawReparseOutcome => {
  const row = storedRow(stored);
  const record = readSkCourtIndexRow(row);
  if (row === null || record === null) {
    return rejected(
      STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT,
      "The stored payload holds no index record",
    );
  }
  return record.ecli === stored.sourceDocumentId
    ? { type: "parsed", result: buildSkNssSentences({ record, row }) }
    : rejected(
        STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
        "The stored index record names another decision",
      );
};

/** Kept with the sentences; the decision they attach to states its own. */
const keptField = (field: keyof SkCourtIndexKnownRow) =>
  rowField(
    field,
    "The decision the sentences attach to states its own identity and facts",
  );

/** Each sentence is stored with the source it names, so its row keeps the text as served. */
const sentenceField = (field: "pravna_veta" | "ZR_pravna_veta") =>
  rowField(field, "The metadata names the source of each legal sentence");

const SK_NSS_SENTENCES_SOURCE_FIELDS = {
  ecli: { disposition: "stored", target: { type: "identity" } },
  hesla_pre_evidenciu: {
    disposition: "stored",
    target: {
      type: "metadata",
      key: SK_COURT_SENTENCES_METADATA_KEY,
      path: ["keywords", "values"],
    },
  },
  pravna_veta: sentenceField("pravna_veta"),
  ZR_pravna_veta: sentenceField("ZR_pravna_veta"),
  spis: keptField("spis"),
  ics: keptField("ics"),
  datumrozhodnutia: keptField("datumrozhodnutia"),
  forma: keptField("forma"),
  sud1stupna: keptField("sud1stupna"),
  spis1stupna: keptField("spis1stupna"),
  senat: keptField("senat"),
  sposobvybavenia: keptField("sposobvybavenia"),
  rozhodnutie_vydane_podla: keptField("rozhodnutie_vydane_podla"),
  dotknute_hmotnopravne_ustanovenia: keptField(
    "dotknute_hmotnopravne_ustanovenia",
  ),
  dotknute_procesnopravne_ustanovenia: keptField(
    "dotknute_procesnopravne_ustanovenia",
  ),
  case_law_citations: keptField("case_law_citations"),
  is_zbierkove: keptField("is_zbierkove"),
  ZR_znacka: keptField("ZR_znacka"),
  is_preskumane_us: keptField("is_preskumane_us"),
  us_spis: keptField("us_spis"),
  has_rsos: keptField("has_rsos"),
  is_special_senat: keptField("is_special_senat"),
  has_pravna_veta: keptField("has_pravna_veta"),
  votum_anonymizovane: keptField("votum_anonymizovane"),
  pdf_size_bytes: keptField("pdf_size_bytes"),
  pdf_zr_size_bytes: keptField("pdf_zr_size_bytes"),
  keywords_clean: keptField("keywords_clean"),
  ZR: keptField("ZR"),
  rsos: keptField("rsos"),
  us_zmienka: keptField("us_zmienka"),
  score: keptField("score"),
  highlights: keptField("highlights"),
} as const satisfies Record<keyof SkCourtIndexKnownRow, SourceFieldDisposition>;

const SK_NSS_SENTENCES_INVENTORY: SourceFieldInventory = {
  status: "declared",
  fields: SK_NSS_SENTENCES_SOURCE_FIELDS,
  listSourceFields: listRecordFields,
};

export const skNssSentencesImport = {
  key: IMPORT_SOURCE_KEYS.SK_NSS_SENTENCES,
  name: IMPORT_SOURCE_MANIFESTS[IMPORT_SOURCE_KEYS.SK_NSS_SENTENCES].name,
  country: IMPORT_SOURCE_MANIFESTS[IMPORT_SOURCE_KEYS.SK_NSS_SENTENCES].country,
  language: "sk",
  reparseStoredRaw: reparseSentences,
  sourceFields: SK_NSS_SENTENCES_INVENTORY,
  sourceSurfaces: {
    surfaces: {
      "index-record": storedSourceSurface(INDEX_RECORD_PART),
      "document-pdf": excludedSourceSurface(
        "The decision's own source keeps its document",
      ),
      "search-page": SEARCH_PAGE,
    },
  } satisfies SourceSurfaceCensus,
} as const;
