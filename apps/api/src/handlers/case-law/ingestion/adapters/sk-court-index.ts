// parser-output-unchanged: [sk-courts] Document links and the completion date belong to the decision-index run; decision and issue parsing do not read them.
// parser-output-unchanged: The decision-index reader is separate from decision and issue parsing.
import { panic, Result } from "better-result";
import * as v from "valibot";

import { API_CALENDAR_DATE_CHECK } from "@stll/api-contract/api-date";
import { DECISION_DOCKET_GRAMMARS } from "@stll/api-contract/decision-docket-grammar";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { decodeUtf8 } from "@stll/mojibake/declared-charset";

import {
  SK_COURT_INDEX_VERSION,
  type SkCourtIndexCrossCheck,
  type SkCourtIndexDefect,
  type SkCourtIndexEntry,
  type SkCourtIndexFacts,
  type SkCourtIndexHeldDecision,
  type SkCourtIndexJoinOutcome,
  type SkCourtIndexOtherHolder,
  type SkCourtIndexRecord,
  type SkCourtIndexRow,
  type SkCourtIndexRun,
  skCourtIndexRunSchema,
} from "@/api/lib/legal-search/sk-collection-enrichment";
import { isRecord } from "@/api/lib/type-guards";

/** The largest page the court's own search form offers. */
export const SK_COURT_INDEX_PAGE_SIZE = 200;
/** A total past this is a changed query, not a grown index. */
const MAX_RECORDS = 100_000;

const ECLI = /^ECLI:SK:NSSSR:\d{4}:(\d+)\.\d+$/u;
const COLLECTION_NUMBER = /^\d+\/\d{4}$/u;
const MIDNIGHT = "T00:00:00+00:00";

/** Where the index serves its signed document links from. */
export const SK_COURT_INDEX_PDF_PREFIX = "/wp-json/nssud/v1/rozhodnutia/pdf/";

/** The row's signed document links; they expire and are never kept. */
const LINK_FIELDS: readonly string[] = ["pdf_url", "pdf_zr_url"];

/**
 * Fields kept in the row and not read into the record: they restate a read
 * field, or describe the search or the file.
 */
const UNREAD_FIELDS = [
  "votum_anonymizovane",
  "pdf_size_bytes",
  "pdf_zr_size_bytes",
  "keywords_clean",
  "ZR",
  "rsos",
  "us_zmienka",
  "score",
  "highlights",
] as const;

const text = v.pipe(v.string(), v.trim(), v.nonEmpty());
const optionalText = v.nullable(v.pipe(v.string(), v.trim()));

const decisionDate = v.pipe(
  v.string(),
  v.endsWith(MIDNIGHT),
  v.transform((value) => value.slice(0, -MIDNIGHT.length)),
  v.isoDate(),
  API_CALENDAR_DATE_CHECK,
);

/** What a row states of a decision besides its sentences and keywords. */
const publisherFactsSchema = v.object({
  ecli: v.pipe(v.string(), v.regex(ECLI)),
  spis: text,
  ics: text,
  senat: text,
  datumrozhodnutia: decisionDate,
  forma: text,
  sposobvybavenia: text,
  sud1stupna: optionalText,
  spis1stupna: optionalText,
  rozhodnutie_vydane_podla: optionalText,
  dotknute_hmotnopravne_ustanovenia: optionalText,
  dotknute_procesnopravne_ustanovenia: optionalText,
  case_law_citations: v.array(
    v.object({
      text_section: text,
      identifier_type: text,
      identifier_value: text,
      normalized_value: text,
    }),
  ),
  is_zbierkove: v.boolean(),
  ZR_znacka: v.nullable(v.pipe(v.string(), v.regex(COLLECTION_NUMBER))),
  is_preskumane_us: v.boolean(),
  us_spis: v.nullable(text),
  has_rsos: v.boolean(),
  is_special_senat: v.boolean(),
});

const publisherSentencesSchema = v.object({
  hesla_pre_evidenciu: v.array(text),
  has_pravna_veta: v.boolean(),
  pravna_veta: optionalText,
  ZR_pravna_veta: optionalText,
});

const publisherRecordSchema = v.object({
  ...publisherFactsSchema.entries,
  ...publisherSentencesSchema.entries,
});

