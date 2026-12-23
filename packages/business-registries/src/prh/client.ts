import { Result } from "better-result";
import { Temporal } from "temporal-polyfill/full";

import {
  coveredNotices,
  isRegisteredNotices,
  PUBLICATION_START,
  type RegistrationHistory,
} from "../fi/registration-history.js";
import { encodeRegistryComponent } from "../shared/encode-registry-component.js";
import {
  hasOptionalString,
  isOptionalArrayOf,
  isRecord,
} from "../shared/guards.js";
import { performRegistryRequest, readRegistryJson } from "../shared/http.js";
import type { RegistryClientOptions } from "../shared/http.js";
import { clampSearchLimit } from "../shared/search.js";
import { PrhAPIError, PrhRequestError, PrhValidationError } from "./errors.js";
import { parseCompany, parseSearchEntry } from "./parse.js";
import type {
  PrhCompaniesResponse,
  PrhCompany,
  PrhErrorResponse,
  PrhSearchResult,
} from "./types.js";
import { normalizeBusinessId, validateBusinessId } from "./validation.js";

const BASE = "https://avoindata.prh.fi/opendata-ytj-api/v3";
const COMPANIES_URL = `${BASE}/companies`;

const DEFAULT_SEARCH_LIMIT = 50;
// PRH paginates at 100 hits per page; mirror Brreg's clamp so the
// dispatch layer can pass through any limit safely.
const MAX_SEARCH_LIMIT = 100;

const isPrhSourcedValue = (value: unknown): boolean =>
  isRecord(value) && typeof value["value"] === "string";

const isPrhRawName = (value: unknown): boolean =>
  isRecord(value) &&
  typeof value["name"] === "string" &&
  typeof value["type"] === "string" &&
  hasOptionalString(value, "endDate");

const isPrhDescription = (value: unknown): boolean =>
  isRecord(value) &&
  typeof value["languageCode"] === "string" &&
  typeof value["description"] === "string";

const isPrhCompanyForm = (value: unknown): boolean =>
  isRecord(value) &&
  hasOptionalString(value, "type") &&
  hasOptionalString(value, "endDate") &&
  isOptionalArrayOf(value["descriptions"], isPrhDescription);

const isPrhBusinessLine = (value: unknown): boolean =>
  value === undefined ||
  (isRecord(value) &&
    hasOptionalString(value, "type") &&
    isOptionalArrayOf(value["descriptions"], isPrhDescription));

const isPrhPostOffice = (value: unknown): boolean =>
  isRecord(value) &&
  typeof value["languageCode"] === "string" &&
  typeof value["city"] === "string";

const isPrhAddress = (value: unknown): boolean =>
  isRecord(value) &&
  typeof value["type"] === "number" &&
  [
    "street",
    "postCode",
    "postOfficeBox",
    "buildingNumber",
    "entrance",
    "apartmentNumber",
    "apartmentIdSuffix",
    "co",
    "country",
    "freeAddressLine",
    "endDate",
  ].every((key) => hasOptionalString(value, key)) &&
  isOptionalArrayOf(value["postOffices"], isPrhPostOffice);

const isPrhRawCompany = (value: unknown): boolean =>
  isRecord(value) &&
  isPrhSourcedValue(value["businessId"]) &&
  isOptionalArrayOf(value["names"], isPrhRawName) &&
  isPrhBusinessLine(value["mainBusinessLine"]) &&
  isOptionalArrayOf(value["companyForms"], isPrhCompanyForm) &&
  isOptionalArrayOf(value["companySituations"], isRecord) &&
  isOptionalArrayOf(value["addresses"], isPrhAddress) &&
  ["status", "tradeRegisterStatus", "registrationDate", "endDate"].every(
    (key) => hasOptionalString(value, key),
  );

const isPrhCompaniesResponse = (
  value: unknown,
): value is PrhCompaniesResponse =>
  isRecord(value) &&
  typeof value["totalResults"] === "number" &&
  Array.isArray(value["companies"]) &&
  value["companies"].every(isPrhRawCompany);

const parseErrorBody = (value: unknown): PrhErrorResponse => {
  if (!isRecord(value)) {
    return {};
  }
  const result: PrhErrorResponse = {};
  if (typeof value["timestamp"] === "string") {
    result.timestamp = value["timestamp"];
  }
  if (typeof value["message"] === "string") {
    result.message = value["message"];
  }
  if (typeof value["errorcode"] === "number") {
    result.errorcode = value["errorcode"];
  }
  return result;
};

