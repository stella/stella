import { Result } from "better-result";

import { parseRetryAfterMs } from "../shared/retry-after.js";
import {
  EruRateLimitedError,
  EruSourceRefusedError,
  EruTooBroadError,
  EruUnavailableError,
  EruValidationError,
  unrecognisedEruPage,
} from "./errors.js";
import {
  ERU_ORIGIN,
  parseFilterEcho,
  parseLicenceDetail,
  parseListPage,
  parseRegisterNumber,
} from "./parse.js";
import {
  ERU_LICENCE_STATUS_FILTERS,
  ERU_LICENCE_TYPE_FILTERS,
  type EruLicence,
  type EruLicenceQuery,
  type EruLicenceSearch,
  type EruListRow,
} from "./types.js";
import {
  isLicenceNumberShape,
  normalizeIco,
  normalizeLicenceNumber,
  validateIco,
  validateLicenceNumber,
} from "./validation.js";

// The register is read in three steps, each one request the caller performs:
// submit the filter (a POST the register answers with a session cookie and a
// redirect to the list), read the list in that session, then read the detail
// page of each match. This module builds those requests and reads their
// answers; it performs none.

const FILTER_URL = `${ERU_ORIGIN}/index.php?action=filter&`;
const LIST_URL = `${ERU_ORIGIN}/index.php?`;

/** The register's list shows this many licences per page. */
const ERU_LIST_PAGE_SIZE = 30;

/**
 * Licence detail pages one call reads. With the filter request and the list
 * read, a call makes at most `2 + ERU_MAX_DETAIL_READS` requests.
 */
export const ERU_MAX_DETAIL_READS = 5;

/**
 * One deadline for the whole call: its requests, the waits for their
 * deployment-wide slots, and reading every page.
 */
export const ERU_CALL_TIMEOUT_MS = 30_000;

/**
 * The largest page a request may return. The register's largest pages are a
 * few tens of kilobytes; a licence with many facilities stays far below this.
 */
export const ERU_MAX_PAGE_BYTES: number = 2 * 1024 * 1024;

const PAGE_CHARSET_RE = /;\s*charset\s*=\s*"?([^";\s]+)"?/iu;
const MAX_TEXT_FILTER_LENGTH = 100;
const SESSION_COOKIE_RE = /^PHPSESSID=([A-Za-z0-9,-]{1,128})(?:;|$)/u;
const ANY = "__ANY__";
// The register's default output selector for its facility output filter.
const DEFAULT_OUTPUT_TYPE =
  "IFNULL(OutputSteam,0)+IFNULL(Output115Over,0)+IFNULL(Output115Under,0)+IFNULL(OutputCombined,0)";

/** One request to the register, for the caller to perform as given. */
export type EruRequest = {
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
};

/**
 * The register's answer to an {@link EruRequest}, read without following a
 * redirect: the filter request is answered by one.
 */
export type EruResponse = {
  status: number;
  headers: Headers;
  body: Uint8Array;
};

type FormFields = {
  text: Map<string, string>;
  numbers: Map<string, number>;
  selects: Map<string, string>;
  cadastreType: "CadasterId" | "CadasterName";
};

/** A validated search: the form one call submits and the query it answers. */
export type EruSearchPlan = {
  readonly query: EruLicenceQuery | undefined;
  readonly fields: FormFields;
};

/** The register session the filter request opened; it serves one call only. */
export type EruSession = { readonly cookie: string };

/** The list rows whose detail pages the call reads next. */
export type EruDetailReads = {
  rows: EruListRow[];
  /** Matches with a withheld holder, counted rather than read. */
  withheldMatches: number;
};

