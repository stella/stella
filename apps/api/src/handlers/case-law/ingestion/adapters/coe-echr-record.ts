// parser-output-unchanged: the DOCX MIME type comes from its shared owner with the same value; parsed output is unchanged.
import { panic, Result } from "better-result";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  ADAPTER_KEYS,
  PARSER_VERSIONS,
} from "@stll/case-law-ingestion-core/case-law-consts";
import {
  absentDecisionTextFields,
  checkedDecisionMetadata,
  TEXT_ABSENCE_REASON,
} from "@stll/case-law-ingestion-core/decision-text";
import {
  EMPTY_AST,
  excludedSourceField,
  isPersistableSourceDocumentId,
  type SourceFieldDisposition,
  type SourceRawParts,
  STORED_RAW_REPARSE_REJECTION,
  type StoredRawReparseInput,
  type StoredRawReparseValue,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { sourceFingerprint } from "@stll/case-law-ingestion-core/source-fingerprint";
import {
  decodeSourceRawEnvelope,
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
} from "@stll/case-law-ingestion-core/source-raw-envelope";
import { readStoredDocumentObject } from "@stll/case-law-ingestion-core/stored-document-replay";
import { parseEchrDecisionDocx } from "@stll/case-law-parsers/coe-echr";
import { decodeBytes } from "@stll/mojibake/charsets";
import { sha256Hex } from "@stll/sha256/bun";

import { fingerprintReconciliationPayload } from "@/api/lib/legal-search/reconciliation-payload";

export const HUDOC_ORIGIN = "https://hudoc.echr.coe.int";
export const HUDOC_RAW_PART = {
  LISTING: "listing",
  DOCUMENT: "document",
  TEXT_ROUTE: "text-route",
} as const;
export const HUDOC_DOCUMENT_PATH = "/app/conversion/docx";
const ECHR_COURT = "European Court of Human Rights";
export const ECHR_LANGUAGE = { ENG: "en", FRE: "fr" } as const;
export const HUDOC_LANGUAGE = v.picklist(["ENG", "FRE"]);
export type HudocLanguage = v.InferOutput<typeof HUDOC_LANGUAGE>;
const ECLI = /^ECLI:CE:ECHR:\d{4}:[A-Z0-9.]+$/u;
export const FIRST_COURT_ADMISSIBILITY_DAY = "1998-11-01";
export const HUDOC_COMMISSION_BRANCH = "DECCOMMISSION";
const ISO_DAY = /^\d{4}-\d{2}-\d{2}(?=T|$)/u;
const ITEM_ID = /^\d{3}-\d+$/u;
const PLACEHOLDER = "publisher-placeholder";
export const HUDOC_TEXT_STATE = {
  PLACEHOLDER,
  QUARANTINE: "publisher-listing-quarantine",
  NON_DOCX: "publisher-non-docx",
  ABSENT: "document-absent",
  UNREADABLE: "document-unreadable",
} as const;

const OPTIONAL_LABEL = v.nullish(v.string());
const HUDOC_COLUMNS = v.looseObject({
  itemid: OPTIONAL_LABEL,
  languageisocode: HUDOC_LANGUAGE,
  doctype: v.string(),
  docname: OPTIONAL_LABEL,
  ecli: OPTIONAL_LABEL,
  doctypebranch: OPTIONAL_LABEL,
  appno: OPTIONAL_LABEL,
  kpdate: v.pipe(v.string(), v.regex(ISO_DAY)),
  judgementdate: OPTIONAL_LABEL,
  decisiondate: OPTIONAL_LABEL,
  documentcollectionid: OPTIONAL_LABEL,
  documentcollectionid2: OPTIONAL_LABEL,
  importance: OPTIONAL_LABEL,
  originatingbody: OPTIONAL_LABEL,
  respondent: OPTIONAL_LABEL,
  conclusion: OPTIONAL_LABEL,
  separateopinion: OPTIONAL_LABEL,
  scl: OPTIONAL_LABEL,
  extractedappno: OPTIONAL_LABEL,
  isplaceholder: OPTIONAL_LABEL,
  article: OPTIONAL_LABEL,
  typedescription: OPTIONAL_LABEL,
  application: OPTIONAL_LABEL,
  referencedate: OPTIONAL_LABEL,
  violation: OPTIONAL_LABEL,
  nonviolation: OPTIONAL_LABEL,
  kpthesaurus: OPTIONAL_LABEL,
  externalsources: OPTIONAL_LABEL,
  issue: OPTIONAL_LABEL,
  representedby: OPTIONAL_LABEL,
  rulesofcourt: OPTIONAL_LABEL,
  applicability: OPTIONAL_LABEL,
  updateddate: OPTIONAL_LABEL,
  introductiondate: OPTIONAL_LABEL,
  documentlanguage: OPTIONAL_LABEL,
  documenttype: OPTIONAL_LABEL,
  sourcedocnumberowstext: OPTIONAL_LABEL,
  concepts: OPTIONAL_LABEL,
  casecitation: OPTIONAL_LABEL,
  appnoparts: OPTIONAL_LABEL,
  metadatalanguage: OPTIONAL_LABEL,
  dmdocnumber: OPTIONAL_LABEL,
  createddate: OPTIONAL_LABEL,
  matter: OPTIONAL_LABEL,
  nonviolationkeywordsowstext: OPTIONAL_LABEL,
  judges: OPTIONAL_LABEL,
  organisations: OPTIONAL_LABEL,
  id: OPTIONAL_LABEL,
  languagenumber: OPTIONAL_LABEL,
  courts: OPTIONAL_LABEL,
  reportdate: OPTIONAL_LABEL,
  title: OPTIONAL_LABEL,
  doctypetrunk: OPTIONAL_LABEL,
  locations: OPTIONAL_LABEL,
  sclappnos: OPTIONAL_LABEL,
  publishedby: OPTIONAL_LABEL,
  violationkeywordsowstext: OPTIONAL_LABEL,
  appnocode: OPTIONAL_LABEL,
  languageisocode2: OPTIONAL_LABEL,
  appnoyear: OPTIONAL_LABEL,
  echrranking: OPTIONAL_LABEL,
  echractualpublishtime: OPTIONAL_LABEL,
  advopidentifier: OPTIONAL_LABEL,
  advopstatus: OPTIONAL_LABEL,
  rank: OPTIONAL_LABEL,
});
export const HUDOC_ROW = v.looseObject({ columns: HUDOC_COLUMNS });
export type HudocRow = v.InferOutput<typeof HUDOC_ROW>;
const isHudocLocator = (id: unknown): id is string =>
  typeof id === "string" &&
  isPersistableSourceDocumentId(id) &&
  ITEM_ID.test(id);

export const indexedHudocItemId = ({
  columns,
}: HudocRow): string | undefined =>
  isHudocLocator(columns.itemid) ? columns.itemid : undefined;

const locatorIn = (columns: Record<string, unknown>) =>
  [columns["itemid"], columns["sourcedocnumberowstext"]].find(isHudocLocator);

export const resolveHudocItemId = ({ columns }: HudocRow) => locatorIn(columns);

const HUDOC_QUARANTINE_KIND = "hudoc-listing-quarantine";
export const HUDOC_QUARANTINE_PAYLOAD = v.object({
  type: v.literal(HUDOC_QUARANTINE_KIND),
  language: HUDOC_LANGUAGE,
  raw: v.nonOptional(v.unknown()),
});
type HudocQuarantinePayload = v.InferOutput<typeof HUDOC_QUARANTINE_PAYLOAD>;
export const hudocQuarantinePayload = (
  raw: unknown,
  language: HudocLanguage,
): HudocQuarantinePayload => ({ type: HUDOC_QUARANTINE_KIND, language, raw });

const HUDOC_LISTING_OBJECT = v.looseObject({
  columns: v.looseObject({}),
});
const NON_CONTENT_FIELDS = new Set([
  "itemid",
  "sourcedocnumberowstext",
  "id",
  "rank",
]);
const sortJsonKeys = (_key: string, value: unknown): unknown => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.keys(value)
      .toSorted()
      .map((key) => [key, Reflect.get(value, key)]),
  );
};

