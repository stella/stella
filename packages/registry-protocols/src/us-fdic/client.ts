import { Result } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";

import {
  type RegistryFailure,
  type RegistryTransport,
  registryUnavailable,
  registryValidation,
} from "../transport.js";
import type { FdicHistory, FdicInstitution } from "./types.js";

const BANKFIND_API = "https://api.fdic.gov/banks/";
const BANKFIND_PUBLIC =
  "https://banks.data.fdic.gov/bankfind-suite/bankfind/details/";
const SEARCH_LIMIT = 10;
const HISTORY_LIMIT = 20;
const CERTIFICATE_LIMIT = 2;
const SEARCH_TEXT_LIMIT = 160;

const INSTITUTION_FIELDS = "CERT,NAME,ACTIVE,ADDRESS,CITY,STALP,ZIP";
const HISTORY_FIELDS =
  "TRANSNUM,CHANGECODE,CHANGECODE_DESC,EFFDATE,ORG_ROLE_CDE,CERT,ACQ_CERT,OUT_CERT";

type FdicLookupOptions = {
  transport: RegistryTransport;
  detail?: "standard" | "full" | undefined;
};

type FdicSearchOptions = {
  transport: RegistryTransport;
  location?: string | undefined;
  limit?: number | undefined;
};

type BankFindPage<Row> = {
  meta: { total: number };
  data: { data: Row }[];
};

type InstitutionRow = {
  CERT: number;
  NAME: string;
  ACTIVE?: 0 | 1 | null;
  ADDRESS?: string | null;
  CITY?: string | null;
  STALP?: string | null;
  ZIP?: string | null;
  REGAGNT?: unknown;
};

type HistoryRow = {
  TRANSNUM: number;
  CHANGECODE: number;
  CHANGECODE_DESC?: string | null;
  EFFDATE?: string | null;
  ORG_ROLE_CDE: "FI";
  CERT?: number | null;
  ACQ_CERT?: number | null;
  OUT_CERT?: number | null;
};

const isNonnegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isPositiveInteger = (value: unknown): value is number =>
  isNonnegativeInteger(value) && value > 0;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isOptionalString = (value: unknown): boolean =>
  value === undefined || value === null || typeof value === "string";

const hasOptionalCertificate = (value: unknown): boolean =>
  value === undefined || value === null || isNonnegativeInteger(value);

const isInstitutionRow = (value: unknown): value is InstitutionRow =>
  isRecord(value) &&
  isPositiveInteger(value["CERT"]) &&
  typeof value["NAME"] === "string" &&
  value["NAME"].trim().length > 0 &&
  (value["ACTIVE"] === undefined ||
    value["ACTIVE"] === null ||
    value["ACTIVE"] === 0 ||
    value["ACTIVE"] === 1) &&
  ["ADDRESS", "CITY", "STALP", "ZIP"].every((key) =>
    isOptionalString(value[key]),
  );

const isHistoryRow = (value: unknown): value is HistoryRow =>
  isRecord(value) &&
  isPositiveInteger(value["TRANSNUM"]) &&
  isNonnegativeInteger(value["CHANGECODE"]) &&
  isOptionalString(value["CHANGECODE_DESC"]) &&
  isOptionalString(value["EFFDATE"]) &&
  value["ORG_ROLE_CDE"] === "FI" &&
  hasOptionalCertificate(value["CERT"]) &&
  hasOptionalCertificate(value["ACQ_CERT"]) &&
  hasOptionalCertificate(value["OUT_CERT"]);

const hasPageShape = <Row>(
  value: unknown,
  isRow: (candidate: unknown) => candidate is Row,
  limit: number,
): value is BankFindPage<Row> =>
  isRecord(value) &&
  isRecord(value["meta"]) &&
  isNonnegativeInteger(value["meta"]["total"]) &&
  Array.isArray(value["data"]) &&
  value["data"].length === Math.min(limit, value["meta"]["total"]) &&
  value["data"].every((row: unknown) => isRecord(row) && isRow(row["data"]));