const textFilter = (
  field: string,
  value: string,
): Result<string, EruValidationError> => {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return Result.err(new EruValidationError(`${field} must not be empty`));
  }
  if (trimmed.length > MAX_TEXT_FILTER_LENGTH) {
    return Result.err(
      new EruValidationError(
        `${field} must be at most ${MAX_TEXT_FILTER_LENGTH} characters`,
      ),
    );
  }
  // The register turns `*` into a wildcard; a value is matched as typed.
  if (/[*%]/u.test(trimmed)) {
    return Result.err(
      new EruValidationError(`${field} must not contain * or %`),
    );
  }
  return Result.ok(trimmed);
};

const capacityBound = (
  field: string,
  value: number,
): Result<number, EruValidationError> => {
  if (!Number.isFinite(value) || value < 0) {
    return Result.err(
      new EruValidationError(`${field} must be a non-negative number`),
    );
  }
  // The register reads a plain decimal; a value JavaScript prints with an
  // exponent (below 0.000001 or from 1e21) would reach it as another number.
  if (/e/iu.test(String(value))) {
    return Result.err(
      new EruValidationError(
        `${field} must be a plain decimal number of megawatts`,
      ),
    );
  }
  return Result.ok(value);
};

/**
 * Classify a free-text query: eight digits are a holder IČO, nine digits a
 * licence number, anything else the start of a holder name.
 */
export const classifyEruQuery = (
  input: string,
): Result<EruLicenceQuery, EruValidationError> => {
  const trimmed = input.trim();
  if (isLicenceNumberShape(trimmed)) {
    const licenceNumber = normalizeLicenceNumber(trimmed);
    return validateLicenceNumber(licenceNumber)
      ? Result.ok({ type: "licence-number", licenceNumber })
      : Result.err(
          new EruValidationError(
            `Invalid ERÚ licence number: ${trimmed} (nine digits starting with a licence type code)`,
          ),
        );
  }
  const ico = normalizeIco(trimmed);
  if (/^\d{8}$/u.test(ico)) {
    return validateIco(ico)
      ? Result.ok({ type: "holder-ico", ico })
      : Result.err(new EruValidationError(`Invalid Czech IČO: ${trimmed}`));
  }
  return textFilter("query", trimmed).map((name) => ({
    type: "holder-name",
    name,
  }));
};

const setRange = (
  numbers: Map<string, number>,
  [fromField, toField]: readonly [string, string],
  [min, max]: readonly [number | undefined, number | undefined],
  label: string,
): Result<void, EruValidationError> =>
  Result.gen(function* () {
    const from =
      min === undefined ? undefined : yield* capacityBound(`min_${label}`, min);
    const to =
      max === undefined ? undefined : yield* capacityBound(`max_${label}`, max);
    if (from !== undefined && to !== undefined && from > to) {
      return Result.err(
        new EruValidationError(`min_${label} must not exceed max_${label}`),
      );
    }
    if (from !== undefined) {
      numbers.set(fromField, from);
    }
    if (to !== undefined) {
      numbers.set(toField, to);
    }
    return Result.ok();
  });

