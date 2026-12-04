import { panic, Result } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { normalizeUnicode } from "@stll/text-normalize";

import { getAresCourtName } from "../ares/court-names.js";
import { isRecord } from "../shared/guards.js";
import type { RegistryRequestObservation } from "../shared/request-observer.js";
import {
  CZ_INSOLVENCY_CASE_TYPE,
  CZ_INSOLVENCY_COURT_NAMES,
  type CzInsolvencyFileNumber,
  MAX_ISIR_INTEGER,
  parseCzInsolvencyFileNumber,
} from "./cz-insolvency-file-number.js";
import {
  malformed,
  optionalText,
  optionalXsdDate,
  requiredText,
} from "./fields.js";
import { EntityCheckCancelledError, unavailable } from "./result.js";
import type {
  CheckedEntityCheckSubject,
  EntityCheckInputError,
  EntityCheckSource,
  EntityCheckSourceError,
  EntityCheckUnavailableError,
  SourceAnswer,
} from "./result.js";
import { escapeXml, soapRequest } from "./soap.js";

// Czech insolvency register (ISIR), queried through the Ministry of Justice's
// public ISIR_CUZK_WS service (method getIsirWsCuzkData). The service answers
// "is this person or company a debtor in insolvency proceedings" from a copy
// of the register synchronised hourly. Documentation:
// https://isir.justice.cz/isir/help/Popis_WS_2_v1_13.pdf

const ENDPOINT = "https://isir.justice.cz:8443/isir_cuzk_ws/IsirWsCuzkService";
const TYPES_NAMESPACE = "http://isirws.cca.cz/types/";
const PUBLIC_DETAIL_HOST = "isir.justice.cz";
// Findings beyond this are counted in `totalMatches` but not returned.
const MAX_RESULTS = 50;

export const CZ_INSOLVENCY_SOURCE: EntityCheckSource = {
  name: "Insolvenční rejstřík (ISIR)",
  authority: "Ministerstvo spravedlnosti České republiky",
  url: "https://isir.justice.cz",
} as const satisfies EntityCheckSource;

// `maxRelevanceVysledku` caps how far the service relaxes the query. Without
// it the service falls back from an IČO or name + birth date match to a bare
// surname match, which would report unrelated debtors.
// Codes 1 (birth number) and 5 to 7 (weaker name matches) are never requested.
export const CZ_INSOLVENCY_MATCH_BASES = [
  "company-id",
  "name-and-birth-date",
] as const;

type SubjectMatchBasis = (typeof CZ_INSOLVENCY_MATCH_BASES)[number];
type MatchBasis = SubjectMatchBasis | "file-number";

const RELEVANCE = {
  "company-id": 2,
  "file-number": 3,
  "name-and-birth-date": 4,
} as const satisfies Record<MatchBasis, number>;

export const CZ_INSOLVENCY_PHASES = ["ongoing", "ended", "unverified"] as const;

// Return codes (kodChyby). WS2 is the only code that means "the register
// holds nothing for these criteria"; every other code is a failure.
const EMPTY_RESULT_CODE = "WS2";

type IsirFinding<TBasis extends MatchBasis> = {
  /** Court file number without the court prefix, e.g. "25 INS 10525/2016". */
  fileNumber: string;
  court: string | null;
  /**
   * `ongoing` when the register lists the proceeding as pending, `ended`
   * otherwise, `unverified` when the pending-only query failed or returned
   * only part of its matches.
   */
  phase: (typeof CZ_INSOLVENCY_PHASES)[number];
  /** Register state code (druhStavKonkursu), e.g. "KONKURS", "ODDLUŽENÍ". */
  stateCode: string | null;
  matchedBy: TBasis;
  debtor: {
    name: string | null;
    firstName: string | null;
    companyId: string | null;
    birthDate: string | null;
    address: string | null;
  };
  /** Effective date of the insolvency decision, when recorded. */
  insolvencyDeclaredOn: string | null;
  /** Effective date of the decision ending the insolvency, when recorded. */
  insolvencyEndedOn: string | null;
  /** Public ISIR page of the proceeding. */
  url: string | null;
};

export type CzInsolvencyFinding = IsirFinding<SubjectMatchBasis>;
export type CzInsolvencyProceedingFinding = IsirFinding<"file-number">;