/** The fields of a kept row this reader knows. */
export type SkCourtIndexKnownRow = v.InferInput<typeof publisherRecordSchema> &
  Record<(typeof UNREAD_FIELDS)[number], unknown>;

const KNOWN_FIELDS = new Set<string>([
  ...Object.keys(publisherRecordSchema.entries),
  ...UNREAD_FIELDS,
  ...LINK_FIELDS,
]);

const identifiedRecordSchema = v.object({
  ecli: v.pipe(v.string(), v.regex(ECLI)),
});

/** The part of a search answer that proves which page of which list it is. */
const publisherPageSchema = v.object({
  items: v.array(v.unknown()),
  page: v.number(),
  perPage: v.number(),
  total: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  hasMore: v.boolean(),
  total_relation: v.literal("eq"),
  timed_out: v.literal(false),
});

export type SkCourtIndexPage = v.InferOutput<typeof publisherPageSchema>;

export const readSkCourtIndexPage = (
  value: unknown,
): SkCourtIndexPage | undefined => {
  const parsed = v.safeParse(publisherPageSchema, value);
  return parsed.success ? parsed.output : undefined;
};

type PublisherFacts = v.InferOutput<typeof publisherFactsSchema>;
type PublisherSentences = v.InferOutput<typeof publisherSentencesSchema>;
type PublisherRecord = PublisherFacts & PublisherSentences;

const emptyToNull = (value: string | null) => (value === "" ? null : value);

const legalSentencesOf = (
  record: PublisherSentences,
): SkCourtIndexRecord["legalSentences"] =>
  (
    [
      { source: "court-index-decision", text: record.pravna_veta },
      { source: "court-index-collection", text: record.ZR_pravna_veta },
    ] as const
  ).flatMap(({ source, text: sentence }) =>
    sentence === null || sentence === "" ? [] : [{ source, text: sentence }],
  );

/** A flag and the value it announces must agree. */
const inconsistentFacts = (record: PublisherFacts): string[] => [
  ...(record.is_zbierkove === (record.ZR_znacka !== null) ? [] : ["ZR_znacka"]),
  ...(record.is_preskumane_us === (record.us_spis !== null) ? [] : ["us_spis"]),
  ...(ECLI.exec(record.ecli)?.at(1) === record.ics ? [] : ["ics"]),
];

const inconsistentFields = (record: PublisherRecord): string[] => [
  ...inconsistentFacts(record),
  ...(record.has_pravna_veta === legalSentencesOf(record).length > 0
    ? []
    : ["has_pravna_veta"]),
];

const toFacts = (record: PublisherFacts): SkCourtIndexFacts => ({
  ecli: record.ecli,
  docket: record.spis,
  fileNumber: record.ics,
  decisionDate: record.datumrozhodnutia,
  panel: record.senat,
  form: record.forma,
  outcome: record.sposobvybavenia,
  originCourt: emptyToNull(record.sud1stupna),
  originDocket: emptyToNull(record.spis1stupna),
  issuedUnder: emptyToNull(record.rozhodnutie_vydane_podla),
  substantiveProvisions: emptyToNull(record.dotknute_hmotnopravne_ustanovenia),
  proceduralProvisions: emptyToNull(record.dotknute_procesnopravne_ustanovenia),
  citedCases: record.case_law_citations.map((cited) => ({
    section: cited.text_section,
    type: cited.identifier_type,
    stated: cited.identifier_value,
    normalized: cited.normalized_value,
  })),
  collection:
    record.ZR_znacka === null
      ? { status: "not-published" }
      : { status: "published", number: record.ZR_znacka },
  constitutionalReview:
    record.us_spis === null
      ? { status: "not-stated" }
      : { status: "stated", docket: record.us_spis },
  separateOpinion: record.has_rsos ? "stated" : "not-stated",
  chamber: record.is_special_senat ? "grand-or-competence" : "ordinary",
});

const toRecord = (record: PublisherRecord): SkCourtIndexRecord => ({
  ...toFacts(record),
  keywords: { source: "court-index", values: record.hesla_pre_evidenciu },
  legalSentences: legalSentencesOf(record),
});

const isSignedLink = (value: unknown) =>
  typeof value === "string" && value.includes(SK_COURT_INDEX_PDF_PREFIX);