const formFieldsOf = ({
  query,
  facility,
}: EruLicenceSearch): Result<FormFields, EruValidationError> =>
  Result.gen(function* () {
    const text = new Map<string, string>();
    const numbers = new Map<string, number>();
    const selects = new Map<string, string>();
    let cadastreType: FormFields["cadastreType"] = "CadasterId";
    if (query?.type === "licence-number") {
      text.set("LicId", query.licenceNumber);
    } else if (query?.type === "holder-ico") {
      text.set("SubjRegNum", query.ico);
    } else if (query?.type === "holder-name") {
      text.set("SubjName", yield* textFilter("query", query.name));
    }
    if (facility !== undefined) {
      const { city, street, cadastre, licenceType, status } = facility;
      if (city !== undefined) {
        text.set("TezCity", yield* textFilter("facility.city", city));
      }
      if (street !== undefined) {
        text.set("TezStreet", yield* textFilter("facility.street", street));
      }
      if (cadastre !== undefined) {
        const value = yield* textFilter("facility.cadastre", cadastre);
        cadastreType = /^\d+$/u.test(value) ? "CadasterId" : "CadasterName";
        text.set("TezCadaster", value);
      }
      if (licenceType !== undefined) {
        selects.set("GroupId", ERU_LICENCE_TYPE_FILTERS[licenceType]);
      }
      if (status !== undefined) {
        selects.set("SelAdProcStatusId", ERU_LICENCE_STATUS_FILTERS[status]);
      }
      yield* setRange(
        numbers,
        ["TotalOutputElecFrom", "TotalOutputElecTo"],
        [facility.minElectricMw, facility.maxElectricMw],
        "electric_mw",
      );
      yield* setRange(
        numbers,
        ["TotalOutputThermFrom", "TotalOutputThermTo"],
        [facility.minThermalMw, facility.maxThermalMw],
        "thermal_mw",
      );
    }
    if (text.size === 0 && numbers.size === 0 && selects.size === 0) {
      return Result.err(
        new EruValidationError(
          "Give a licence number, IČO, holder name or a facility filter",
        ),
      );
    }
    return Result.ok({ text, numbers, selects, cadastreType });
  });

/** Validate a search before any request. */
export const planEruSearch = (
  search: EruLicenceSearch,
): Result<EruSearchPlan, EruValidationError> =>
  formFieldsOf(search).map((fields) => ({ query: search.query, fields }));

/** Validate a lookup of one licence by its number before any request. */
export const planEruLicenceLookup = (
  licenceNumber: string,
): Result<EruSearchPlan, EruValidationError> =>
  classifyEruQuery(licenceNumber).andThen((query) =>
    query.type === "licence-number"
      ? planEruSearch({ query })
      : Result.err(
          new EruValidationError(
            `Invalid ERÚ licence number: ${licenceNumber.trim()}`,
          ),
        ),
  );

// Every field the register's filter form submits, in its order; a field this
// call does not filter on carries the form's empty or "any" value.
const formBody = ({
  text,
  numbers,
  selects,
  cadastreType,
}: FormFields): URLSearchParams => {
  const body = new URLSearchParams();
  const textField = (name: string) => {
    const number = numbers.get(name);
    body.append(
      name,
      text.get(name) ?? (number === undefined ? "" : String(number)),
    );
  };
  const selectField = (name: string, fallback = ANY) => {
    body.append(name, selects.get(name) ?? fallback);
  };
  textField("LicId");
  selectField("GroupId");
  selectField("SelAdProcStatusId");
  body.append("_apply", "Filtrovat");
  textField("SubjName");
  textField("SubjRegNum");
  textField("SubjCity");
  textField("SubjAddressingStreet");
  selectField("SelSubjStateId");
  selectField("SelSubjCountyId");
  textField("TezStreet");
  selectField("SelTezState");
  selectField("SelTezCountyId");
  textField("TezCity");
  textField("TezCadaster");
  body.append("TezCadasterType", cadastreType);
  for (const name of [
    "TotalOutputElecFrom",
    "TotalOutputElecTo",
    "TotalOutputThermFrom",
    "TotalOutputThermTo",
    "TransferCapacityFrom",
    "TransferCapacityTo",
    "VoltageLevelFrom",
    "VoltageLevelTo",
  ]) {
    textField(name);
  }
  selectField("SelResourceType21");
  textField("CapacityFrom");
  textField("CapacityTo");
  selectField("SelResourceType25");
  selectField("OutputType", DEFAULT_OUTPUT_TYPE);
  textField("OutputFrom");
  textField("OutputTo");
  textField("Capacity32From");
  textField("Capacity32To");
  return body;
};