type IsirLookupAnswer<TBasis extends MatchBasis> =
  | { type: "clear"; sourceDataAsOf: string | null }
  | {
      type: "found";
      sourceDataAsOf: string | null;
      totalMatches: number;
      findings: [IsirFinding<TBasis>, ...IsirFinding<TBasis>[]];
    };

export type CzInsolvencyProceedingLookupResult =
  IsirLookupAnswer<"file-number"> & {
    docket: CzInsolvencyFileNumber;
  };

type IsirRecord = {
  senate: number;
  caseType: string;
  serial: number;
  year: number;
  isCoDebtor: boolean;
  finding: Omit<CzInsolvencyFinding, "phase" | "matchedBy">;
};

type IsirAnswer =
  | { type: "empty"; syncedAt: string | null }
  | {
      type: "records";
      syncedAt: string | null;
      totalMatches: number;
      records: readonly IsirRecord[];
    };

type ParseResult<T> = Result<T, EntityCheckUnavailableError>;

const publicDetailUrl = (value: string | null): string | null => {
  if (value === null || !URL.canParse(value)) {
    return null;
  }
  const url = new URL(value);
  return url.protocol === "https:" && url.hostname === PUBLIC_DETAIL_HOST
    ? url.href
    : null;
};

const joinPresent = (parts: readonly (string | null)[], separator: string) =>
  parts.filter((part) => part !== null && part.length > 0).join(separator);

const parseAddress = (
  record: Record<string, unknown>,
): ParseResult<string | null> =>
  Result.gen(function* () {
    const street = joinPresent(
      [
        yield* optionalText(record, "ulice"),
        yield* optionalText(record, "cisloPopisne"),
      ],
      " ",
    );
    const city = joinPresent(
      [
        yield* optionalText(record, "psc"),
        yield* optionalText(record, "mesto"),
      ],
      " ",
    );
    const address = joinPresent(
      [street, city, yield* optionalText(record, "zeme")],
      ", ",
    );
    return Result.ok(address.length === 0 ? null : address);
  });

const requiredIsirInteger = (
  element: Record<string, unknown>,
  field: string,
): ParseResult<number> =>
  requiredText(element, field).andThen((raw) => {
    // XML Schema permits a leading plus before an otherwise unsigned token.
    const parsed = raw.startsWith("+")
      ? parseIntegerToken(raw.slice(1), {
          sign: "unsigned",
          max: MAX_ISIR_INTEGER,
        })
      : parseIntegerToken(raw, { min: 0, max: MAX_ISIR_INTEGER });
    return parsed.mapError(() =>
      malformed(`ISIR field ${field} is not a nonnegative XSD integer`),
    );
  });

const parseRecord = (value: unknown): ParseResult<IsirRecord> =>
  Result.gen(function* () {
    if (!isRecord(value)) {
      return yield* malformed("ISIR data entry is not an element");
    }
    const senate = yield* requiredIsirInteger(value, "cisloSenatu");
    const caseType = yield* requiredText(value, "druhVec");
    const serial = yield* requiredIsirInteger(value, "bcVec");
    const year = yield* requiredIsirInteger(value, "rocnik");
    const fileNumber = `${senate} ${caseType} ${serial}/${year}`;
    const coDebtorFlag = yield* optionalText(value, "dalsiDluznikVRizeni");
    return Result.ok({
      senate,
      caseType,
      serial,
      year,
      isCoDebtor: coDebtorFlag === "T",
      finding: {
        fileNumber,
        court: yield* optionalText(value, "nazevOrganizace"),
        stateCode: yield* optionalText(value, "druhStavKonkursu"),
        debtor: {
          name: yield* optionalText(value, "nazevOsoby"),
          firstName: yield* optionalText(value, "jmeno"),
          companyId: yield* optionalText(value, "ic"),
          birthDate: yield* optionalXsdDate(value, "datumNarozeni"),
          address: yield* parseAddress(value),
        },
        insolvencyDeclaredOn: yield* optionalXsdDate(
          value,
          "datumPmZahajeniUpadku",
        ),
        insolvencyEndedOn: yield* optionalXsdDate(
          value,
          "datumPmUkonceniUpadku",
        ),
        url: publicDetailUrl(yield* optionalText(value, "urlDetailRizeni")),
      },
    });
  });