const hudocLocatorlessAlias = ({ raw, language }: HudocQuarantinePayload) => {
  const parsed = v.safeParse(HUDOC_LISTING_OBJECT, raw);
  const evidence = parsed.success
    ? {
        ...parsed.output,
        columns: Object.fromEntries(
          Object.entries(parsed.output.columns).filter(
            ([field]) => !NON_CONTENT_FIELDS.has(field),
          ),
        ),
      }
    : raw;
  return `hudoc-quarantine:${sha256Hex(JSON.stringify([language, evidence], sortJsonKeys))}`;
};

export const hudocQuarantineId = (payload: HudocQuarantinePayload) => {
  const parsed = v.safeParse(HUDOC_LISTING_OBJECT, payload.raw);
  return (
    (parsed.success ? locatorIn(parsed.output.columns) : undefined) ??
    hudocLocatorlessAlias(payload)
  );
};

export const hudocQuarantineRevision = (payload: HudocQuarantinePayload) => {
  const parsed = v.safeParse(HUDOC_LISTING_OBJECT, payload.raw);
  if (!parsed.success) {
    return { quarantineFingerprint: fingerprintReconciliationPayload(payload) };
  }
  const { columns, ...listing } = parsed.output;
  const { rank: _rank, ...fields } = columns;
  return {
    quarantineFingerprint: fingerprintReconciliationPayload({
      ...payload,
      raw: { ...listing, columns: fields },
    }),
  };
};