/** The list page must show the filter this call sent, or it is another list. */
const echoesFilter = (
  echo: ReadonlyMap<string, string>,
  { text, numbers, selects }: FormFields,
): boolean => {
  const echoed = (name: string) => (echo.get(name) ?? "").replace(/\*$/u, "");
  return (
    [...text].every(([name, value]) => echoed(name) === value) &&
    [...numbers].every(
      ([name, value]) => parseRegisterNumber(echoed(name)) === value,
    ) &&
    [...selects].every(([name, value]) => echo.get(name) === value)
  );
};

const pageRequest = (url: string, { cookie }: EruSession): EruRequest => ({
  url,
  method: "GET",
  headers: { Accept: "text/html", Cookie: cookie },
});

/** The filter request: it opens a register session of its own. */
export const eruFilterRequest = ({ fields }: EruSearchPlan): EruRequest => ({
  url: FILTER_URL,
  method: "POST",
  headers: {
    Accept: "text/html",
    "Content-Type": "application/x-www-form-urlencoded",
  },
  body: formBody(fields).toString(),
});

/** The list request, in the session the filter opened. */
export const eruListRequest = (session: EruSession): EruRequest =>
  pageRequest(LIST_URL, session);

/** The detail request of one list row, in the session the filter opened. */
export const eruDetailRequest = (
  row: EruListRow,
  session: EruSession,
): EruRequest => pageRequest(row.detailUrl, session);

type EruAnswerError =
  EruRateLimitedError | EruSourceRefusedError | EruUnavailableError;

// A refusal, rate limit or outage, whatever the request.
const refusalOf = ({ status, headers }: EruResponse): EruAnswerError | null => {
  if (status === 429) {
    return new EruRateLimitedError(parseRetryAfterMs({ headers }));
  }
  if (status >= 400 && status < 500) {
    return new EruSourceRefusedError(status);
  }
  if (status >= 500) {
    return new EruUnavailableError(status, "register unavailable", {
      retryable: true,
    });
  }
  return null;
};

// The register serves UTF-8. A page in another charset is refused rather
// than decoded as UTF-8, and a page with invalid UTF-8 fails to decode.
const readPage = (response: EruResponse): Result<string, EruAnswerError> => {
  const refusal = refusalOf(response);
  if (refusal !== null) {
    return Result.err(refusal);
  }
  if (response.status !== 200) {
    return Result.err(
      unrecognisedEruPage("unexpected response", response.status),
    );
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.startsWith("text/html")) {
    return Result.err(
      unrecognisedEruPage("response is not a page", response.status),
    );
  }
  const charset = PAGE_CHARSET_RE.exec(contentType)?.[1]?.toLowerCase();
  if (charset !== undefined && !/^utf-?8$/u.test(charset)) {
    return Result.err(unrecognisedEruPage(`page in charset ${charset}`));
  }
  return Result.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(response.body),
    catch: () => unrecognisedEruPage("page is not valid UTF-8"),
  });
};

/**
 * Read the filter request's answer: a redirect to the list that sets the
 * session cookie. The session serves this call only and is never reused.
 */
export const readEruFilterAnswer = (
  response: EruResponse,
): Result<EruSession, EruAnswerError> => {
  const refusal = refusalOf(response);
  if (refusal !== null) {
    return Result.err(refusal);
  }
  const location = response.headers.get("location");
  const redirect =
    location === null
      ? null
      : Result.try(() => new URL(location, ERU_ORIGIN)).unwrapOr(null);
  if (
    response.status !== 302 ||
    redirect?.origin !== ERU_ORIGIN ||
    redirect.pathname !== "/index.php"
  ) {
    return Result.err(
      unrecognisedEruPage("filter not accepted", response.status),
    );
  }
  const session = response.headers
    .getSetCookie()
    .map((cookie) => SESSION_COOKIE_RE.exec(cookie)?.[1])
    .find((value) => value !== undefined);
  return session === undefined
    ? Result.err(unrecognisedEruPage("filter session missing", response.status))
    : Result.ok({ cookie: `PHPSESSID=${session}` });
};

/**
 * Read the list answer and choose the detail pages to read. More matches
 * than one call reads is too broad: the call reads no detail then.
 */
