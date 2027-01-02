// parser-output-unchanged: [it-constitutional] A row stored without a retrieval record re-parses; every other row gives the same decision.
// parser-output-unchanged: [it-constitutional] Only a test reset clears the cached annual reader. Archive parsing is unchanged.
import { panic, Result, TaggedError } from "better-result";
import * as v from "valibot";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import {
  MASSIMA_XML_BYTE_LIMIT,
  MAX_MASSIMA_CITATIONS,
} from "@stll/api-contract/provision-citation";
import { SOURCE_LICENCES } from "@stll/api-contract/source-attribution";
import { publisherCredit } from "@stll/case-law-adapters/publisher-credits";
import {
  readPublisherBytesPage,
  settleCheckedPublisherPage,
} from "@stll/case-law-adapters/publisher-page";
import { publisherRequestIntervalMs } from "@stll/case-law-adapters/publisher-policy";
import {
  readPageResponseBytes,
  readPublisher,
  unreadPublisherError,
} from "@stll/case-law-adapters/publisher-read";
import { adapterCatch } from "@stll/case-law-adapters/utils";
import type { AdapterFetchError } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import {
  ADAPTER_KEYS,
  PARSER_VERSIONS,
} from "@stll/case-law-ingestion-core/case-law-consts";
import {
  absentDecisionTextFields,
  checkedDecisionMetadata,
  TEXT_ABSENCE_REASON,
} from "@stll/case-law-ingestion-core/decision-text";
import { getIngestionDiagnosticsSink } from "@stll/case-law-ingestion-core/ingestion-diagnostics-sink";
import {
  encodeSourceRawEnvelope,
  type IngestionResult,
  PUBLISHER_REQUEST,
  readStoredRawListing,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  STORED_RAW_REPARSE_REJECTION,
  storedSourceSurface,
  type SyncPage,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { toPlainTextMetadataObject } from "@stll/case-law-ingestion-core/plain-text";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { restrictOutboundUrl } from "@stll/case-law-ingestion-core/restrict-outbound-url";
import { defineSourceAdapter } from "@stll/case-law-ingestion-core/source-adapter-definition";
import { sourceFingerprint } from "@stll/case-law-ingestion-core/source-fingerprint";
import {
  ITALIAN_DECISION_TYPES,
  ITALIAN_HEADNOTES_STATE,
  italianProvisionCitations,
  type ItalianStructuredBlock,
  parseItalianDecisions,
  parseItalianMassime,
} from "@stll/case-law-parsers/it-constitutional";
import { toMetadataUrl } from "@stll/case-law-parsers/sanitize-url";
import { ZipArchive, type ZipEntry } from "@stll/docx-core/zip";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import { positionalBlockAnchor } from "@stll/legal-ast/stable-block-anchors";
import { sha256Hex } from "@stll/sha256/bun";
import { parsePlainDate, Temporal } from "@stll/time";

import {
  italianArchiveModifiedAt,
  italianRetrievalSchema as retrievalSchema,
} from "@/api/handlers/case-law/ingestion/italian-delivery";
import { INGESTION_USER_AGENT } from "@/api/lib/case-law/ingestion-user-agent";
import { isLocalTestRun } from "@/api/runtime-mode";

import { METADATA_URL_SCHEMAS } from "../metadata-url-schemas";

const HOME = "https://dati.cortecostituzionale.it";
const KEY = ADAPTER_KEYS.IT_CONSTITUTIONAL;
const ANNUAL_ARCHIVE_SUMMARY_EVENT =
  "case_law.ingestion.annual_archive_summary";
const CROSS_YEAR_DUPLICATE_DIFFERS_EVENT =
  "case_law.ingestion.cross_year_duplicate_differs";
const CREDIT = publisherCredit(KEY, { type: "adapted" });
const LICENCE =
  SOURCE_LICENCES[CREDIT.licence ?? panic("Missing Italian archive licence")];
const SOURCE = {
  key: KEY,
  country: "ITA",
  language: "it",
  attribution: CREDIT.publisher,
  publisherUrl: HOME,
  licence: LICENCE.label,
  licenceUrl: LICENCE.url,
} as const;

const PERIODS = {
  "1956_1980": { first: 1956, last: 1980 },
  "1981_2000": { first: 1981, last: 2000 },
  "2001_oggi": { first: 2001, last: null },
} as const;

type Period = keyof typeof PERIODS;
type Collection = "Pronunce" | "Massime";

const italianArchiveUrl = (period: Period, collection: Collection) =>
  `${HOME}/opendata/distribuzione/CC_Open${collection}_${period}.zip`;

class ItalianArchiveError extends TaggedError("ItalianArchiveError")<{
  message: string;
  cause?: unknown;
}> {}
class ItalianArchiveTruncation extends TaggedError("ItalianArchiveTruncation")<{
  message: string;
  missingYear: number;
}> {}
const invalid = (message: string) => new ItalianArchiveError({ message });
const MiB = 1024 * 1024;

const indexYears = (bytes: Uint8Array, collection: Collection) =>
  Result.gen(function* () {
    if (bytes.length > 96 * MiB) {
      return Result.err(invalid("Oversized outer archive"));
    }
    const zip = yield* ZipArchive.readDirectory(bytes, {
      limits: {
        maxEntries: 100,
        maxEntryBytes: 16 * MiB,
        maxTotalBytes: 96 * MiB,
      },
    });
    const years = new Map<number, ZipEntry>();
    for (const entry of zip.entries()) {
      const match = /^Cc_Opendata_(Pronunce|Massime)_(\d{4})\.zip$/iu.exec(
        entry.path,
      );
      if (!match || match[1]?.toLowerCase() !== collection.toLowerCase()) {
        return Result.err(invalid("Unexpected yearly archive"));
      }
      const year = yield* parseIntegerToken(match[2]);
      if (years.has(year)) {
        return Result.err(invalid("Duplicate archive year"));
      }
      years.set(year, entry);
    }
    return Result.ok(years);
  });

const readYear = async (entry: ZipEntry) =>
  await Result.gen(async function* () {
    const failure = (cause: unknown) =>
      new ItalianArchiveError({
        message: `Cannot decode ${entry.path}`,
        cause,
      });
    const bytes = yield* Result.await(
      Result.tryPromise({
        try: async () => await entry.bytes(),
        catch: failure,
      }),
    );
    const zip = yield* ZipArchive.readDirectory(bytes, {
      limits: {
        maxEntries: 1,
        maxEntryBytes: MASSIMA_XML_BYTE_LIMIT,
        maxTotalBytes: MASSIMA_XML_BYTE_LIMIT,
      },
    });
    const file = zip.entries().at(0);
    if (
      !file ||
      file.path.toLowerCase() !==
        entry.path.toLowerCase().replace(/\.zip$/u, ".xml")
    ) {
      return Result.err(invalid("Unexpected annual XML member"));
    }
    return await Result.tryPromise({
      try: async () => ({
        path: file.path,
        xml: new TextDecoder("utf-8", { fatal: true }).decode(
          await file.bytes(),
        ),
      }),
      catch: failure,
    });
  });

type ArchiveInput = {
  period: Period;
  asOf: string;
  pronunce: Uint8Array;
  massime: Uint8Array;
};

// One annual pair per read bounds expansion and gives the caller a replayable checkpoint.
export const openItalianArchive = ({
  period,
  asOf,
  pronunce,
  massime,
}: ArchiveInput) =>
  Result.gen(function* () {
    const decisions = yield* indexYears(pronunce, "Pronunce");
    const summaries = yield* indexYears(massime, "Massime");
    const { first, last } = PERIODS[period];
    const censusDate = parsePlainDate(asOf);
    if (!censusDate) {
      return Result.err(invalid("Invalid inventory date"));
    }
    // A matched pair can lose the same tail. The snapshot date sets a
    // floor for the rolling archive, never a ceiling on new members.
    const expectedThrough = last ?? censusDate.year;
    for (let year = first; year <= expectedThrough; year++) {
      if (!decisions.has(year) || !summaries.has(year)) {
        return Result.err(
          new ItalianArchiveTruncation({
            message: `Missing documented Italian archive year ${year}`,
            missingYear: year,
          }),
        );
      }
    }
    if (
      decisions.size === 0 ||
      (last !== null && decisions.size !== last - first + 1) ||
      summaries.size !== decisions.size
    ) {
      return Result.err(invalid("Incomplete archive period"));
    }
    const years = Array.from(
      { length: decisions.size },
      (_, offset) => first + offset,
    );
    if (years.some((year) => !decisions.has(year) || !summaries.has(year))) {
      return Result.err(invalid("Missing archive year"));
    }
    const source = (collection: Collection, member: string) => ({
      ...SOURCE,
      collection,
      asOf,
      member,
      sourceUri: italianArchiveUrl(period, collection),
    });
    return Result.ok({
      years,
      read: async (year: number) =>
        await Result.gen(async function* () {
          const d = decisions.get(year);
          const m = summaries.get(year);
          if (!d || !m) {
            return Result.err(invalid("Year outside inventory"));
          }
          const texts = yield* Result.await(readYear(d));
          const records = yield* parseItalianDecisions(texts.xml);
          const notes = yield* Result.await(readYear(m));
          const annotations = yield* parseItalianMassime(notes.xml);
          const groups = new Map<string, string[]>();
          for (const {
            fields: { decisionId },
            sourceXml,
          } of annotations.headers) {
            const group = groups.get(decisionId);
            if (group) {
              group.push(sourceXml);
            } else {
              groups.set(decisionId, [sourceXml]);
            }
          }
          const ids = new Set(records.map((record) => record.decisionId));
          const census = italianDecisionCensus(
            { year, asOf, decisions: records },
            { status: "unknown" },
          );
          return Result.ok({
            year,
            asOf,
            publisherCount: census.publisherCount,
            decisions: records.map((record) => {
              const linkedGroups = groups.get(record.decisionId);
              return {
                ...record,
                archiveYear: year,
                filedOutOfYear: record.year !== String(year),
                source: source("Pronunce", texts.path),
                massimeXml: linkedGroups
                  ? `<corte_costituzionale_archiviomassime>${linkedGroups.join("")}</corte_costituzionale_archiviomassime>`
                  : "",
              };
            }),
            massimaHeaders: annotations.headers.map(({ fields }) => ({
              ...fields,
              link: ids.has(fields.decisionId)
                ? ("verified" as const)
                : ("unresolved" as const),
            })),
            emptyMassimeGroupCount: annotations.emptyGroupCount,
            massime: annotations.records.map((record) => ({
              ...record,
              source: source("Massime", notes.path),
              link: ids.has(
                annotations.headers[record.headerIndex]?.fields.decisionId ??
                  panic("Missing Italian massima header"),
              )
                ? ("verified" as const)
                : ("unresolved" as const),
            })),
          });
        }),
    });
  });

type AnnualInventory = {
  year: number;
  asOf: string;
  decisions: readonly { decisionId: string }[];
};
type StoredInventory =
  { status: "unknown" } | { status: "read"; decisionIds: readonly string[] };

export const italianDecisionCensus = (
  { year, asOf, decisions }: AnnualInventory,
  stored: StoredInventory,
) => {
  const published = new Set(decisions.map((row) => row.decisionId));
  const inventory = { year, asOf, publisherCount: published.size };
  if (stored.status === "unknown") {
    return { ...inventory, status: "unknown" } as const;
  }
  const held = new Set(stored.decisionIds);
  return {
    ...inventory,
    status: "compared",
    storedCount: held.size,
    duplicateRows: stored.decisionIds.length - held.size,
    missing: [...published].filter((id) => !held.has(id)),
    unexpected: [...held].filter((id) => !published.has(id)),
  } as const;
};

const SCHEMA = METADATA_URL_SCHEMAS[KEY];
const INVENTORY = {
  asOf: "2026-12-19",
  pronunceSha256: {
    "1956_1980":
      "d9a40f7d2935e33306700ca7003c1633171e2e1a2e10ef1673c21cca8c9726cc",
    "1981_2000":
      "981cc05389bbca5a35903886e8fa23938756cdad1b9d823cabca0cb568e06b80",
    "2001_oggi":
      "998e3bb024aa0bbb5d3a921c51c7dcc67d8604061aee2d033d856bee1cd05afd",
  } satisfies Record<Period, string>,
  entries: {
    "1956_1980": 3850,
    "1981_2000": 9865,
    "2001_oggi": 8743,
  } satisfies Record<Period, number>,
};
const FIRST_YEAR = PERIODS["1956_1980"].first;
const periodFor = (year: number): Period => {
  if (year <= PERIODS["1956_1980"].last) {
    return "1956_1980";
  }
  return year <= PERIODS["1981_2000"].last ? "1981_2000" : "2001_oggi";
};

const storedProvenance = v.object({
  italianArchive: v.object({
    // The writer stores an unset key as null.
    source: v.object({ retrieval: v.nullish(retrievalSchema) }),
  }),
});
const payloadSchema = v.object({
  retrieval: v.optional(retrievalSchema),
  period: v.picklist(["1956_1980", "1981_2000", "2001_oggi"]),
  asOf: v.string(),
  archiveYear: v.optional(
    v.pipe(v.number(), v.safeInteger(), v.minValue(1956)),
  ),
  decisionXml: v.string(),
  massimeXml: v.string(),
});
type ItalianPayload = v.InferOutput<typeof payloadSchema>;

const censusMatch = ({ period, asOf, retrieval }: ItalianPayload) => {
  if (!retrieval || asOf !== INVENTORY.asOf) {
    return "unobserved";
  }
  return retrieval.pronunceSha256 === INVENTORY.pronunceSha256[period]
    ? "matched"
    : "changed";
};

type References = Extract<
  ReturnType<typeof parseItalianMassime>,
  { status: "ok" }
>["value"]["records"][number]["norme"];
const referenceMetadata = (refs: References) =>
  refs.status === "absent"
    ? refs
    : {
        status: refs.status,
        // Plain-text projection strips tags, so preserve the serialized XML
        // as a reversible UTF-8 payload alongside the searchable fields.
        entries: refs.entries.map(({ original, ...fields }) => ({
          ...fields,
          originalXmlBase64: new TextEncoder().encode(original).toBase64(),
        })),
      };
const readInventory = (raw: string) =>
  Result.gen(function* () {
    const value = yield* Result.try({
      try: (): unknown => JSON.parse(raw),
      catch: () => invalid("Invalid archive envelope JSON"),
    });
    const parsed = v.safeParse(payloadSchema, value);
    return parsed.success
      ? Result.ok(parsed.output)
      : Result.err(invalid("Invalid archive envelope fields"));
  });

const exposedArchive = v.looseObject({
  decision: v.looseObject({}),
  massime: v.array(
    v.looseObject({ testo: v.looseObject({ text: v.optional(v.string()) }) }),
  ),
});

// Decision prose retains its spacing, while the shared metadata reader
// normalizes each headnote. Both coordinates belong to the assembled row.
const withProvisionSpans = (row: IngestionResult) =>
  Result.gen(function* () {
    if (row.plainTextOutcome.type === "item_build_failed") {
      return Result.ok(row);
    }
    const parsed = v.safeParse(exposedArchive, row.metadata["italianArchive"]);
    if (!parsed.success || row.fulltext === undefined) {
      return Result.err(invalid("Missing Italian text projection"));
    }
    const { massime, ...archive } = parsed.output;
    const records = massime.map(({ testo, ...item }, position) => ({
      ...item,
      testo,
      position,
      ...italianProvisionCitations(testo.text ?? ""),
    }));
    const massimaCitationCount = records.reduce(
      (sum, item) => sum + item.provisionCitations.length,
      0,
    );
    if (massimaCitationCount > MAX_MASSIMA_CITATIONS) {
      return Result.err(
        invalid("Italian headnote citation count exceeds the archive limit"),
      );
    }
    const { linkedMassime } = yield* toPlainTextMetadataObject({
      linkedMassime: records,
    });
    if (!Array.isArray(linkedMassime)) {
      return Result.err(invalid("Missing Italian headnotes"));
    }
    const metadata = yield* toPlainTextMetadataObject(
      {
        ...row.metadata,
        italianArchive: {
          ...archive,
          decision: {
            ...archive.decision,
            ...italianProvisionCitations(row.fulltext),
          },
          massimaCitationCount,
        },
      },
      SCHEMA,
    );
    return Result.ok({
      ...row,
      metadata,
      linkedMassime,
    } satisfies IngestionResult);
  });

const CORRECTION_VERB_RE = /\b(?:dispone|ordina)\b/iu;
const CORRECTION_ACTION_RE =
  /(?:\berror[ei]\s+material[ei]\b|\bomission[ei]\s+material[ei]\b|\bla\s+correzione\b|\bsian?o?\s+corrett[ioae]\b|\bin\s+sostituzione\s+delle\s+parole\b|\bsia\s+cos[ìi]\s+sostituit[oa]\b)/iu;
const isGrantedCorrection = (holdingText: string): boolean => {
  const clean = stripQuotedText(holdingText);
  return (
    !/\b(?:dispone|ordina)\s+(?:il rinvio|la sospensione)\b/iu.test(clean) &&
    CORRECTION_VERB_RE.test(clean) &&
    CORRECTION_ACTION_RE.test(clean)
  );
};
const stripQuotedText = (text: string): string => {
  let out = "";
  let guillemet = 0;
  let curly = 0;
  let straight = false;
  for (const char of text) {
    if (char === "«") {
      guillemet++;
      continue;
    }
    if (char === "»") {
      guillemet = Math.max(0, guillemet - 1);
      continue;
    }
    if (char === "“") {
      curly++;
      continue;
    }
    if (char === "”") {
      curly = Math.max(0, curly - 1);
      continue;
    }
    if (char === '"') {
      straight = !straight;
      continue;
    }
    if (guillemet === 0 && curly === 0 && !straight) {
      out += char;
    }
  }
  return out;
};

const extractMainHoldingText = (
  structuredBlocks: readonly ItalianStructuredBlock[],
): string => {
  const lines: string[] = [];
  for (const block of structuredBlocks) {
    if (
      block.kind === "heading" &&
      /^Allegato\s*[:.;]?$/iu.test(block.text.trim())
    ) {
      break;
    }
    if (
      block.kind === "paragraph" &&
      block.role === undefined &&
      /^Allegato(?:\b|Ordinanza\b)/iu.test(block.text.trim())
    ) {
      break;
    }
    if (block.kind === "paragraph" && block.role === "holding") {
      lines.push(block.text);
    }
  }
  return lines.join("\n");
};

// Read the object of the operative verb. A later reference to another
// judgment or the title of the law under review is not an additional result.
const DECLARATIONS = [
  [
    "illegittimità costituzionale",
    /^(?:l'|la )?illegittimit[àa]'? (?:costituzionale|del)/u,
  ],
  [
    "manifestamente infondata",
    /^(?:manifestamente (?:non fondat[ae]|infondat[ae])|(?:la )?manifesta (?:la )?infondatezza)\b/u,
  ],
  ["non fondata", /^(?:non fondat[ae]|infondat[ae])\b/u],
  [
    "manifestamente inammissibile",
    /^(?:la )?manifesta(?:mente)? inammissibil/u,
  ],
  ["inammissibile", /^(?:l'|la )?inammissibil/u],
  [
    "cessata la materia del contendere",
    /^(?:cessata la materia|(?:la )?cessazione della materia) del contendere/u,
  ],
  [
    "estinzione",
    /^(?:estint[oaie]|(?:l')?estinzione) (?:del|il|i |la |le |dei |lo )/u,
  ],
  ["improcedibile", /^(?:l')?improcedibil/u],
  ["improponibile", /^(?:l')?improponibil/u],
  [
    "non spetta",
    /^(?:che non spett(?:a|ano|ava|avano)|non spettare|l'incompetenza)\b/u,
  ],
  ["spetta", /^(?:che spett(?:a|ano|ava|avano)|spettare|la competenza)\b/u],
  ["ammissibile", /^ammissibil[ei]\b/u],
] as const;

const operativeObject = (text: string) => {
  const clean = text
    .replace(/^:\s*/u, "")
    .replace(
      /^[,:]?\s*(?:altresì|inoltre|pertanto|in via consequenziale|d'ufficio)\s*,?\s*/u,
      "",
    )
    .replace(
      /^[-,]?\s*(?:in applicazione|ai sensi) dell'art\.? 27 [^;]{0,100}?87\s*[-,]?\s*/u,
      "",
    )
    .replace(/^che, [^,;]{1,140}, (non )?spetta/u, "che $1spetta")
    .trim();
  if (
    /^[^;]{0,60}\beccezion[ei]\b/u.test(clean) ||
    /^(?:inammissibil[ei]|infondat[ae]) (?:gli interventi|l'intervento)/u.test(
      clean,
    )
  ) {
    return undefined;
  }
  if (
    /^(?:il procedimento|il processo) (?:iscritto [^;]{1,100} )?estinto\b/u.test(
      clean,
    )
  ) {
    return "estinzione";
  }
  return DECLARATIONS.find(([, pattern]) => pattern.test(clean))?.[0];
};

const extractItalianOutcome = (holdingText: string): string | undefined => {
  const clean = stripQuotedText(holdingText)
    .toLowerCase()
    .replaceAll("’", "'")
    .replace(/\s+/gu, " ")
    .trim();
  const outcomes = new Set<string>();
  const heads =
    /\b(dichiara|ordina|dispone|annulla|restituisce|respinge|rigetta)\b/gu;
  let sharedDeclaration = false;
  for (const clause of clean.split(
    /;\s*|(?:\. | e )(?=(?:\d+[).] |[a-z]\) )?(?:dichiara|ordina|dispone|annulla|restituisce|respinge|rigetta)\b)/u,
  )) {
    heads.lastIndex = 0;
    const match = heads.exec(clause);
    const prefix = clause.slice(0, match?.index).trim();
    if (sharedDeclaration && /^(?:\d+|[a-z])\) /u.test(prefix)) {
      const result = operativeObject(prefix.replace(/^[^)]*\) /u, ""));
      if (result) {
        outcomes.add(result);
      }
    }
    // Only the main verb of an operative clause supplies an outcome.
    if (
      match &&
      !/\b(?:cui|che|quando|se|quale|giudice|disposizione|legge) (?:non )?$/u.test(
        clause.slice(0, match.index),
      )
    ) {
      const verb = match[1];
      let object = clause.slice(heads.lastIndex).trim();
      sharedDeclaration =
        verb === "dichiara" && /^:?\s*(?:\d+|[a-z])\) /u.test(object);
      if (sharedDeclaration) {
        object = object.replace(/^[^)]*\) /u, "");
      }
      if (verb === "dichiara") {
        const result = operativeObject(object);
        if (result) {
          outcomes.add(result);
        }
        if (
          (result === "spetta" || result === "non spetta") &&
          /\be (?:per l'effetto |conseguentemente )?annulla\b/u.test(object)
        ) {
          outcomes.add("annullamento");
        }
      } else if (verb === "annulla") {
        outcomes.add("annullamento");
      } else if (verb === "respinge" || verb === "rigetta") {
        if (
          /^(?:, pertanto, in riferimento [^;]{1,100}, )?(?:il ricorso|i ricorsi|la domanda)\b/u.test(
            object,
          )
        ) {
          outcomes.add("rigetto");
        }
      } else if (
        (verb === "restituisce" && /^gli atti\b/u.test(object)) ||
        /^(?:la restituzione (?:degli atti|a[^;]{0,140} degli atti)|che gli atti siano restituiti)\b/u.test(
          object,
        )
      ) {
        outcomes.add("restituzione degli atti");
      } else if (
        !/^(?:il rinvio|la sospensione)\b/u.test(object) &&
        isGrantedCorrection(clause)
      ) {
        outcomes.add("correzione di errore materiale");
      }
    }
  }
  return outcomes.size ? [...outcomes].join("; ") : undefined;
};

const buildItalianAstBlocks = (
  structuredBlocks: readonly ItalianStructuredBlock[],
) => {
  const usedAnchors = new Set<string>();
  const uniqueAnchor = (base: string) => {
    let candidate = base;
    let suffix = 2;
    while (usedAnchors.has(candidate)) {
      candidate = `${base}-${suffix}`;
      suffix++;
    }
    usedAnchors.add(candidate);
    return candidate;
  };
  const pointBaseFor = (block: ItalianStructuredBlock): string | null =>
    block.kind === "paragraph" &&
    block.pointNumber !== undefined &&
    (block.role === "history" || block.role === "argumentation")
      ? `${block.role === "history" ? "fatto" : "diritto"}-punto-${block.pointNumber}`
      : null;

  return structuredBlocks.map((block, index) => {
    if (block.kind === "heading") {
      return {
        id: `b${index + 1}`,
        anchorId: uniqueAnchor(
          positionalBlockAnchor({
            kind: "h",
            ordinal: index + 1,
          }),
        ),
        type: "heading" as const,
        level: block.level,
        role: block.role,
        inlines: [{ type: "text" as const, text: block.text }],
        plainText: block.text,
      };
    }
    const pointBase = pointBaseFor(block);
    let anchorBase: string;
    if (pointBase === null) {
      anchorBase = positionalBlockAnchor({
        kind: "p",
        ordinal: index + 1,
      });
    } else if (block.printedOccurrence !== undefined) {
      anchorBase = `${pointBase}-dup-${block.printedOccurrence}`;
    } else {
      anchorBase = pointBase;
    }
    return {
      id: `b${index + 1}`,
      anchorId: uniqueAnchor(anchorBase),
      type: "paragraph" as const,
      ...(block.role === undefined ? {} : { role: block.role }),
      ...(block.listDepth === undefined ? {} : { listDepth: block.listDepth }),
      inlines: [{ type: "text" as const, text: block.text }],
      plainText: block.text,
    };
  });
};

export const buildItalianDecision = (payload: ItalianPayload) =>
  Result.gen(function* () {
    const { period, asOf, archiveYear, decisionXml, massimeXml, retrieval } =
      payload;
    const records = yield* parseItalianDecisions(decisionXml);
    const decision = records.at(0);
    if (
      !decision ||
      records.length !== 1 ||
      !parsePlainDate(asOf) ||
      periodFor(
        archiveYear ??
          parseIntegerToken(decision.year).unwrap(
            "The parsed decision year has four digits",
          ),
      ) !== period
    ) {
      return Result.err(
        invalid("Expected one decision in its publication period"),
      );
    }
    const {
      headers,
      records: massime,
      emptyGroupCount,
    } = massimeXml === ""
      ? { headers: [], records: [], emptyGroupCount: 0 }
      : yield* parseItalianMassime(massimeXml);
    if (
      headers.some(({ fields }) => fields.decisionId !== decision.decisionId)
    ) {
      return Result.err(invalid("Unmatched massima"));
    }
    const { decisionId, year, number, type } = decision;
    const decisionType = ITALIAN_DECISION_TYPES[type];
    const caseNumber = `${type} ${number}/${year}`;
    const printedDate = decision.data_decisione;
    const date =
      printedDate.status === "present"
        ? parsePlainDate(
            printedDate.text.trim().split("/").toReversed().join("-"),
          )
        : null;
    if (printedDate.status === "present" && !date) {
      return Result.err(invalid("Invalid decision date"));
    }
    const decisionDate = date?.toString();
    const ecli =
      decision.ecli.status === "verified" ? decision.ecli.value : undefined;
    const sourceUrl = italianArchiveUrl(period, "Pronunce");
    const sourceRaw = encodeSourceRawEnvelope({
      document: JSON.stringify({
        decisionId,
        period,
        asOf,
        ...(archiveYear === undefined ? {} : { archiveYear }),
        decisionXml,
        massimeXml,
      }),
    });
    const { paragraphs } = decision;
    if (!paragraphs.length) {
      return Result.err(invalid("Empty decision"));
    }
    const outcome = extractItalianOutcome(
      extractMainHoldingText(decision.structuredBlocks),
    );
    const court = SOURCE.attribution;
    const source = {
      ...SOURCE,
      censusAsOf: asOf,
      retrieval,
      pronunceCensusMatch: censusMatch(payload),
      sourceUri: toMetadataUrl(sourceUrl, "constructed"),
      publisherUrl: toMetadataUrl(SOURCE.publisherUrl, "constructed"),
      licenceUrl: toMetadataUrl(SOURCE.licenceUrl, "constructed"),
    };
    const result: IngestionResult = plainTextIngestionResult(
      {
        sourceDocumentId: decisionId,
        caseNumber,
        caseNumberType: DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER,
        court,
        country: SOURCE.country,
        language: SOURCE.language,
        decisionDate,
        decisionType,
        ecli,
        fulltext: decision.fullText,
        sourceUrl,
        metadata: checkedDecisionMetadata(
          {
            sourceAttribution: CREDIT,
            ...(outcome === undefined ? {} : { outcome }),
            italianArchive: {
              source,
              decision: {
                year,
                number,
                type,
                decisionId,
                ...(archiveYear === undefined
                  ? {}
                  : {
                      archiveYear,
                      filedOutOfYear: String(archiveYear) !== year,
                    }),
                printedDate,
                data_deposito: decision.data_deposito,
                presidente: decision.presidente,
                relatore_pronuncia: decision.relatore_pronuncia,
                redattore_pronuncia: decision.redattore_pronuncia,
                ecli: decision.ecli,
                missing: decision.missing,
                sections: decision.sections,
              },
              massimaHeaders: headers.map(({ fields }) => fields),
              headnotesAvailability: {
                status: massime.length
                  ? ITALIAN_HEADNOTES_STATE.PRESENT
                  : ITALIAN_HEADNOTES_STATE.PUBLISHER_STATES_NONE,
                count: massime.length,
                emptyGroups: emptyGroupCount,
              },
              massime: massime.map((item) => ({
                massimaId: item.massimaId,
                headerIndex: item.headerIndex,
                titolo: item.titolo,
                testo: item.testo,
                originalTextBase64:
                  item.testo.status === "absent"
                    ? undefined
                    : new TextEncoder().encode(item.testo.text).toBase64(),
                parametri: referenceMetadata(item.parametri),
                norme: referenceMetadata(item.norme),
              })),
            },
            sourceUrlStatus: "published",
            documentUrlStatus: "not-published-by-source",
            ecliAvailability: { status: ecli ? "published" : "not_stated" },
            decisionDateAvailability: {
              status: decisionDate ? "published" : "not-published-by-source",
            },
            decisionTypeAvailability: { status: "published" },
          },
          SCHEMA,
        ),
        textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
        sourceRaw,
        sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
        rawHash: sourceFingerprint({ sourceRaw }),
        parserVersion: PARSER_VERSIONS[ADAPTER_KEYS.IT_CONSTITUTIONAL],
        documentAst: {
          version: 1,
          source: {
            system: "dati.cortecostituzionale.it",
            documentId: decisionId,
            webUrl: sourceUrl,
            printUrl: "",
          },
          metadata: {
            caseNumber,
            court,
            ecli: ecli ?? null,
            decisionDate: decisionDate ?? null,
            decisionType,
            keywords: [],
            statutes: [],
          },
          blocks: buildItalianAstBlocks(decision.structuredBlocks),
        },
      },
      SCHEMA,
    );
    return withProvisionSpans(result);
  });

const readArchiveBytes = async (url: string, signal?: AbortSignal) => {
  const context = { adapterKey: KEY, cursor: null };
  const target = restrictOutboundUrl({
    rawUrl: url,
    hostPolicy: { type: "exact-origin", origins: [HOME] },
    pathPrefixes: ["/opendata/distribuzione/"],
  });
  if (!target) {
    return Result.err(
      adapterCatch(KEY, null)(invalid("Invalid archive origin")),
    );
  }
  // Keep the transport's typed cycle stop across the archive generators.
  const request = await Result.tryPromise({
    try: async () =>
      await readPublisher(target, {
        adapterKey: KEY,
        fetchStage: "listing",
        refusalScope: "source",
        refusalMode: "stop-refusal",
        timeoutMs: 120_000,
        redirect: "error",
        signal,
        headers: { "User-Agent": INGESTION_USER_AGENT },
      }),
    catch: adapterCatch(KEY, null),
  });
  if (request.isErr()) {
    return Result.err(request.error);
  }
  const response = request.value;
  const body =
    response.type === "present"
      ? await readPageResponseBytes(response.value, signal)
      : response;
  if (body.type !== "present") {
    return Result.err(
      unreadPublisherError({
        ...context,
        message: "Could not read constitutional archive",
        outcome: body,
      }),
    );
  }
  const checked = readPublisherBytesPage({
    ...context,
    ...body.value,
    inspect: (bytes) =>
      ZipArchive.readDirectory(bytes, {
        limits: { maxEntries: 100, maxTotalBytes: 96 * MiB },
      }).isErr()
        ? Result.err({
            type: "expected-content-missing",
            message: "Expected a period ZIP archive",
          } as const)
        : Result.ok(bytes),
    isEmpty: () => false,
  });
  const settled = await settleCheckedPublisherPage(checked, context, signal);
  if (settled.isErr()) {
    return Result.err(settled.error);
  }
  const modifiedAt = italianArchiveModifiedAt(
    body.value.headers.get("last-modified"),
  );
  if (modifiedAt === undefined) {
    return Result.err(
      adapterCatch(
        KEY,
        null,
      )(invalid("Missing or invalid archive Last-Modified")),
    );
  }
  return Result.ok({ bytes: settled.value, modifiedAt });
};

const loadPeriod = async (period: Period, signal?: AbortSignal) =>
  await Result.gen(async function* () {
    const pronunce = yield* Result.await(
      readArchiveBytes(italianArchiveUrl(period, "Pronunce"), signal),
    );
    const massime = yield* Result.await(
      readArchiveBytes(italianArchiveUrl(period, "Massime"), signal),
    );
    const archive = yield* openItalianArchive({
      period,
      asOf: INVENTORY.asOf,
      pronunce: pronunce.bytes,
      massime: massime.bytes,
    });
    return Result.ok({
      period,
      archive,
      retrieval: {
        retrievedAt: Temporal.Now.instant().toString(),
        modifiedAt: {
          pronunce: pronunce.modifiedAt,
          massime: massime.modifiedAt,
        },
        pronunceSha256: sha256Hex(pronunce.bytes),
        massimeSha256: sha256Hex(massime.bytes),
      },
    });
  });

type LoadedPeriod = Extract<
  Awaited<ReturnType<typeof loadPeriod>>,
  { status: "ok" }
>["value"];
type AnnualSnapshot = Extract<
  Awaited<ReturnType<LoadedPeriod["archive"]["read"]>>,
  { status: "ok" }
>["value"];
type ListedDecision = ItalianPayload & { decisionId: string };
type AnnualListing = {
  year: number;
  nextYear: number | null;
  revision: string;
  pronunceSha256: string;
  massimeSha256: string;
  rows: ListedDecision[];
};
// Acquisition time and period-wide digests describe the observation, not
// a decision revision. Re-fetching an identical year must resume its cursor.
const recordRevision = ({ decisionXml, massimeXml }: ItalianPayload) => ({
  decisionXml,
  massimeXml,
});
const PAGE_SIZE = 20;

const crossYearDigest = (decisionXml: string, massimeXml: string) =>
  sha256Hex(JSON.stringify({ decisionXml, massimeXml }));

const reportCrossYearDuplicateDiff = ({
  decisionId,
  archiveYear,
  ownYear,
  ownDecisionXml,
  ownMassimeXml,
  decisionXml,
  massimeXml,
}: {
  decisionId: string;
  archiveYear: number;
  ownYear: number;
  ownDecisionXml: string;
  ownMassimeXml: string;
  decisionXml: string;
  massimeXml: string;
}) => {
  const decisionXmlDiffers = ownDecisionXml !== decisionXml;
  const massimeXmlDiffers = ownMassimeXml !== massimeXml;
  if (decisionXmlDiffers || massimeXmlDiffers) {
    getIngestionDiagnosticsSink().warn(CROSS_YEAR_DUPLICATE_DIFFERS_EVENT, {
      source: KEY,
      decisionId,
      archiveYear,
      ownYear,
      decisionXmlDiffers,
      massimeXmlDiffers,
      ownDigest: crossYearDigest(ownDecisionXml, ownMassimeXml),
      misfiledDigest: crossYearDigest(decisionXml, massimeXml),
    });
  }
};

type CachedPeriod = { loaded: LoadedPeriod; expires: number };
type CachedSnapshot = { year: number; snapshot: AnnualSnapshot };

const ARCHIVE_PERIOD_RESTARTED_EVENT =
  "case_law.ingestion.archive_period_restarted";

const emitAnnualArchiveSummary = ({
  year,
  snapshot,
  rows,
  leftToOwnYear,
  retrieval,
  cachedPeriods,
  cachedSnapshots,
}: {
  year: number;
  snapshot: AnnualSnapshot;
  rows: readonly ListedDecision[];
  leftToOwnYear: number;
  retrieval: LoadedPeriod["retrieval"];
  cachedPeriods: number;
  cachedSnapshots: number;
}) => {
  const takenIds = new Set(rows.map((row) => row.decisionId));
  const headnoteCount = snapshot.massime.filter((note) => {
    const header = snapshot.massimaHeaders[note.headerIndex];
    return header !== undefined && takenIds.has(header.decisionId);
  }).length;
  const hyphenatedLineBreaks = snapshot.decisions.reduce(
    (sum, decision) => sum + decision.hyphenatedLineBreaks,
    0,
  );
  const joinedSentenceEndBreaks = snapshot.decisions.reduce(
    (sum, decision) => sum + decision.joinedSentenceEndBreaks,
    0,
  );
  getIngestionDiagnosticsSink().info(ANNUAL_ARCHIVE_SUMMARY_EVENT, {
    source: KEY,
    year,
    fileEntries: snapshot.decisions.length,
    takenHere: rows.length,
    headnoteCount,
    leftToOwnYear,
    emptyHeadnoteGroups: snapshot.emptyMassimeGroupCount,
    hyphenatedLineBreaks,
    joinedSentenceEndBreaks,
    pronunceSha256: retrieval.pronunceSha256,
    massimeSha256: retrieval.massimeSha256,
    cachedPeriods,
    cachedSnapshots,
  });
};

// Keep at most the current period/year and one foreign period/year needed for a
// cross-year lookup; evict expired periods on every read.
const archiveReader = () => {
  let currentPeriod: CachedPeriod | undefined;
  let foreignPeriod: CachedPeriod | undefined;
  let currentSnapshot: CachedSnapshot | undefined;
  let foreignSnapshot: CachedSnapshot | undefined;
  let annual: AnnualListing | undefined;

  const evictExpired = (now: number) => {
    if (currentPeriod && now >= currentPeriod.expires) {
      const expired = currentPeriod.loaded.period;
      currentPeriod = undefined;
      if (currentSnapshot && periodFor(currentSnapshot.year) === expired) {
        currentSnapshot = undefined;
      }
      if (annual && periodFor(annual.year) === expired) {
        annual = undefined;
      }
    }
    if (foreignPeriod && now >= foreignPeriod.expires) {
      const expired = foreignPeriod.loaded.period;
      foreignPeriod = undefined;
      if (foreignSnapshot && periodFor(foreignSnapshot.year) === expired) {
        foreignSnapshot = undefined;
      }
    }
  };

  const getPeriod = async (
    period: Period,
    slot: "current" | "foreign",
    signal?: AbortSignal,
  ) =>
    await Result.gen(async function* () {
      const now = Temporal.Now.instant().epochMilliseconds;
      evictExpired(now);
      if (currentPeriod?.loaded.period === period) {
        return Result.ok({ loaded: currentPeriod.loaded, fetched: false });
      }
      if (foreignPeriod?.loaded.period === period) {
        if (slot === "current") {
          currentPeriod = foreignPeriod;
          foreignPeriod = undefined;
          if (foreignSnapshot && periodFor(foreignSnapshot.year) === period) {
            currentSnapshot = foreignSnapshot;
            foreignSnapshot = undefined;
          }
          return Result.ok({ loaded: currentPeriod.loaded, fetched: false });
        }
        return Result.ok({ loaded: foreignPeriod.loaded, fetched: false });
      }
      const loaded = yield* Result.await(loadPeriod(period, signal));
      const entry: CachedPeriod = { loaded, expires: now + 30 * 60_000 };
      if (slot === "current") {
        currentPeriod = entry;
        currentSnapshot = undefined;
        annual = undefined;
      } else {
        foreignPeriod = entry;
        foreignSnapshot = undefined;
      }
      return Result.ok({ loaded, fetched: true });
    });

  const readSnapshot = async (
    year: number,
    slot: "current" | "foreign",
    signal?: AbortSignal,
  ) =>
    await Result.gen(async function* () {
      const { loaded, fetched } = yield* Result.await(
        getPeriod(periodFor(year), slot, signal),
      );
      if (slot === "current" && currentSnapshot?.year === year) {
        return Result.ok({
          loaded,
          snapshot: currentSnapshot.snapshot,
          fetched,
        });
      }
      if (slot === "foreign" && foreignSnapshot?.year === year) {
        return Result.ok({
          loaded,
          snapshot: foreignSnapshot.snapshot,
          fetched,
        });
      }
      const snapshot = yield* Result.await(loaded.archive.read(year));
      if (
        snapshot.massimaHeaders.some((header) => header.link !== "verified") ||
        snapshot.massime.some((note) => note.link !== "verified")
      ) {
        return Result.err(invalid("Unresolved massima parent"));
      }
      if (slot === "current") {
        currentSnapshot = { year, snapshot };
      } else {
        foreignSnapshot = { year, snapshot };
      }
      return Result.ok({ loaded, snapshot, fetched });
    });

  return async (year: number, signal?: AbortSignal) =>
    await Result.gen(async function* () {
      const period = periodFor(year);
      const primary = yield* Result.await(
        readSnapshot(year, "current", signal),
      );
      if (annual?.year === year && !primary.fetched) {
        return Result.ok({
          ...annual,
          publisherRequest: PUBLISHER_REQUEST.NONE,
        });
      }
      const { loaded, snapshot } = primary;
      let anyFetched = primary.fetched;
      let leftToOwnYear = 0;
      const rows: ListedDecision[] = [];

      for (const decision of snapshot.decisions) {
        const decisionXml = `<elenco_pronunce>${decision.sourceXml}</elenco_pronunce>`;
        if (decision.year !== String(year)) {
          const ownYear = parseIntegerToken(decision.year).unwrap(
            "The parsed decision year has four digits",
          );
          const own = yield* Result.await(
            readSnapshot(ownYear, "foreign", signal),
          );
          anyFetched = anyFetched || own.fetched;
          const ownCopy = own.snapshot.decisions.find(
            (candidate) => candidate.decisionId === decision.decisionId,
          );
          if (ownCopy) {
            leftToOwnYear++;
            reportCrossYearDuplicateDiff({
              decisionId: decision.decisionId,
              archiveYear: year,
              ownYear,
              ownDecisionXml: `<elenco_pronunce>${ownCopy.sourceXml}</elenco_pronunce>`,
              ownMassimeXml: ownCopy.massimeXml,
              decisionXml,
              massimeXml: decision.massimeXml,
            });
            continue;
          }
        }
        rows.push({
          period,
          asOf: snapshot.asOf,
          archiveYear: year,
          retrieval: loaded.retrieval,
          decisionId: decision.decisionId,
          decisionXml,
          massimeXml: decision.massimeXml,
        });
      }

      emitAnnualArchiveSummary({
        year,
        snapshot,
        rows,
        leftToOwnYear,
        retrieval: loaded.retrieval,
        cachedPeriods: (currentPeriod ? 1 : 0) + (foreignPeriod ? 1 : 0),
        cachedSnapshots: (currentSnapshot ? 1 : 0) + (foreignSnapshot ? 1 : 0),
      });

      const revision = sha256Hex(
        rows
          .map((row) => sha256Hex(JSON.stringify(recordRevision(row))))
          .join(""),
      );
      annual = {
        year,
        revision,
        pronunceSha256: loaded.retrieval.pronunceSha256,
        massimeSha256: loaded.retrieval.massimeSha256,
        rows,
        nextYear:
          PERIODS[period].last === null && year === loaded.archive.years.at(-1)
            ? null
            : year + 1,
      };
      return Result.ok({
        ...annual,
        publisherRequest: anyFetched
          ? PUBLISHER_REQUEST.ANSWERED
          : PUBLISHER_REQUEST.NONE,
      });
    });
};

const readAnnualSnapshot = async ({
  year,
  signal,
  cursor,
}: {
  year: number;
  signal?: AbortSignal | undefined;
  cursor: string | null;
}) => {
  const failure = adapterCatch(KEY, cursor);
  if (!Number.isSafeInteger(year) || year < FIRST_YEAR || year > 9999) {
    return Result.err(failure(invalid("Invalid annual position")));
  }
  readAnnual ??= archiveReader();
  const reader = readAnnual;
  const read = await Result.tryPromise({
    try: async () => await reader(year, signal),
    catch: failure,
  });
  if (read.isErr()) {
    return Result.err(read.error);
  }
  if (read.value.isErr()) {
    return Result.err(failure(read.value.error));
  }
  return Result.ok(read.value.value);
};

const pageFor = async ({
  year,
  page,
  signal,
  cursor,
}: {
  year: number;
  page: number;
  signal?: AbortSignal | undefined;
  cursor: string | null;
}) => {
  const failure = adapterCatch(KEY, cursor);
  if (!Number.isSafeInteger(page) || page < 0) {
    return Result.err(failure(invalid("Invalid annual position")));
  }
  const read = await readAnnualSnapshot({ year, cursor, signal });
  if (read.isErr()) {
    return Result.err(read.error);
  }
  const current = read.value;
  const totalPages = Math.ceil(current.rows.length / PAGE_SIZE);
  if (page >= totalPages) {
    return Result.err(
      failure(invalid("Annual snapshot changed or page outside inventory")),
    );
  }
  return Result.ok({
    rows: current.rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE),
    totalPages,
    nextYear: current.nextYear,
    publisherCount: current.rows.length,
    revision: current.revision,
    pronunceSha256: current.pronunceSha256,
    massimeSha256: current.massimeSha256,
    publisherRequest: current.publisherRequest,
  });
};

type ParsedCursor = {
  year: number;
  page: number;
  revision: string | undefined;
  pronunceSha256: string | undefined;
  massimeSha256: string | undefined;
};

const parseItalianCursor = (cursor: string | null): ParsedCursor | null => {
  if (cursor === null) {
    return {
      year: FIRST_YEAR,
      page: 0,
      revision: undefined,
      pronunceSha256: undefined,
      massimeSha256: undefined,
    };
  }
  // Formats:
  //   year:0                                               (period start / legacy)
  //   year:page:revision                                   (legacy without digests)
  //   year:page:revisionOrEmpty:pronunceSha256:massimeSha256
  const match =
    /^(\d{4}):(\d+)(?::([a-f0-9]{64}|)(?::([a-f0-9]{64}):([a-f0-9]{64}))?)?$/u.exec(
      cursor,
    );
  const parsedPage = parseIntegerToken(match?.[2], { min: 0 });
  if (!match || parsedPage.isErr()) {
    return null;
  }
  const revision = match[3] || undefined;
  if (parsedPage.value > 0 && revision === undefined) {
    return null;
  }
  return {
    year: parseIntegerToken(match[1]).unwrap(
      "The cursor grammar captures a four-digit year",
    ),
    page: parsedPage.value,
    revision,
    pronunceSha256: match[4],
    massimeSha256: match[5],
  };
};

const formatNextCursor = ({
  year,
  page,
  totalPages,
  nextYear,
  revision,
  pronunceSha256,
  massimeSha256,
}: {
  year: number;
  page: number;
  totalPages: number;
  nextYear: number | null;
  revision: string;
  pronunceSha256: string;
  massimeSha256: string;
}): string | null => {
  if (page + 1 < totalPages) {
    return `${year}:${page + 1}:${revision}:${pronunceSha256}:${massimeSha256}`;
  }
  if (nextYear === null) {
    return null;
  }
  return periodFor(nextYear) === periodFor(year)
    ? `${nextYear}:0::${pronunceSha256}:${massimeSha256}`
    : `${nextYear}:0`;
};

let readAnnual: ReturnType<typeof archiveReader> | undefined;

export const resetItalianArchiveForTests = (): void => {
  if (!isLocalTestRun()) {
    panic("Resetting the Italian archive requires a local test run");
  }
  readAnnual = undefined;
};

const fetchPage = async (
  cursor: string | null,
  _config: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Result<SyncPage, AdapterFetchError>> => {
  if (cursor === null) {
    readAnnual = archiveReader();
  }
  const parsed = parseItalianCursor(cursor);
  if (parsed === null) {
    return Result.err(
      adapterCatch(KEY, cursor)(invalid("Invalid archive cursor")),
    );
  }
  const period = periodFor(parsed.year);
  const periodFirst = PERIODS[period].first;
  const legacyMidPeriod =
    cursor !== null &&
    parsed.pronunceSha256 === undefined &&
    (parsed.year > periodFirst || parsed.page > 0);

  let targetYear = legacyMidPeriod ? periodFirst : parsed.year;
  let targetPage = legacyMidPeriod ? 0 : parsed.page;
  const targetRevision = legacyMidPeriod ? undefined : parsed.revision;

  const initialRead = await readAnnualSnapshot({
    year: targetYear,
    cursor,
    signal,
  });
  // A failed read (e.g. HTTP 503 or timeout) is never a changed archive:
  // surface the error so the stored cursor stays and the next run resumes here.
  if (initialRead.isErr()) {
    return Result.err(initialRead.error);
  }

  let current = initialRead.value;
  const digestsDiffer =
    parsed.pronunceSha256 !== undefined &&
    parsed.massimeSha256 !== undefined &&
    (parsed.pronunceSha256 !== current.pronunceSha256 ||
      parsed.massimeSha256 !== current.massimeSha256);
  const revisionDiffers =
    targetRevision !== undefined && targetRevision !== current.revision;

  if (digestsDiffer || revisionDiffers) {
    getIngestionDiagnosticsSink().warn(ARCHIVE_PERIOD_RESTARTED_EVENT, {
      source: KEY,
      period,
      reason: digestsDiffer
        ? "period_digests_changed"
        : "annual_revision_changed",
      cursorYear: parsed.year,
      restartYear: periodFirst,
      previousPronunceSha256: parsed.pronunceSha256,
      previousMassimeSha256: parsed.massimeSha256,
      pronunceSha256: current.pronunceSha256,
      massimeSha256: current.massimeSha256,
    });
    if (targetYear !== periodFirst) {
      const restartedRead = await readAnnualSnapshot({
        year: periodFirst,
        cursor,
        signal,
      });
      if (restartedRead.isErr()) {
        return Result.err(restartedRead.error);
      }
      current = restartedRead.value;
    }
    targetYear = periodFirst;
    targetPage = 0;
  } else if (legacyMidPeriod) {
    getIngestionDiagnosticsSink().warn(ARCHIVE_PERIOD_RESTARTED_EVENT, {
      source: KEY,
      period,
      reason: "cursor_missing_digests",
      cursorYear: parsed.year,
      restartYear: periodFirst,
      pronunceSha256: current.pronunceSha256,
      massimeSha256: current.massimeSha256,
    });
  }

  const totalPages = Math.ceil(current.rows.length / PAGE_SIZE);
  if (targetPage >= totalPages) {
    return Result.err(
      adapterCatch(
        KEY,
        cursor,
      )(invalid("Annual snapshot changed or page outside inventory")),
    );
  }

  const rows = current.rows.slice(
    targetPage * PAGE_SIZE,
    (targetPage + 1) * PAGE_SIZE,
  );
  const { revision, pronunceSha256, massimeSha256 } = current;
  const decisions = [];
  for (const row of rows) {
    const built = buildItalianDecision(row);
    if (built.isErr()) {
      return Result.err(adapterCatch(KEY, cursor)(built.error));
    }
    decisions.push(built.value);
  }
  return Result.ok({
    decisions,
    publisherRequest: current.publisherRequest,
    sourceUrl: italianArchiveUrl(periodFor(targetYear), "Pronunce"),
    nextCursor: formatNextCursor({
      year: targetYear,
      page: targetPage,
      totalPages,
      nextYear: current.nextYear,
      revision,
      pronunceSha256,
      massimeSha256,
    }),
  });
};

const rawTarget = (part: string) =>
  ({
    disposition: "stored",
    target: {
      type: "raw",
      part: "document",
      path: [part],
      reason:
        "Preserve the complete XML fragment including mixed text and empty fields.",
    },
  }) as const;

export const itConstitutionalAdapter = defineSourceAdapter({
  key: KEY,
  language: SOURCE.language,
  documentStage: "inline",
  minRequestIntervalMs: publisherRequestIntervalMs(KEY),
  // Largest archive pair (2001_oggi: 55.1 MiB Pronunce + 11.2 MiB Massime) streams and parses all 26 years in ~41 s (~2 s for a single cold year), well within 300 s page / 600 s cycle budgets.
  pageTimeoutMs: 300_000,
  sourceSurfaces: { surfaces: { document: storedSourceSurface("document") } },
  sourceFields: {
    status: "declared",
    fields: {
      decisionXml: rawTarget("decisionXml"),
      massimeXml: rawTarget("massimeXml"),
    },
    listSourceFields: (parts) => {
      const raw = parts["document"];
      if (!raw) {
        return [];
      }
      const parsed = readInventory(raw);
      if (parsed.isErr()) {
        return panic(parsed.error.message);
      }
      const fields = parsed.value;
      return fields.massimeXml
        ? ["decisionXml", "massimeXml"]
        : ["decisionXml"];
    },
  },
  fetchPage,
  getTotalCount: async () =>
    await Promise.resolve({ type: "no-count-endpoint" } as const),
  reparseStoredRaw: (stored) => {
    const read = readStoredRawListing({
      stored,
      part: "document",
      identityOf: (row) =>
        typeof row["decisionId"] === "string" ? row["decisionId"] : undefined,
    });
    if (read.type === "rejected") {
      return read;
    }
    const parsed = v.safeParse(payloadSchema, read.listing);
    if (!parsed.success) {
      return {
        type: "rejected",
        rejection: STORED_RAW_REPARSE_REJECTION.RAW_FIDELITY_LOST,
        detail: "Incomplete Italian archive envelope",
      };
    }
    // Keep acquisition evidence outside the raw fingerprint. A replay
    // must use the recorded observation, never its own clock.
    const provenance = v.safeParse(storedProvenance, stored.metadata);
    if (!provenance.success) {
      return {
        type: "rejected",
        rejection: STORED_RAW_REPARSE_REJECTION.INCOMPLETE_METADATA,
        detail: "Invalid Italian archive provenance",
      };
    }
    const result = buildItalianDecision({
      ...parsed.output,
      retrieval: provenance.output.italianArchive.source.retrieval ?? undefined,
    });
    if (result.isErr()) {
      return {
        type: "rejected",
        rejection: STORED_RAW_REPARSE_REJECTION.INCOMPLETE_METADATA,
        detail: result.error.message,
      };
    }
    if (result.value.sourceDocumentId !== stored.sourceDocumentId) {
      return {
        type: "rejected",
        rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
        detail: "XML identity differs from stored decision",
      };
    }
    return { type: "parsed", result: result.value };
  },
  reconciliation: {
    firstSlice: String(FIRST_YEAR),
    sliceOf: (now) => String(now.getUTCFullYear()),
    nextSlice: (slice) => {
      const year = parseIntegerToken(slice).unwrap(
        "Italian reconciliation slices are integer years",
      );
      return year < Temporal.Now.plainDateISO("UTC").year
        ? String(year + 1)
        : null;
    },
    previousSlice: (slice) => {
      const year = parseIntegerToken(slice).unwrap(
        "Italian reconciliation slices are integer years",
      );
      return year > FIRST_YEAR ? String(year - 1) : null;
    },
    heldRequiresDetail: true,
    tipWindowDays: 1,
    revisionOf: (payload) => {
      const row = v.safeParse(payloadSchema, payload);
      return row.success ? recordRevision(row.output) : null;
    },
    listSlicePage: async ({ slice, page, signal }) => {
      const year = parseIntegerToken(slice);
      if (year.isErr()) {
        return await Promise.reject(year.error);
      }
      const read = await pageFor({
        year: year.value,
        page,
        cursor: slice,
        signal,
      });
      if (read.isErr()) {
        return await Promise.reject(read.error);
      }
      const { rows, totalPages, publisherCount } = read.value;
      return {
        totalPages,
        publisherCount,
        items: rows.map((payload) => ({
          identity: {
            type: "document" as const,
            sourceDocumentId: payload.decisionId,
          },
          payload,
        })),
      };
    },
    buildDecision: async (payload) => {
      const validated = v.safeParse(payloadSchema, payload);
      if (!validated.success) {
        return { type: "unkeyable" };
      }
      const result = buildItalianDecision(validated.output);
      if (result.isErr()) {
        return await Promise.reject(adapterCatch(KEY, null)(result.error));
      }
      return { type: "built", decision: result.value };
    },
  },
});