/** Archive a counted listing whose metadata cannot build a decision. */
export const buildHudocQuarantine = (payload: HudocQuarantinePayload) => {
  const sourceDocumentId = hudocQuarantineId(payload);
  const sourceRaw = encodeSourceRawEnvelope({
    [HUDOC_RAW_PART.LISTING]: JSON.stringify(payload.raw),
    [HUDOC_RAW_PART.TEXT_ROUTE]: HUDOC_TEXT_STATE.QUARANTINE,
  });
  return plainTextIngestionResult({
    caseNumber: sourceDocumentId,
    caseNumberIsPlaceholder: true,
    sourceDocumentId,
    country: "COE",
    court: ECHR_COURT,
    language: ECHR_LANGUAGE[payload.language],
    isListingOnly: true,
    documentAst: EMPTY_AST,
    metadata: checkedDecisionMetadata({
      hudoc: hudocQuarantineRevision(payload),
      hudocTextState: HUDOC_TEXT_STATE.QUARANTINE,
    }),
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.MISSING_TEXT),
    rawHash: sourceFingerprint({ sourceRaw }),
    sourceRaw,
    sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    parserVersion: PARSER_VERSIONS[ADAPTER_KEYS.COE_ECHR],
  });
};
export const HUDOC_SELECT = Object.keys(HUDOC_COLUMNS.entries)
  .filter((name) => name !== "rank")
  .join(",");

const publisherField = (field: string) =>
  ({
    disposition: "stored",
    target: { type: "metadata", key: "hudoc", path: [field] },
  }) as const;

