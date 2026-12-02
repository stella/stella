import { Result } from "better-result";

import { RegistryRateLimitedError } from "../shared/errors.js";
import { isRecord } from "../shared/guards.js";
import {
  rateLimitedError,
  type RegistryClientOptions,
  registryFetch,
} from "../shared/http.js";
import { trimToNull } from "../shared/strings.js";
import { GleifUnavailableError, GleifValidationError } from "./errors.js";
import type { GleifCompany, GleifParent } from "./types.js";
import { validateGleifLei } from "./validation.js";

const LEI_RECORDS_URL = "https://api.gleif.org/api/v1/lei-records";
const GLEIF_RECORD_URL = "https://lei-search.gleif.org/record";
const TIMEOUT_MS = 4000;
const MAX_SEARCH_RESULTS = 20;
const MAX_SEARCH_NAME_LENGTH = 200;

type RequestOptions = RegistryClientOptions & {
  beforeRequest?: (() => Promise<void>) | undefined;
  onRateLimit?: ((retryAfterMs: number | null) => Promise<number>) | undefined;
};

type LookupOptions = RequestOptions & {
  detail?: "standard" | "full" | undefined;
};

type SearchOptions = RequestOptions & {
  jurisdiction?: string | undefined;
  limit?: number | undefined;
};

type Resource = {
  data: unknown;
};

const hasResourceData = (value: unknown): value is Resource =>
  isRecord(value) && "data" in value;

const record = (value: unknown): Record<string, unknown> | null =>
  isRecord(value) ? value : null;

const readAddress = (value: unknown): GleifCompany["address"] => {
  const address = record(value);
  if (!address) {
    return null;
  }
  const lines = Array.isArray(address["addressLines"])
    ? address["addressLines"].map(trimToNull).filter((line) => line !== null)
    : [];
  const [line1 = null, ...additionalLines] = lines;
  const line2 = additionalLines.join(", ") || null;
  const postalCode = trimToNull(address["postalCode"]);
  const city = trimToNull(address["city"]);
  const region = trimToNull(address["region"]);
  const country = trimToNull(address["country"]);
  const textAddress =
    [line1, line2, postalCode, city, region, country]
      .filter(Boolean)
      .join(", ") || null;
  return { line1, line2, postalCode, city, region, country, textAddress };
};

const readCompany = (value: unknown): GleifCompany => {
  const resource = record(value);
  const attributes = record(resource?.["attributes"]);
  const lei = trimToNull(attributes?.["lei"]);
  const entity = record(attributes?.["entity"]);
  const name = trimToNull(record(entity?.["legalName"])?.["name"]);
  if (
    resource?.["type"] !== "lei-records" ||
    !lei ||
    resource["id"] !== lei ||
    lei !== lei.toUpperCase() ||
    !validateGleifLei(lei) ||
    !entity ||
    !name
  ) {
    throw new GleifUnavailableError();
  }

  const legalForm = record(entity["legalForm"]);
  const isSoleProprietor = entity["category"] === "SOLE_PROPRIETOR";
  return {
    lei,
    name,
    legalForm: trimToNull(legalForm?.["other"]),
    legalFormCode: trimToNull(legalForm?.["id"]),
    address: isSoleProprietor ? null : readAddress(entity["legalAddress"]),
    registryUrl: `${GLEIF_RECORD_URL}/${lei}`,
    jurisdiction: trimToNull(entity["jurisdiction"]),
    entityStatus: trimToNull(entity["status"]),
    registrationStatus: trimToNull(
      record(attributes?.["registration"])?.["status"],
    ),
    registrationAuthorityId: trimToNull(record(entity["registeredAt"])?.["id"]),
    registrationAuthorityEntityId: isSoleProprietor
      ? null
      : trimToNull(entity["registeredAs"]),
  };
};

const requestGleif = async (
  url: string,
  options: RequestOptions,
  allowMissing = false,
): Promise<Resource | null> => {
  options.signal?.throwIfAborted();
  await options.beforeRequest?.();
  return registryFetch({
    url,
    observer: options.observer,
    signal: options.signal,
    timeoutMs: TIMEOUT_MS,
    init: {
      redirect: "error",
      headers: { Accept: "application/vnd.api+json" },
    },
    // The URL can include a search term. Substrate errors can echo it.
    wrapRequestError: () => new GleifUnavailableError(),
    wrapParseError: (response) => new GleifUnavailableError(response.status),
    wrapShapeError: (response) => new GleifUnavailableError(response.status),
    isExpectedShape: hasResourceData,
    onErrorResponse: (response) => {
      if (allowMissing && response.status === 404) {
        return null;
      }
      throw new GleifUnavailableError(response.status);
    },
    onRateLimited: async (response) => {
      const error = rateLimitedError({
        response,
        message: "GLEIF rate limit reached.",
      });
      const retryAfterMs = await options.onRateLimit?.(error.retryAfterMs);
      throw retryAfterMs === undefined
        ? error
        : new RegistryRateLimitedError({
            message: error.message,
            retryAfterMs,
          });
    },
  });
};