const requestPage = async <Row>(
  endpoint: "institutions" | "history",
  query: { filters: string; fields: string; limit: number },
  isRow: (candidate: unknown) => candidate is Row,
  transport: RegistryTransport,
): Promise<Result<BankFindPage<Row>, RegistryFailure>> => {
  const url = new URL(endpoint, BANKFIND_API);
  url.search = new URLSearchParams({
    filters: query.filters,
    fields: query.fields,
    limit: String(query.limit),
    format: "json",
  }).toString();
  if (endpoint === "history") {
    url.searchParams.set("sort_by", "EFFDATE");
    url.searchParams.set("sort_order", "DESC");
  }

  const response = await transport(url);
  if (Result.isError(response)) {
    return Result.err(response.error);
  }
  const { status, body } = response.value;
  if (status < 200 || status >= 300) {
    return Result.err(
      registryUnavailable(`FDIC BankFind returned HTTP ${status}.`),
    );
  }
  if (!hasPageShape(body, isRow, query.limit)) {
    return Result.err(
      registryUnavailable("FDIC BankFind returned an unexpected response."),
    );
  }
  return Result.ok(body);
};

export const isFdicCertificate = (input: string): boolean =>
  /^[0-9]+$/u.test(input.trim());

const parseCertificate = (input: string) =>
  parseIntegerToken(input.trim(), { sign: "unsigned", min: 1 });

export const normalizeFdicCertificate = (input: string): string | null =>
  parseCertificate(input).map(String).unwrapOr(null);

const clean = (value: string | null | undefined): string | null =>
  value?.trim() || null;

const parseRegulator = (
  value: unknown,
): NonNullable<FdicInstitution["regulator"]> => {
  if (value === undefined || value === null) {
    return { status: "not-covered" };
  }
  if (typeof value !== "string") {
    return { status: "unavailable" };
  }
  const code = clean(value);
  return code ? { status: "ok", code } : { status: "not-covered" };
};

const institutionStatus = (
  active: InstitutionRow["ACTIVE"],
): FdicInstitution["status"] => {
  if (active === 1) {
    return "active";
  }
  return active === 0 ? "inactive" : "unknown";
};

const parseInstitution = (row: InstitutionRow): FdicInstitution => {
  const certificate = String(row.CERT);
  const line1 = clean(row.ADDRESS);
  const city = clean(row.CITY);
  const region = clean(row.STALP);
  const postalCode = clean(row.ZIP);
  const textAddress = [line1, city, region, postalCode]
    .filter(Boolean)
    .join(", ");
  return {
    certificate,
    name: row.NAME.trim(),
    legalForm: null,
    address: textAddress
      ? {
          line1,
          line2: null,
          city,
          region,
          postalCode,
          country: "US",
          textAddress,
        }
      : null,
    registryUrl: `${BANKFIND_PUBLIC}${certificate}`,
    status: institutionStatus(row.ACTIVE),
  };
};

const participantCertificate = (
  value: number | null | undefined,
): string | null => (isPositiveInteger(value) ? String(value) : null);

const readHistory = async (
  certificate: number,
  transport: RegistryTransport,
): Promise<FdicHistory> => {
  const page = await requestPage(
    "history",
    {
      filters: `ORG_ROLE_CDE:FI AND (CERT:${certificate} OR ACQ_CERT:${certificate} OR OUT_CERT:${certificate})`,
      fields: HISTORY_FIELDS,
      limit: HISTORY_LIMIT,
    },
    (row): row is HistoryRow =>
      isHistoryRow(row) &&
      [row.CERT, row.ACQ_CERT, row.OUT_CERT].includes(certificate),
    transport,
  );
  if (Result.isError(page)) {
    return { status: "unavailable" };
  }
  if (page.value.meta.total === 0) {
    return { status: "not-registered" };
  }

  return {
    status: "ok",
    total: page.value.meta.total,
    events: page.value.data.map(({ data }) => ({
      transactionNumber: String(data.TRANSNUM),
      changeCode: data.CHANGECODE,
      description: clean(data.CHANGECODE_DESC),
      effectiveDate: clean(data.EFFDATE)?.split("T", 1)[0] ?? null,
      certificate: participantCertificate(data.CERT),
      acquiringCertificate: participantCertificate(data.ACQ_CERT),
      outgoingCertificate: participantCertificate(data.OUT_CERT),
    })),
  };
};