/** The value without any signed document link, whichever field carries one. */
const withoutSignedLinks = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value
      .filter((item) => !isSignedLink(item))
      .map((item: unknown) => withoutSignedLinks(item));
  }
  return isRecord(value)
    ? Object.fromEntries(
        Object.entries(value)
          .filter(([, item]) => !isSignedLink(item))
          .map(([key, item]) => [key, withoutSignedLinks(item)]),
      )
    : value;
};

/** The served row as it is kept: every field but the signed links. */
const keptRow = (item: Record<string, unknown>): SkCourtIndexRow =>
  Object.fromEntries(
    Object.entries(item)
      .filter(
        ([field, value]) =>
          !(LINK_FIELDS.includes(field) || isSignedLink(value)),
      )
      .map(([field, value]) => [field, withoutSignedLinks(value)]),
  );

type RowReading =
  | { status: "read"; record: SkCourtIndexRecord }
  | { status: "unreadable"; fields: string[] };

const readRow = (row: SkCourtIndexRow): RowReading => {
  const parsed = v.safeParse(publisherRecordSchema, row);
  // Field names only: a refused value never leaves the page.
  const fields = parsed.success
    ? inconsistentFields(parsed.output)
    : parsed.issues.map((issue) => String(issue.path?.at(0)?.key));
  return parsed.success && fields.length === 0
    ? { status: "read", record: toRecord(parsed.output) }
    : { status: "unreadable", fields: [...new Set(fields)] };
};

/** The record a kept row states, or null when a field cannot be read. */
export const readSkCourtIndexRow = (
  row: unknown,
): SkCourtIndexRecord | null => {
  const reading = isRecord(row) ? readRow(row) : null;
  return reading?.status === "read" ? reading.record : null;
};

/** What a row states of its decision, read without its sentence fields. */
export const readSkCourtIndexFacts = (
  row: unknown,
): SkCourtIndexFacts | null => {
  const parsed = v.safeParse(publisherFactsSchema, row);
  return parsed.success && inconsistentFacts(parsed.output).length === 0
    ? toFacts(parsed.output)
    : null;
};

type ParsedItem = { entry: SkCourtIndexEntry; unknownFields: string[] };

/** Null for a record without an ECLI: nothing can account for it. */
const parseItem = (item: unknown): ParsedItem | null => {
  const identified = v.safeParse(identifiedRecordSchema, item);
  if (!identified.success || !isRecord(item)) {
    return null;
  }
  // Read from the row that is kept, so reading it again gives the same record.
  const row = keptRow(item);
  const reading = readRow(row);
  return {
    entry:
      reading.status === "read"
        ? { ...reading, row }
        : { ...reading, ecli: identified.output.ecli },
    unknownFields: Object.keys(item).filter(
      (field) => !KNOWN_FIELDS.has(field),
    ),
  };
};

const entryEcli = (entry: SkCourtIndexEntry) =>
  entry.status === "read" ? entry.record.ecli : entry.ecli;

/** The index page a run listed the record on, or null for another record. */
export const skCourtIndexPageOf = (
  run: Extract<SkCourtIndexRun, { status: "complete" }>,
  ecli: string,
): number | null => {
  const position = run.entries.findIndex((entry) => entryEcli(entry) === ecli);
  return position === -1
    ? null
    : Math.floor(position / SK_COURT_INDEX_PAGE_SIZE) + 1;
};

const linkedRecordSchema = v.object({
  ecli: v.pipe(v.string(), v.regex(ECLI)),
  pdf_url: v.nullable(v.pipe(v.string(), v.url())),
});

const linkClaimsSchema = v.object({
  ecli: v.string(),
  /** Unix seconds. */
  exp: v.pipe(v.number(), v.safeInteger()),
});

/** Where the index serves one decision's PDF, for as long as it is signed. */
type SkCourtIndexPdfLink = { url: string; expiresAt: number };

/** The decision and expiry a signed link names; undefined when it names none. */
const readLinkClaims = (url: string) => {
  const token = new URL(url).pathname.split("/").at(-1) ?? "";
  const claims = Result.try((): unknown =>
    JSON.parse(
      decodeUtf8(Buffer.from(token.split(".").at(0) ?? "", "base64url")),
    ),
  );
  const parsed = claims.isOk()
    ? v.safeParse(linkClaimsSchema, claims.value)
    : undefined;
  return parsed?.success === true ? parsed.output : undefined;
};