const PARENT_CATEGORIES = {
  direct: "DIRECT_ACCOUNTING_CONSOLIDATION_PARENT",
  ultimate: "ULTIMATE_ACCOUNTING_CONSOLIDATION_PARENT",
} as const;

const readParent = async (
  role: keyof typeof PARENT_CATEGORIES,
  lei: string,
  data: unknown,
  options: RequestOptions,
): Promise<GleifParent> => {
  const relations = record(record(data)?.["relationships"]);
  const relation = record(relations?.[`${role}-parent`]);
  const links = record(relation?.["links"]);
  const hasParent = typeof links?.["lei-record"] === "string";
  const hasException = typeof links?.["reporting-exception"] === "string";
  if (!hasParent && !hasException) {
    return { status: "not-covered" };
  }

  // The upstream links indicate coverage. Construct URLs on our fixed host.
  const sourceUrl = `${LEI_RECORDS_URL}/${lei}/${role}-parent${hasParent ? "" : "-reporting-exception"}`;
  const result = await Result.tryPromise({
    try: async (): Promise<GleifParent> => {
      const parent = await requestGleif(sourceUrl, options);
      if (hasParent) {
        const company = readCompany(parent?.data);
        if (company.lei === lei) {
          throw new GleifUnavailableError();
        }
        return {
          status: "ok",
          lei: company.lei,
          name: company.name,
          sourceUrl,
        };
      }

      const exception = record(parent?.data);
      const attributes = record(exception?.["attributes"]);
      const reason = trimToNull(attributes?.["reason"]);
      if (
        exception?.["type"] !== "reporting-exceptions" ||
        attributes?.["lei"] !== lei ||
        attributes["category"] !== PARENT_CATEGORIES[role] ||
        !reason
      ) {
        throw new GleifUnavailableError();
      }
      return {
        status: reason === "NO_LEI" ? "not-registered" : "not-covered",
        reason,
        sourceUrl,
      };
    },
    catch: (cause) => cause,
  });
  options.signal?.throwIfAborted();
  return result.unwrapOr({
    status: "unavailable",
    sourceUrl,
  } satisfies GleifParent);
};

export const lookupGleifCompany = async (
  input: string,
  options: LookupOptions,
): Promise<GleifCompany | null> => {
  const lei = input.trim().toUpperCase();
  if (!validateGleifLei(input)) {
    throw new GleifValidationError("LEI");
  }
  const response = await requestGleif(
    `${LEI_RECORDS_URL}/${lei}`,
    options,
    true,
  );
  if (!response) {
    return null;
  }
  const company = readCompany(response.data);
  if (company.lei !== lei) {
    throw new GleifUnavailableError();
  }
  if (options.detail !== "full") {
    return company;
  }

  const [direct, ultimate] = await Promise.all([
    readParent("direct", lei, response.data, options),
    readParent("ultimate", lei, response.data, options),
  ]);
  const statuses = [direct.status, ultimate.status];
  const status =
    statuses.find((value) => value === "unavailable") ??
    statuses.find((value) => value === "ok") ??
    statuses.find((value) => value === "not-registered") ??
    "not-covered";
  return { ...company, parents: { status, direct, ultimate } };
};

export const searchGleifCompanies = async (
  input: string,
  options: SearchOptions,
): Promise<GleifCompany[]> => {
  const name = input.trim();
  if (!name || name.length > MAX_SEARCH_NAME_LENGTH) {
    throw new GleifValidationError("GLEIF company name");
  }
  const limit = Math.max(
    1,
    Math.min(
      MAX_SEARCH_RESULTS,
      options.limit !== undefined && Number.isFinite(options.limit)
        ? Math.trunc(options.limit)
        : MAX_SEARCH_RESULTS,
    ),
  );
  const url = new URL(LEI_RECORDS_URL);
  url.searchParams.set("filter[entity.legalName]", name);
  url.searchParams.set("page[size]", String(limit));
  if (options.jurisdiction !== undefined) {
    const jurisdiction = options.jurisdiction.trim();
    if (!/^[A-Za-z]{2}(?:-[0-9A-Za-z]{1,3})?$/u.test(jurisdiction)) {
      throw new GleifValidationError("GLEIF jurisdiction");
    }
    const normalized = jurisdiction.toUpperCase();
    url.searchParams.set(
      "filter[entity.jurisdiction]",
      normalized.length === 2 ? `${normalized}*` : normalized,
    );
  }
  const response = await requestGleif(url.href, options);
  if (!Array.isArray(response?.data)) {
    throw new GleifUnavailableError();
  }
  return response.data.slice(0, limit).map(readCompany);
};