const prhGet = async <T>(
  url: string,
  options: RegistryClientOptions,
  isExpectedShape: (value: unknown) => value is T,
): Promise<T> => {
  const response = await performRegistryRequest({
    url,
    observer: options.observer,
    signal: options.signal,
    init: { headers: { Accept: "application/json" } },
    wrapRequestError: (cause) =>
      new PrhRequestError(url, "PRH request failed", { cause }),
  });

  if (!response.ok) {
    let body: PrhErrorResponse = {};
    try {
      body = parseErrorBody(await response.json());
    } catch {
      // non-JSON body
    }
    throw new PrhAPIError({
      message: `PRH ${response.status}: ${body.message ?? response.statusText}`,
      httpStatus: response.status,
      upstreamMessage: body.message ?? null,
      upstreamCode: body.errorcode ?? null,
    });
  }

  return readRegistryJson({
    response,
    signal: options.signal,
    isExpectedShape,
    wrapParseError: (cause) =>
      new PrhRequestError(url, "Failed to parse PRH response JSON", { cause }),
    wrapShapeError: () =>
      new PrhAPIError({
        message: "PRH returned an unexpected response shape",
        httpStatus: response.status,
      }),
  });
};

/**
 * Look up a Finnish entity by Y-tunnus (business ID).
 *
 * PRH does not return 404 for missing IDs; an unknown businessId
 * resolves to `{ totalResults: 0, companies: [] }`. This function
 * collapses that case into `null`.
 *
 * @returns The entity, or `null` if the business ID is not on file.
 * @throws {PrhValidationError} when the businessId fails MOD-11
 * @throws {PrhAPIError} on PRH API errors
 * @throws {PrhRequestError} on network failures
 */
export const lookupByBusinessId = async (
  businessId: string,
  options: RegistryClientOptions,
): Promise<PrhCompany | null> => {
  const normalized = normalizeBusinessId(businessId);
  if (!validateBusinessId(normalized)) {
    throw new PrhValidationError(`Invalid Y-tunnus: ${businessId}`);
  }
  const params = new URLSearchParams({ businessId: normalized });
  const data = await prhGet(
    `${COMPANIES_URL}?${params.toString()}`,
    options,
    (value): value is PrhCompaniesResponse =>
      isPrhCompaniesResponse(value) &&
      (value.totalResults === 0
        ? value.companies.length === 0
        : value.companies.some(
            (company) => company.businessId.value === normalized,
          )),
  );
  const hit = data.companies.find(
    (company) => company.businessId.value === normalized,
  );
  return hit ? parseCompany(hit) : null;
};

export type SearchOptions = RegistryClientOptions & {
  /** Maximum number of results. PRH caps each page at 100. @default 50 */
  limit?: number;
};

/**
 * Search PRH `/companies` by name. PRH performs a permissive
 * substring search server-side; results are paginated and clamped to
 * the requested `limit`.
 *
 * @returns A list of matching entities (may be empty).
 * @throws {PrhValidationError} if `name` is empty after trimming
 * @throws {PrhAPIError} on PRH API errors
 * @throws {PrhRequestError} on network failures
 */
export const searchByName = async (
  name: string,
  options: SearchOptions,
): Promise<PrhSearchResult[]> => {
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    throw new PrhValidationError("Search name must not be empty");
  }
  const requestedLimit = options.limit ?? DEFAULT_SEARCH_LIMIT;
  const limit = clampSearchLimit(requestedLimit, MAX_SEARCH_LIMIT);
  const params = new URLSearchParams({
    name: trimmed,
    maxResults: limit.toString(),
  });
  const data = await prhGet(
    `${COMPANIES_URL}?${params.toString()}`,
    options,
    isPrhCompaniesResponse,
  );
  // Slice defensively in case PRH returns more than the requested
  // maxResults; callers should still get exactly the clamped limit.
  return data.companies.slice(0, limit).map(parseSearchEntry);
};

export const readRegistrationHistory = async (
  company: PrhCompany,
  options: RegistryClientOptions,
): Promise<RegistrationHistory> => {
  const sourceUrl = `https://avoindata.prh.fi/opendata-registerednotices-api/v3/${encodeRegistryComponent(company.businessId)}`;
  const result = await Result.tryPromise(async () =>
    prhGet(sourceUrl, options, isRegisteredNotices),
  );
  options.signal?.throwIfAborted();
  const source = {
    sourceUrl,
    retrievedAt: Temporal.Now.instant().toString(),
    coverageFrom: PUBLICATION_START,
    excludesPrivateTraders: true,
  } as const;
  if (
    Result.isError(result) ||
    result.value.businessId.value !== company.businessId
  ) {
    return { ...source, status: "unavailable", asOf: null };
  }
  const asOf = result.value.lastModified.slice(0, 10);
  const notices = coveredNotices(result.value.publicNotices);
  if (notices.length === 0) {
    return {
      ...source,
      status:
        result.value.publicNotices.length > 0
          ? "outside-publication-window"
          : "no-covered-notices",
      asOf,
    };
  }
  return { ...source, status: "ok", asOf, notices };
};