export const HUDOC_FIELDS = {
  itemid: { disposition: "stored", target: { type: "identity" } },
  languageisocode: publisherField("languageisocode"),
  doctype: publisherField("doctype"),
  docname: publisherField("docname"),
  ecli: publisherField("ecli"),
  doctypebranch: publisherField("doctypebranch"),
  appno: {
    disposition: "stored",
    target: { type: "metadata", key: "applicationNumbers" },
  },
  kpdate: publisherField("kpdate"),
  judgementdate: publisherField("judgementdate"),
  decisiondate: publisherField("decisiondate"),
  documentcollectionid: publisherField("documentcollectionid"),
  documentcollectionid2: publisherField("documentcollectionid2"),
  importance: publisherField("importance"),
  originatingbody: publisherField("originatingbody"),
  respondent: publisherField("respondent"),
  conclusion: publisherField("conclusion"),
  separateopinion: publisherField("separateopinion"),
  scl: publisherField("scl"),
  extractedappno: publisherField("extractedappno"),
  isplaceholder: publisherField("isplaceholder"),
  article: publisherField("article"),
  typedescription: publisherField("typedescription"),
  application: publisherField("application"),
  referencedate: publisherField("referencedate"),
  violation: publisherField("violation"),
  nonviolation: publisherField("nonviolation"),
  kpthesaurus: publisherField("kpthesaurus"),
  externalsources: publisherField("externalsources"),
  issue: publisherField("issue"),
  representedby: publisherField("representedby"),
  rulesofcourt: publisherField("rulesofcourt"),
  applicability: publisherField("applicability"),
  updateddate: publisherField("updateddate"),
  introductiondate: publisherField("introductiondate"),
  documentlanguage: publisherField("documentlanguage"),
  documenttype: publisherField("documenttype"),
  sourcedocnumberowstext: publisherField("sourcedocnumberowstext"),
  concepts: publisherField("concepts"),
  casecitation: publisherField("casecitation"),
  appnoparts: publisherField("appnoparts"),
  metadatalanguage: publisherField("metadatalanguage"),
  dmdocnumber: publisherField("dmdocnumber"),
  createddate: publisherField("createddate"),
  matter: publisherField("matter"),
  nonviolationkeywordsowstext: publisherField("nonviolationkeywordsowstext"),
  judges: publisherField("judges"),
  organisations: publisherField("organisations"),
  id: publisherField("id"),
  languagenumber: publisherField("languagenumber"),
  courts: publisherField("courts"),
  reportdate: publisherField("reportdate"),
  title: publisherField("title"),
  doctypetrunk: publisherField("doctypetrunk"),
  locations: publisherField("locations"),
  sclappnos: publisherField("sclappnos"),
  publishedby: publisherField("publishedby"),
  violationkeywordsowstext: publisherField("violationkeywordsowstext"),
  appnocode: publisherField("appnocode"),
  languageisocode2: publisherField("languageisocode2"),
  appnoyear: publisherField("appnoyear"),
  echrranking: publisherField("echrranking"),
  echractualpublishtime: publisherField("echractualpublishtime"),
  advopidentifier: publisherField("advopidentifier"),
  advopstatus: publisherField("advopstatus"),
  rank: excludedSourceField({
    reason: "publisher_noise",
    justification:
      "The relevance score depends on the query and describes no decision.",
    pointer: "HUDOC query result score",
  }),
  document: { disposition: "stored", target: { type: "document" } },
} as const satisfies Record<
  keyof typeof HUDOC_COLUMNS.entries | "document",
  SourceFieldDisposition
>;

const duplicateListingField = (field: keyof typeof HUDOC_COLUMNS.entries) =>
  excludedSourceField({
    reason: "duplicate_of",
    justification: "The wildcard listing repeats this publisher value.",
    pointer: `HUDOC listing field ${field}`,
  });

const searchIndexField = excludedSourceField({
  reason: "publisher_noise",
  justification: "Search-index bookkeeping and sort keys describe the index.",
  pointer: "HUDOC search index",
});

const executionField = excludedSourceField({
  reason: "publisher_noise",
  justification:
    "The shared index exposes these supervision and resolution fields for Committee of Ministers records.",
  pointer: "HUDOC execution and resolution collections",
});