export type SkCourtIndexPdfLinks = {
  /** By ECLI, null for a record without a document. */
  links: ReadonlyMap<string, SkCourtIndexPdfLink | null>;
  /** Items that gave no entry above; a record missing there may be one. */
  rejected: number;
};

/**
 * The page's document links. They expire, so they are read when a document is
 * fetched and never stored. A link that names no decision, or another than its
 * record, is rejected.
 */
export const readSkCourtIndexPdfLinks = (
  page: SkCourtIndexPage,
): SkCourtIndexPdfLinks => {
  const links = new Map<string, SkCourtIndexPdfLink | null>();
  let rejected = 0;
  for (const item of page.items) {
    const parsed = v.safeParse(linkedRecordSchema, item);
    if (!parsed.success) {
      rejected += 1;
      continue;
    }
    const { ecli, pdf_url: url } = parsed.output;
    if (url === null) {
      links.set(ecli, null);
      continue;
    }
    const claims = readLinkClaims(url);
    if (claims?.ecli !== ecli) {
      rejected += 1;
      continue;
    }
    links.set(ecli, { url, expiresAt: claims.exp * 1000 });
  }
  return { links, rejected };
};

export const startSkCourtIndexRun = (): SkCourtIndexRun => ({
  status: "not-started",
  version: SK_COURT_INDEX_VERSION,
});

/** Whether a run's progress is one the walk itself can have reached. */
const hasConsistentProgress = (run: SkCourtIndexRun): boolean => {
  if (run.status === "not-started" || run.status === "incomplete") {
    return true;
  }
  // A saved record that its own row does not state was not written by the walk.
  if (
    run.entries.some(
      (entry) =>
        entry.status === "read" &&
        !Bun.deepEquals(readSkCourtIndexRow(entry.row), entry.record),
    )
  ) {
    return false;
  }
  const eclis = new Set(run.entries.map(entryEcli));
  if (run.total > MAX_RECORDS || eclis.size !== run.entries.length) {
    return false;
  }
  if (run.status === "complete") {
    return eclis.size === run.total;
  }
  const listed = (run.nextPage - 1) * SK_COURT_INDEX_PAGE_SIZE;
  if (listed >= run.total) {
    return false;
  }
  if (run.status === "collecting") {
    return listed > 0 && eclis.size === listed;
  }
  return (
    eclis.size === run.total &&
    run.verified.length === listed &&
    new Set(run.verified).size === listed &&
    run.verified.every((ecli) => eclis.has(ecli))
  );
};

/** A saved run, or undefined when it is not one this walk can have written. */
export const readSavedSkCourtIndexRun = (
  value: unknown,
): SkCourtIndexRun | undefined => {
  const parsed = v.safeParse(skCourtIndexRunSchema, value);
  return parsed.success &&
    parsed.output.version === SK_COURT_INDEX_VERSION &&
    hasConsistentProgress(parsed.output)
    ? parsed.output
    : undefined;
};

/** The page an unfinished run reads next, or null once it is settled. */
export const nextSkCourtIndexPage = (run: SkCourtIndexRun): number | null => {
  switch (run.status) {
    case "not-started":
      return 1;
    case "collecting":
    case "verifying":
      return run.nextPage;
    case "complete":
    case "incomplete":
      return null;
    default:
      run satisfies never;
      return panic("Unhandled index run status");
  }
};

/** Why an answer is not the next page of the list this run is walking. */
const pageDefect = (
  page: SkCourtIndexPage,
  number: number,
  total: number,
): SkCourtIndexDefect | null => {
  if (page.total > MAX_RECORDS) {
    return "over-limit";
  }
  if (page.total !== total) {
    return "total-changed";
  }
  const expected = Math.min(
    SK_COURT_INDEX_PAGE_SIZE,
    total - (number - 1) * SK_COURT_INDEX_PAGE_SIZE,
  );
  return page.page === number &&
    page.perPage === SK_COURT_INDEX_PAGE_SIZE &&
    page.items.length === expected &&
    page.hasMore === number * SK_COURT_INDEX_PAGE_SIZE < total
    ? null
    : "unexpected-page";
};

/**
 * Fold one page into the run. The result depends only on its arguments, so
 * repeating a page after a crash yields the same run. A changed total, a
 * repeated decision, or a second pass naming other decisions ends the run as
 * `incomplete`, without its records. A list reordered with the same members
 * loses nothing and is not detected.
 */