/** Interpret a getIsirWsCuzkData SOAP body. */
const parseIsirAnswer = (
  body: Record<string, unknown>,
  expectedRelevance: number,
): ParseResult<IsirAnswer> =>
  Result.gen(function* () {
    const response = body["getIsirWsCuzkDataResponse"];
    if (!isRecord(response)) {
      return yield* malformed("ISIR response element is missing");
    }
    const status = response["stav"];
    if (!isRecord(status)) {
      return yield* malformed("ISIR status element is missing");
    }
    const syncedAt = yield* optionalText(status, "casSynchronizace");
    const errorCode = yield* optionalText(status, "kodChyby");
    const data = response["data"] ?? [];
    if (!Array.isArray(data)) {
      return yield* malformed("ISIR data is not a list");
    }

    if (errorCode === EMPTY_RESULT_CODE) {
      const count =
        status["pocetVysledku"] === undefined
          ? 0
          : yield* requiredIsirInteger(status, "pocetVysledku");
      if (data.length > 0 || count !== 0) {
        return yield* malformed(
          "ISIR reported an empty result alongside records or a nonzero count",
        );
      }
      return Result.ok({ type: "empty", syncedAt } as const);
    }
    if (errorCode !== null) {
      // WS1/WS3 (rejected input), WS4 (stale copy), SQL1, SERVER1, or a code
      // this client does not know.
      return yield* unavailable({
        reason: "source-error",
        message: `ISIR answered with error code ${errorCode}`,
        detail: errorCode,
      });
    }
    if (data.length === 0) {
      return yield* malformed(
        "ISIR returned neither records nor an empty-result code",
      );
    }

    const relevance = yield* requiredIsirInteger(status, "relevanceVysledku");
    if (relevance !== expectedRelevance) {
      // A weaker match basis than requested (for example a bare surname)
      // cannot be attributed to the subject.
      return yield* malformed(
        `ISIR matched on unexpected relevance ${relevance}`,
      );
    }
    const records: IsirRecord[] = [];
    for (const entry of data) {
      records.push(yield* parseRecord(entry));
    }
    const count = yield* requiredIsirInteger(status, "pocetVysledku");
    return Result.ok({
      type: "records",
      syncedAt,
      totalMatches: count,
      records,
    } as const);
  });

type QueryCriteria<TBasis extends MatchBasis> = {
  identity: string;
  withoutDiacritics: boolean;
  matchedBy: TBasis;
};

const subjectCriteria = (
  subject: CheckedEntityCheckSubject,
): QueryCriteria<SubjectMatchBasis> => {
  switch (subject.type) {
    case "company-id": {
      return {
        identity: `<ic>${escapeXml(subject.value)}</ic>`,
        withoutDiacritics: false,
        matchedBy: "company-id",
      };
    }
    case "person": {
      // Prefix and diacritics-insensitive name matching widens recall; the
      // birth date plus the relevance cap keep matches on the same person,
      // and each finding carries the debtor as registered for review.
      return {
        identity: [
          `<nazevOsoby>${escapeXml(subject.lastName)}</nazevOsoby>`,
          `<jmeno>${escapeXml(subject.firstName)}</jmeno>`,
          `<datumNarozeni>${escapeXml(subject.birthDate)}</datumNarozeni>`,
        ].join(""),
        withoutDiacritics: true,
        matchedBy: "name-and-birth-date",
      };
    }
    case "tax-id": {
      // The service has no tax ID criterion; the runner answers not-covered
      // before a query is built.
      return panic("ISIR cannot be queried by tax ID");
    }
    default: {
      subject satisfies never;
      return panic("Unhandled subject");
    }
  }
};

const normalizeCourtName = (name: string | null): string | null =>
  name === null
    ? null
    : normalizeUnicode(name, "NFC")
        .toLowerCase()
        .replaceAll(/[-–—]/gu, " – ")
        .replaceAll(/\s+/gu, " ")
        .trim();

const KNOWN_COURT_NAMES = CZ_INSOLVENCY_COURT_NAMES.map(normalizeCourtName);