/** Additional fields witnessed through `select=*` but intentionally not requested. */
export const HUDOC_UNSELECTED_FIELDS = {
  "@timestamp": searchIndexField,
  "@version": searchIndexField,
  contentbody: excludedSourceField({
    reason: "duplicate_of",
    justification:
      "The index carries a text rendition of the decision. The publisher DOCX carries the text and its structure.",
    pointer: "HUDOC document envelope part",
  }),
  contentsitename: searchIndexField,
  docnamesort: searchIndexField,
  echractualpublishtimeastext: duplicateListingField("echractualpublishtime"),
  echradvopidentifier: duplicateListingField("advopidentifier"),
  echradvopstatus: duplicateListingField("advopstatus"),
  echrapplicability: duplicateListingField("applicability"),
  echrapplication: duplicateListingField("application"),
  echrappno: duplicateListingField("appno"),
  echrarticle: duplicateListingField("article"),
  echrconclusion: duplicateListingField("conclusion"),
  echrcourts: duplicateListingField("courts"),
  echrdecisiondate: duplicateListingField("decisiondate"),
  echrdmdocnumber: duplicateListingField("dmdocnumber"),
  echrdocname: duplicateListingField("docname"),
  echrdoctype: duplicateListingField("doctype"),
  echrdocumentlanguage: duplicateListingField("documentlanguage"),
  echrdocumenttype: duplicateListingField("documenttype"),
  echrecli: duplicateListingField("ecli"),
  echrexternalsources: duplicateListingField("externalsources"),
  echrimportance: duplicateListingField("importance"),
  echrintroductiondate: duplicateListingField("introductiondate"),
  echrisplaceholder: duplicateListingField("isplaceholder"),
  echrissue: duplicateListingField("issue"),
  echrjudgementdate: duplicateListingField("judgementdate"),
  echrjudges: duplicateListingField("judges"),
  echrkpdateastext: duplicateListingField("kpdate"),
  echrkpthesaurus: duplicateListingField("kpthesaurus"),
  echrlocations: duplicateListingField("locations"),
  echrmatter: duplicateListingField("matter"),
  echrmeetingnumber: executionField,
  echrmetadatalanguage: duplicateListingField("metadatalanguage"),
  echrnonviolation: duplicateListingField("nonviolation"),
  echrorganisations: duplicateListingField("organisations"),
  echroriginatingbody: duplicateListingField("originatingbody"),
  echrpublishedby: duplicateListingField("publishedby"),
  echrreferencedate: duplicateListingField("referencedate"),
  echrreportdate: duplicateListingField("reportdate"),
  echrrepresentedby: duplicateListingField("representedby"),
  echrresolutiondate: executionField,
  echrresolutionnumber: executionField,
  echrrespondent: duplicateListingField("respondent"),
  echrrulesofcourt: duplicateListingField("rulesofcourt"),
  echrscl: duplicateListingField("scl"),
  echrsclappnos: duplicateListingField("sclappnos"),
  echrseparateopinion: duplicateListingField("separateopinion"),
  echrtypedescription: duplicateListingField("typedescription"),
  echrviolation: duplicateListingField("violation"),
  enrichmentcomment: searchIndexField,
  enrichmentstatus: searchIndexField,
  execappno: executionField,
  execcmmeetingnumber: executionField,
  execcontentstoreid: executionField,
  execcontentstoretype: executionField,
  execdocumentreference: executionField,
  execdocumenttype: executionField,
  execdocumenttypecollection: executionField,
  execfinalresolutiondate: executionField,
  execfinalresolutiondateastext: executionField,
  execidentifier: executionField,
  execisclosed: executionField,
  execisprecedent: executionField,
  execjudgmentdate: executionField,
  execjudgmentdateastext: executionField,
  execlanguage: executionField,
  execprecedentappnos: executionField,
  execprecedentcases: executionField,
  execpublisheddate: executionField,
  execranking: executionField,
  execshortdesc: executionField,
  execshortstatusexecution: executionField,
  execstate: executionField,
  execsupervision: executionField,
  execthemedomain: executionField,
  exectitle: executionField,
  exectype: executionField,
  execviolations: executionField,
  kpdateasdate: duplicateListingField("kpdate"),
  kpdateastext: duplicateListingField("kpdate"),
  meetingnumber: executionField,
  nextfullcrawldate: searchIndexField,
  resolutiondate: executionField,
  resolutionnumber: executionField,
  respondentordereng: searchIndexField,
  respondentorderfre: searchIndexField,
  respondentordergeo: searchIndexField,
  respondentorderrus: searchIndexField,
  respondentorderspa: searchIndexField,
  respondentordertur: searchIndexField,
  tracking_date: searchIndexField,
  type: searchIndexField,
} as const;

export const readHudocRow = (raw: string) =>
  Result.try((): unknown => JSON.parse(raw)).map((value) =>
    v.safeParse(HUDOC_ROW, value),
  );

export const listHudocSourceFields = (
  parts: SourceRawParts,
): readonly string[] => {
  const raw = parts[HUDOC_RAW_PART.LISTING];
  if (raw === undefined) {
    return [];
  }
  const parsed = readHudocRow(raw);
  if (parsed.isErr() || !parsed.value.success) {
    return [];
  }
  return [
    ...Object.keys(parsed.value.output.columns),
    ...(parts[HUDOC_RAW_PART.TEXT_ROUTE] === "docx" ? ["document"] : []),
  ];
};