export const advanceSkCourtIndexRun = (
  run: SkCourtIndexRun,
  page: SkCourtIndexPage,
  { readOn }: { readOn: string },
): SkCourtIndexRun => {
  const number = nextSkCourtIndexPage(run);
  if (
    number === null ||
    run.status === "complete" ||
    run.status === "incomplete"
  ) {
    return panic("A settled index run reads no further page");
  }
  const total = run.status === "not-started" ? page.total : run.total;
  const pass = run.status === "verifying" ? "verify" : "collect";
  const incomplete = (defect: SkCourtIndexDefect): SkCourtIndexRun => ({
    status: "incomplete",
    version: run.version,
    defect,
    pass,
    page: number,
  });
  const defect = pageDefect(page, number, total);
  if (defect !== null) {
    return incomplete(defect);
  }
  const items = page.items.map(parseItem);
  const parsed = items.filter((item) => item !== null);
  if (parsed.length !== items.length) {
    return incomplete("unidentified-record");
  }
  const eclis = parsed.map(({ entry }) => entryEcli(entry));
  const isLastPage = number * SK_COURT_INDEX_PAGE_SIZE >= total;

  if (run.status === "verifying") {
    const verified = [...run.verified, ...eclis];
    if (new Set(verified).size !== verified.length) {
      return incomplete("duplicate-ecli");
    }
    const collected = new Set(run.entries.map(entryEcli));
    // Equal totals and no repeats, so a missing ECLI implies an unknown one.
    if (eclis.some((ecli) => !collected.has(ecli))) {
      return incomplete("listing-shifted");
    }
    const { version, entries, unknownFields } = run;
    return isLastPage
      ? {
          status: "complete",
          version,
          total,
          entries,
          unknownFields,
          completedOn: readOn,
        }
      : {
          status: "verifying",
          version,
          total,
          nextPage: number + 1,
          entries,
          unknownFields,
          verified,
        };
  }

  const held =
    run.status === "collecting" ? run : { entries: [], unknownFields: [] };
  const entries = [...held.entries, ...parsed.map(({ entry }) => entry)];
  if (new Set(entries.map(entryEcli)).size !== entries.length) {
    return incomplete("duplicate-ecli");
  }
  const unknownFields = [
    ...new Set([
      ...held.unknownFields,
      ...parsed.flatMap((item) => item.unknownFields),
    ]),
  ].toSorted();
  return isLastPage
    ? {
        status: "verifying",
        version: run.version,
        total,
        nextPage: 1,
        entries,
        unknownFields,
        verified: [],
      }
    : {
        status: "collecting",
        version: run.version,
        total,
        nextPage: number + 1,
        entries,
        unknownFields,
      };
};

const docketKey = (docket: string) =>
  DECISION_DOCKET_GRAMMARS.SVK.parse(docket)?.canonical ??
  docket.replace(/\s/gu, "").toLowerCase();

const tupleKey = (docket: string, fileNumber: string, date: string) =>
  JSON.stringify([docketKey(docket), fileNumber, date]);

const disagreementsOf = (
  record: SkCourtIndexRecord,
  held: SkCourtIndexHeldDecision,
): SkCourtIndexCrossCheck[] => {
  const checks: (SkCourtIndexCrossCheck & { agrees: boolean })[] = [
    {
      field: "docket",
      index: record.docket,
      held: held.docket,
      agrees: docketKey(record.docket) === docketKey(held.docket),
    },
    {
      field: "fileNumber",
      index: record.fileNumber,
      held: held.fileNumber,
      agrees: record.fileNumber === held.fileNumber,
    },
    {
      field: "decisionDate",
      index: record.decisionDate,
      held: held.decisionDate,
      agrees: record.decisionDate === held.decisionDate,
    },
  ];
  return checks
    .filter(({ agrees }) => !agrees)
    .map(({ field, index, held: heldValue }) => ({
      field,
      index,
      held: heldValue,
    }));
};

const grouped = <T>(items: readonly T[], key: (item: T) => string | null) => {
  const groups = new Map<string, [T, ...T[]]>();
  for (const item of items) {
    const name = key(item);
    if (name === null) {
      continue;
    }
    const group = groups.get(name);
    if (group === undefined) {
      groups.set(name, [item]);
    } else {
      group.push(item);
    }
  }
  return groups;
};