export const readEruList = (
  { query, fields }: EruSearchPlan,
  response: EruResponse,
): Result<EruDetailReads, EruAnswerError | EruTooBroadError> =>
  Result.gen(function* () {
    const html = yield* readPage(response);
    const echo = yield* parseFilterEcho(html).mapError(unrecognisedEruPage);
    if (!echoesFilter(echo, fields)) {
      return Result.err(
        unrecognisedEruPage("list does not show the filter sent"),
      );
    }
    const list = yield* parseListPage(html).mapError(unrecognisedEruPage);
    const rows =
      query?.type === "licence-number"
        ? list.rows.filter((row) => row.licenceNumber === query.licenceNumber)
        : list.rows;
    const total =
      query?.type === "licence-number" && list.total === list.rows.length
        ? rows.length
        : list.total;
    // A masked row cannot confirm the IČO it was matched by; it is counted,
    // and its detail is not read.
    const read =
      query?.type === "holder-ico"
        ? rows.filter(({ holderName }) => holderName !== null)
        : rows;
    if (total > list.rows.length || read.length > ERU_MAX_DETAIL_READS) {
      return Result.err(
        new EruTooBroadError({
          matched: total,
          limit: ERU_MAX_DETAIL_READS,
          licences:
            total <= ERU_LIST_PAGE_SIZE
              ? rows.map(({ licenceNumber, status }) => ({
                  licenceNumber,
                  status,
                }))
              : [],
        }),
      );
    }
    return Result.ok({
      rows: read,
      withheldMatches: rows.length - read.length,
    });
  });

const sameFacilities = (
  listed: readonly string[],
  shown: readonly string[],
): boolean => {
  const sortedShown = shown.toSorted();
  return (
    listed.length === shown.length &&
    listed.toSorted().every((number, index) => sortedShown[index] === number)
  );
};

/**
 * Read one licence's detail answer and join its list row. A holder IČO
 * search keeps only a licence whose detail names that IČO: a published
 * holder with another or no IČO is a list this adapter does not recognise,
 * never a licence to drop quietly.
 */
export const readEruDetail = (
  { query }: EruSearchPlan,
  row: EruListRow,
  response: EruResponse,
): Result<EruLicence, EruAnswerError> =>
  Result.gen(function* () {
    const html = yield* readPage(response);
    const detail = yield* parseLicenceDetail(html, row.licenceNumber).mapError(
      unrecognisedEruPage,
    );
    const { facilities, holder } = detail;
    // A list row naming its holder must lead to a detail naming one.
    if (row.holderName !== null && holder.status === "withheld") {
      return Result.err(
        unrecognisedEruPage(
          `detail page for licence ${row.licenceNumber} without the listed holder`,
        ),
      );
    }
    if (
      row.facilityNumbers.length > 0 &&
      !sameFacilities(
        row.facilityNumbers,
        facilities.map(({ number }) => number),
      )
    ) {
      return Result.err(
        unrecognisedEruPage(
          `detail page for licence ${row.licenceNumber} with other facilities than listed`,
        ),
      );
    }
    if (
      query?.type === "holder-ico" &&
      (holder.status !== "published" || holder.ico !== query.ico)
    ) {
      return Result.err(
        unrecognisedEruPage(
          `detail page for licence ${row.licenceNumber} without holder IČO ${query.ico}`,
        ),
      );
    }
    // The list masks a natural-person holder; never surface it from a
    // detail, nor a facility name, which can carry the holder's name.
    const withheld = row.holderName === null;
    const licence: EruLicence = {
      ...detail,
      status: row.status,
      holder: withheld ? { status: "withheld" } : holder,
      facilities: withheld
        ? facilities.map((facility) => ({ ...facility, name: null }))
        : facilities,
      source_url: row.detailUrl,
    };
    return Result.ok(licence);
  });