const tokens = (value: string | null | undefined) =>
  (value ?? "")
    .split(";")
    .map((token) => token.trim())
    .filter(Boolean);

export const isHudocPlaceholder = ({ columns }: HudocRow): boolean =>
  columns.isplaceholder?.trim().toLowerCase() === "true";

const ECHR_DECISION_TYPE = {
  ENG: { judgment: "judgment", decision: "decision" },
  FRE: { judgment: "arrêt", decision: "décision" },
} as const;

export const hudocDecisionKind = ({ columns }: HudocRow) => {
  switch (columns.doctype) {
    case "HEJUD":
    case "HFJUD":
      return "judgment";
    case "HEDEC":
    case "HFDEC":
      return columns.doctypebranch !== HUDOC_COMMISSION_BRANCH &&
        columns.kpdate.slice(0, 10) >= FIRST_COURT_ADMISSIBILITY_DAY
        ? "decision"
        : undefined;
    default:
      return undefined;
  }
};

export const hudocDocumentUrl = (itemId: string): URL => {
  const url = new URL(HUDOC_DOCUMENT_PATH, HUDOC_ORIGIN);
  url.search = new URLSearchParams({
    library: "ECHR",
    id: itemId,
    filename: `${itemId}.docx`,
  }).toString();
  return url;
};

type HudocText =
  | { type: "docx"; bytes: Uint8Array }
  | {
      type: (typeof HUDOC_TEXT_STATE)[Exclude<
        keyof typeof HUDOC_TEXT_STATE,
        "QUARANTINE"
      >];
      response?: Uint8Array;
    };

export const buildHudocDecision = async (row: HudocRow, text: HudocText) => {
  const { columns } = row;
  const itemId =
    resolveHudocItemId(row) ??
    panic("HUDOC row must have a publisher document identity");
  const language = ECHR_LANGUAGE[columns.languageisocode];
  const applicationNumbers = tokens(columns.appno);
  const statedDocket = applicationNumbers.at(0);
  const caseNumber = statedDocket ?? itemId;
  const viewer = new URL("/", HUDOC_ORIGIN);
  viewer.searchParams.set("i", itemId);
  const sourceUrl = viewer.toString();
  const ecli =
    typeof columns.ecli === "string" && ECLI.test(columns.ecli)
      ? columns.ecli
      : undefined;
  const kind = hudocDecisionKind(row);
  const decisionType =
    kind === undefined
      ? undefined
      : ECHR_DECISION_TYPE[columns.languageisocode][kind];
  const decisionDate = columns.kpdate.slice(0, 10);
  const keywords = tokens(columns.kpthesaurus);
  const { rank: _rank, ...hudoc } = columns;
  const parsed =
    text.type === "docx"
      ? (
          await parseEchrDecisionDocx({
            docx: text.bytes,
            itemId,
            sourceUrl,
            caseNumber,
            court: ECHR_COURT,
            ecli,
            decisionDate,
            decisionType,
            keywords,
          })
        ).unwrapOr(undefined)
      : undefined;
  const document =
    parsed !== undefined && parsed.fulltext.trim() !== "" ? parsed : undefined;
  const textState =
    document === undefined && text.type === "docx"
      ? HUDOC_TEXT_STATE.UNREADABLE
      : text.type;
  const otherResponse =
    text.type !== "docx" && text.response !== undefined
      ? {
          [HUDOC_RAW_PART.DOCUMENT]: {
            bytes: text.response,
            contentType: "application/octet-stream",
          },
        }
      : undefined;
  const sourceRawObjects =
    text.type === "docx"
      ? {
          [HUDOC_RAW_PART.DOCUMENT]: {
            bytes: text.bytes,
            contentType: DOCX_MIME_TYPE,
          },
        }
      : otherResponse;
  const sourceRaw = encodeSourceRawEnvelope({
    [HUDOC_RAW_PART.LISTING]: JSON.stringify(row),
    [HUDOC_RAW_PART.TEXT_ROUTE]: text.type,
  });
  return plainTextIngestionResult({
    caseNumber,
    caseNumberIsPlaceholder: statedDocket === undefined,
    sourceDocumentId: itemId,
    sourceDocumentIdRepairAliases: [
      hudocLocatorlessAlias(
        hudocQuarantinePayload(row, columns.languageisocode),
      ),
    ],
    country: "COE",
    court: ECHR_COURT,
    language,
    ecli,
    decisionDate,
    decisionType,
    sourceUrl,
    documentUrl: hudocDocumentUrl(itemId).toString(),
    isListingOnly: document === undefined,
    documentAst: document?.documentAst ?? EMPTY_AST,
    fulltext: document?.fulltext,
    sections: document?.sections,
    publisherCitedCases: tokens(columns.scl),
    metadata: checkedDecisionMetadata({
      hudoc,
      applicationNumbers,
      caseName: columns.docname,
      importance: columns.importance,
      respondentStates: tokens(columns.respondent),
      conclusion: columns.conclusion,
      articles: tokens(columns.article),
      originatingBody: columns.originatingbody,
      separateOpinion:
        typeof columns.separateopinion === "string"
          ? columns.separateopinion.toLowerCase() === "true"
          : columns.separateopinion,
      citedCases: tokens(columns.scl),
      keywords,
      ecli,
      decisionDate,
      decisionType,
      hudocTextState: textState === "docx" ? undefined : textState,
      hudocTextRoute: text.type === "docx" ? text.type : undefined,
      hudocStructureDiagnostics:
        document !== undefined && document.diagnostics.length > 0
          ? document.diagnostics
          : undefined,
    }),
    textFields: absentDecisionTextFields(
      text.type === HUDOC_TEXT_STATE.PLACEHOLDER
        ? TEXT_ABSENCE_REASON.PUBLISHER_PLACEHOLDER
        : TEXT_ABSENCE_REASON.NOT_PUBLISHED,
    ),
    rawHash: sourceFingerprint({ sourceRaw, sourceRawObjects }),
    sourceRaw,
    sourceRawObjects,
    sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    parserVersion: PARSER_VERSIONS[ADAPTER_KEYS.COE_ECHR],
  });
};