const isPortalDecision = ({ adapterKey }: SkCourtIndexHeldDecision) =>
  adapterKey === ADAPTER_KEYS.SK_COURTS;

const otherHoldersOf = (
  decisions: readonly SkCourtIndexHeldDecision[],
): SkCourtIndexOtherHolder[] =>
  decisions.flatMap((held) =>
    isPortalDecision(held) || held.ecli === null
      ? []
      : [
          {
            ecli: held.ecli,
            decisionId: held.id,
            adapterKey: held.adapterKey,
          },
        ],
  );

/**
 * One outcome per index record, in index order. Only the portal's decisions
 * can match or make a match ambiguous. The complete ECLI names the
 * decision, its counter included, since one file can hold several decisions
 * of one day; docket, file number and date then have to agree.
 */
export const joinSkCourtIndex = (
  entries: readonly SkCourtIndexEntry[],
  decisions: readonly SkCourtIndexHeldDecision[],
): readonly SkCourtIndexJoinOutcome[] => {
  const portal = decisions.filter(isPortalDecision);
  const byEcli = grouped(portal, ({ ecli }) => ecli);
  const elsewhere = grouped(otherHoldersOf(decisions), ({ ecli }) => ecli);
  const byTuple = grouped(
    portal,
    ({ docket, fileNumber, decisionDate: date }) =>
      fileNumber === null || date === null
        ? null
        : tupleKey(docket, fileNumber, date),
  );
  const indexed = new Set(entries.map(entryEcli));
  return entries.map((entry): SkCourtIndexJoinOutcome => {
    if (entry.status === "unreadable") {
      return { status: "unreadable", ecli: entry.ecli, fields: entry.fields };
    }
    const { record } = entry;
    const { ecli, docket, fileNumber, decisionDate: date, form } = record;
    const named = byEcli.get(ecli);
    if (named === undefined) {
      // A sibling the index lists under its own ECLI is another decision.
      const siblings = byTuple
        .get(tupleKey(docket, fileNumber, date))
        ?.filter((held) => held.ecli === null || !indexed.has(held.ecli));
      if (siblings !== undefined && siblings.length > 0) {
        return {
          status: "ecli-differs",
          ecli,
          held: siblings.map((held) => ({
            decisionId: held.id,
            ecli: held.ecli,
          })),
        };
      }
      const held = elsewhere.get(ecli);
      return held === undefined
        ? {
            status: "not-held",
            ecli,
            docket,
            fileNumber,
            decisionDate: date,
            form,
          }
        : { status: "held-by-other-source", ecli, held };
    }
    const [first, ...others] = named;
    if (others.length > 0) {
      return {
        status: "ambiguous",
        ecli,
        decisionIds: named.map(({ id }) => id),
      };
    }
    const disagreements = disagreementsOf(record, first);
    return disagreements.length === 0
      ? { status: "matched", ecli, decisionId: first.id }
      : { status: "conflicting", ecli, decisionId: first.id, disagreements };
  });
};

export type SkCourtIndexReport = {
  total: number;
  counts: Record<SkCourtIndexJoinOutcome["status"], number>;
  unknownFields: readonly string[];
  /** Every holder of a listed ECLI outside the portal, matched or not. */
  otherSourceHolders: readonly SkCourtIndexOtherHolder[];
  outcomes: readonly SkCourtIndexJoinOutcome[];
};

/** Accounts for every record of a complete run; no other run has a report. */
export const reportSkCourtIndex = (
  run: Extract<SkCourtIndexRun, { status: "complete" }>,
  decisions: readonly SkCourtIndexHeldDecision[],
): SkCourtIndexReport => {
  const outcomes = joinSkCourtIndex(run.entries, decisions);
  if (outcomes.length !== run.total) {
    return panic("A complete index run must account for its stated total");
  }
  const count = (status: SkCourtIndexJoinOutcome["status"]) =>
    outcomes.filter((outcome) => outcome.status === status).length;
  return {
    total: run.total,
    counts: {
      matched: count("matched"),
      ambiguous: count("ambiguous"),
      conflicting: count("conflicting"),
      "ecli-differs": count("ecli-differs"),
      "held-by-other-source": count("held-by-other-source"),
      "not-held": count("not-held"),
      unreadable: count("unreadable"),
    },
    unknownFields: run.unknownFields,
    otherSourceHolders: otherHoldersOf(decisions),
    outcomes,
  };
};