// The request schema omits senate and court. The upstream count includes
// every row for its broader query, so a truncated reply cannot tell us the
// complete set of debtors for the requested file.
const filterFileNumber = (
  answer: IsirAnswer,
  subject: CzInsolvencyFileNumber,
): ParseResult<IsirAnswer> => {
  if (answer.type === "empty") {
    return Result.ok(answer);
  }
  if (answer.totalMatches > answer.records.length) {
    return unavailable({
      reason: "source-error",
      message:
        "ISIR truncated the file number search before the case could be verified",
    });
  }
  if (answer.totalMatches < answer.records.length) {
    return Result.err(
      malformed("ISIR result count is smaller than the returned file records"),
    );
  }
  if (
    answer.records.some(
      (row) =>
        row.caseType !== CZ_INSOLVENCY_CASE_TYPE ||
        row.serial !== subject.serial ||
        row.year !== subject.year,
    )
  ) {
    return Result.err(
      malformed("ISIR returned a different case type, number or year"),
    );
  }
  const sameSenate = answer.records.filter(
    (row) => row.senate === subject.senate,
  );
  if (
    sameSenate.some(
      (row) =>
        !KNOWN_COURT_NAMES.includes(normalizeCourtName(row.finding.court)),
    )
  ) {
    return Result.err(
      malformed(
        "ISIR returned an unrecognized or missing court for a potentially matching file number",
      ),
    );
  }
  const court = normalizeCourtName(getAresCourtName(subject.courtCode));
  const records = sameSenate.filter(
    (row) => normalizeCourtName(row.finding.court) === court,
  );
  return records.length === 0
    ? Result.ok({ type: "empty", syncedAt: answer.syncedAt })
    : Result.ok({ ...answer, records, totalMatches: records.length });
};

type IsirLookup<TBasis extends MatchBasis> = {
  criteria: QueryCriteria<TBasis>;
  file: CzInsolvencyFileNumber | undefined;
  observer: RegistryRequestObservation;
  signal: AbortSignal | undefined;
};

type IsirQuery = IsirLookup<MatchBasis> & { pendingOnly: boolean };

const queryIsir = async ({
  criteria: { identity, withoutDiacritics, matchedBy },
  file,
  pendingOnly,
  signal,
  observer,
}: IsirQuery): Promise<Result<IsirAnswer, EntityCheckSourceError>> => {
  // The service validates the request against its schema's element sequence
  // and rejects empty elements, so optional ones are omitted and the rest
  // follow the schema order.
  const relevance = RELEVANCE[matchedBy];
  const criteria = [
    identity,
    `<maxPocetVysledku>${MAX_RESULTS}</maxPocetVysledku>`,
    pendingOnly ? "<filtrAktualniRizeni>T</filtrAktualniRizeni>" : "",
    withoutDiacritics ? "<vyhledatBezDiakritiky>T</vyhledatBezDiakritiky>" : "",
    `<maxRelevanceVysledku>${relevance}</maxRelevanceVysledku>`,
  ].join("");
  const body = await soapRequest({
    url: ENDPOINT,
    observer,
    soapAction: "",
    namespaces: { typ: TYPES_NAMESPACE },
    body: `<typ:getIsirWsCuzkDataRequest>${criteria}</typ:getIsirWsCuzkDataRequest>`,
    repeatedElements: new Set(["data"]),
    signal,
  });
  return body
    .andThen((payload) => parseIsirAnswer(payload, relevance))
    .andThen((answer) =>
      file === undefined ? Result.ok(answer) : filterFileNumber(answer, file),
    );
};

// File numbers are court-local, so a proceeding is its court and file number.
const isSameProceeding = (a: IsirRecord, b: IsirRecord): boolean =>
  a.finding.fileNumber === b.finding.fileNumber &&
  normalizeCourtName(a.finding.court) === normalizeCourtName(b.finding.court);

const phaseOf = (
  record: IsirRecord,
  pending: Result<IsirAnswer, EntityCheckUnavailableError>,
): CzInsolvencyFinding["phase"] => {
  if (pending.isErr()) {
    return "unverified";
  }
  if (pending.value.type === "empty") {
    return "ended";
  }
  if (pending.value.records.some((entry) => isSameProceeding(entry, record))) {
    return "ongoing";
  }
  // A capped page of pending proceedings cannot show that this one ended.
  return pending.value.totalMatches > pending.value.records.length
    ? "unverified"
    : "ended";
};