export const readHudocEnvelope = (raw: Uint8Array) => {
  const contents = decodeBytes(raw, "utf-8");
  return contents === null
    ? null
    : decodeSourceRawEnvelope(contents.replace(/^\uFEFF/u, ""));
};

export const reparseHudocRaw = async (
  stored: StoredRawReparseInput,
): Promise<StoredRawReparseValue> => {
  const { raw, contentType, sourceDocumentId, language } = stored;
  if (contentType !== SOURCE_RAW_ENVELOPE_CONTENT_TYPE) {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.UNSUPPORTED_CONTENT,
      detail: "Expected a HUDOC raw envelope",
    };
  }
  const parts = readHudocEnvelope(raw);
  if (parts?.[HUDOC_RAW_PART.TEXT_ROUTE] === HUDOC_TEXT_STATE.QUARANTINE) {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT,
      detail: "HUDOC quarantine contains only a publisher listing row",
    };
  }
  const listing = readHudocRow(parts?.[HUDOC_RAW_PART.LISTING] ?? "");
  if (listing.isErr() || !listing.value.success) {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.INCOMPLETE_METADATA,
      detail: "HUDOC envelope has no valid listing row",
    };
  }
  const row = listing.value.output;
  if (
    resolveHudocItemId(row) !== sourceDocumentId ||
    ECHR_LANGUAGE[row.columns.languageisocode] !== language
  ) {
    return {
      type: "rejected",
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
      detail:
        "HUDOC listing identity differs from the stored language expression",
    };
  }
  if (parts?.[HUDOC_RAW_PART.TEXT_ROUTE] === "docx") {
    const read = await readStoredDocumentObject(
      stored,
      HUDOC_RAW_PART.DOCUMENT,
    );
    if (read.isErr()) {
      return read;
    }
    if (read.value !== null) {
      const result = await buildHudocDecision(row, {
        type: "docx",
        bytes: read.value,
      });
      if (!result.isListingOnly) {
        return { type: "parsed", result };
      }
    }
  }
  return {
    type: "rejected",
    rejection: STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT,
    detail: "HUDOC envelope has no readable document",
  };
};