export const lookupFdicInstitution = async (
  input: string,
  { detail, transport }: FdicLookupOptions,
): Promise<Result<FdicInstitution | null, RegistryFailure>> => {
  const parsed = parseCertificate(input);
  if (Result.isError(parsed)) {
    return Result.err(
      registryValidation("Provide a positive FDIC certificate number."),
    );
  }

  const certificate = parsed.value;
  const full = detail === "full";
  const page = await requestPage(
    "institutions",
    {
      filters: `CERT:${certificate}`,
      fields: full ? `${INSTITUTION_FIELDS},REGAGNT` : INSTITUTION_FIELDS,
      limit: CERTIFICATE_LIMIT,
    },
    isInstitutionRow,
    transport,
  );
  if (Result.isError(page)) {
    return Result.err(page.error);
  }
  const row = page.value.data[0]?.data;
  if (!row) {
    return Result.ok(null);
  }
  if (page.value.meta.total !== 1 || row.CERT !== certificate) {
    return Result.err(
      registryUnavailable(
        "FDIC BankFind did not return a unique matching certificate.",
      ),
    );
  }

  const institution = parseInstitution(row);
  if (!full) {
    return Result.ok(institution);
  }

  return Result.ok({
    ...institution,
    regulator: parseRegulator(row.REGAGNT),
    history: await readHistory(certificate, transport),
  });
};

const normalizedSearchText = (value: string): string =>
  value.trim().replace(/\s+/gu, " ");

// FDIC's filter grammar gives < and > comparator semantics even when escaped.
const isSafeSearchText = (value: string): boolean =>
  value.length <= SEARCH_TEXT_LIMIT && !/[<>\p{Cc}]/u.test(value);

const escapeQueryTerm = (value: string): string =>
  value.replace(/[\s+=&|!(){}[\]^"~*?:\\/-]/gu, "\\$&");

const quoteCity = (city: string): string =>
  `CITY:"${city.replace(/["\\]/gu, "\\$&")}"`;

const locationFilters = (
  input: string | undefined,
): Result<string[], RegistryFailure> => {
  const location = normalizedSearchText(input ?? "");
  if (!location) {
    return Result.ok([]);
  }
  const stateOrCityState = /^(?:(?<city>[^,]+),\s*)?(?<state>[a-z]{2})$/iu.exec(
    location,
  );
  const state = stateOrCityState?.groups?.["state"];
  const city = stateOrCityState?.groups?.["city"]?.trim();
  if (!isSafeSearchText(location) || (!state && location.includes(","))) {
    return Result.err(
      registryValidation(
        "Provide a city, a two-letter state code, or a city and state code separated by a comma.",
      ),
    );
  }
  if (!state) {
    return Result.ok([quoteCity(location)]);
  }
  const stateFilter = `STALP:${state.toUpperCase()}`;
  return Result.ok(city ? [quoteCity(city), stateFilter] : [stateFilter]);
};

export const searchFdicInstitutions = async (
  name: string,
  options: FdicSearchOptions,
): Promise<Result<FdicInstitution[], RegistryFailure>> => {
  const normalizedName = normalizedSearchText(name);
  if (!normalizedName || !isSafeSearchText(normalizedName)) {
    return Result.err(
      registryValidation(
        "Provide a bank name or name prefix to search FDIC BankFind.",
      ),
    );
  }
  const location = locationFilters(options.location);
  if (Result.isError(location)) {
    return Result.err(location.error);
  }
  const limit = isPositiveInteger(options.limit)
    ? Math.min(options.limit, SEARCH_LIMIT)
    : SEARCH_LIMIT;
  const page = await requestPage(
    "institutions",
    {
      filters: [
        `NAME:${escapeQueryTerm(normalizedName)}*`,
        ...location.value,
      ].join(" AND "),
      fields: INSTITUTION_FIELDS,
      limit,
    },
    isInstitutionRow,
    options.transport,
  );
  return page.map(({ data }) => data.map((row) => parseInstitution(row.data)));
};