const checkIsir = async <TBasis extends MatchBasis>(
  lookup: IsirLookup<TBasis>,
): Promise<Result<IsirLookupAnswer<TBasis>, EntityCheckSourceError>> =>
  await Result.gen(async function* () {
    const all = yield* Result.await(
      queryIsir({ ...lookup, pendingOnly: false }),
    );
    if (all.type === "empty") {
      return Result.ok({
        type: "clear",
        sourceDataAsOf: all.syncedAt,
      } satisfies IsirLookupAnswer<TBasis>);
    }
    // Co-debtors (for example a spouse in a joint proceeding) are added by
    // the service without matching the criteria; they are not the subject.
    const matched =
      lookup.file === undefined
        ? all.records.filter((record) => !record.isCoDebtor)
        : all.records;

    // The service documents the pending-only filter as the reliable way to
    // tell pending from ended proceedings, so ask a second time with it. A
    // source failure here keeps the findings and marks the phase unverified;
    // cancellation still ends the check.
    const pendingQuery = await queryIsir({
      ...lookup,
      pendingOnly: true,
    });
    const pending = yield* settlePending(pendingQuery);

    const [first, ...rest] = matched.map((record): IsirFinding<TBasis> => ({
      ...record.finding,
      phase: phaseOf(record, pending),
      matchedBy: lookup.criteria.matchedBy,
    }));
    if (first === undefined) {
      return yield* malformed("ISIR returned only co-debtors of other debtors");
    }
    return Result.ok({
      type: "found",
      sourceDataAsOf: all.syncedAt,
      totalMatches: Math.max(all.totalMatches, all.records.length),
      findings: [first, ...rest],
    } satisfies IsirLookupAnswer<TBasis>);
  });

/** Keep a source failure as a value; let cancellation end the check. */
const settlePending = (
  pending: Result<IsirAnswer, EntityCheckSourceError>,
): Result<
  Result<IsirAnswer, EntityCheckUnavailableError>,
  EntityCheckCancelledError
> => {
  if (pending.isOk()) {
    return Result.ok(Result.ok(pending.value));
  }
  return EntityCheckCancelledError.is(pending.error)
    ? Result.err(pending.error)
    : Result.ok(Result.err(pending.error));
};

/** Screen a debtor by company ID or name and full birth date. */
export const checkCzInsolvency = async (
  subject: CheckedEntityCheckSubject,
  signal: AbortSignal | undefined,
  observer: RegistryRequestObservation,
): Promise<
  Result<SourceAnswer<CzInsolvencyFinding, null>, EntityCheckSourceError>
> =>
  (
    await checkIsir({
      criteria: subjectCriteria(subject),
      file: undefined,
      observer,
      signal,
    })
  ).map((answer) => ({ ...answer, record: null }));

type LookupCzInsolvencyProceedingOptions = {
  fileNumber: string;
  courtCode?: string | undefined;
  observer: RegistryRequestObservation;
  signal?: AbortSignal | undefined;
};

/** Find one exact proceeding. The caller budgets for up to two ISIR requests. */
export const lookupCzInsolvencyProceeding = async ({
  fileNumber,
  courtCode,
  observer,
  signal,
}: LookupCzInsolvencyProceedingOptions): Promise<
  Result<
    CzInsolvencyProceedingLookupResult,
    EntityCheckInputError | EntityCheckSourceError
  >
> =>
  await Result.gen(async function* () {
    const file = yield* parseCzInsolvencyFileNumber({ fileNumber, courtCode });
    const answer = yield* Result.await(
      checkIsir({
        file,
        observer,
        signal,
        criteria: {
          identity: `<druhVec>${CZ_INSOLVENCY_CASE_TYPE}</druhVec><bcVec>${file.serial}</bcVec><rocnik>${file.year}</rocnik>`,
          withoutDiacritics: false,
          matchedBy: "file-number",
        },
      }),
    );
    return Result.ok({ ...answer, docket: file });
  });
