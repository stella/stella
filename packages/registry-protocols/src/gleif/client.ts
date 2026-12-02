import { Result } from "better-result";

import {
  type RegistryFailure,
  type RegistryTransport,
  registryUnavailable,
  registryValidation,
} from "../transport.js";
import type { GleifCompany, GleifParent } from "./types.js";
import { validateGleifLei } from "./validation.js";

const LEI_RECORDS_URL = "https://api.gleif.org/api/v1/lei-records";
const GLEIF_RECORD_URL = "https://lei-search.gleif.org/record";
const MAX_SEARCH_RESULTS = 20;
const MAX_SEARCH_NAME_LENGTH = 200;

type LookupOptions = {
  transport: RegistryTransport;
  detail?: "standard" | "full" | undefined;
};

type SearchOptions = {
  transport: RegistryTransport;
  jurisdiction?: string | undefined;
  limit?: number | undefined;
};

type Resource = {
  data: unknown;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const record = (value: unknown): Record<string, unknown> | null =>
  isRecord(value) ? value : null;

const trimToNull = (value: unknown): string | null =>
  typeof value === "string" ? value.trim() || null : null;

const unavailable = (): RegistryFailure =>
  registryUnavailable("Could not read the public GLEIF register");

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

const readCompany = (value: unknown): GleifCompany | null => {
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
    return null;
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
  url: URL,
  transport: RegistryTransport,
  allowMissing = false,
): Promise<Result<Resource | null, RegistryFailure>> => {
  const response = await transport(url);
  if (Result.isError(response)) {
    return Result.err(response.error);
  }

  const { status, body } = response.value;
  if (allowMissing && status === 404) {
    return Result.ok(null);
  }

  const envelope = record(body);
  if (status < 200 || status >= 300 || !envelope || !("data" in envelope)) {
    return Result.err(unavailable());
  }
  return Result.ok({ data: envelope["data"] });
};

const PARENT_CATEGORIES = {
  direct: "DIRECT_ACCOUNTING_CONSOLIDATION_PARENT",
  ultimate: "ULTIMATE_ACCOUNTING_CONSOLIDATION_PARENT",
} as const;

const readParent = async (
  role: keyof typeof PARENT_CATEGORIES,
  lei: string,
  data: unknown,
  transport: RegistryTransport,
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
  const response = await requestGleif(new URL(sourceUrl), transport);
  if (Result.isError(response) || !response.value) {
    return { status: "unavailable", sourceUrl };
  }
  if (hasParent) {
    const company = readCompany(response.value.data);
    if (!company || company.lei === lei) {
      return { status: "unavailable", sourceUrl };
    }
    return { status: "ok", lei: company.lei, name: company.name, sourceUrl };
  }

  const exception = record(response.value.data);
  const attributes = record(exception?.["attributes"]);
  const reason = trimToNull(attributes?.["reason"]);
  if (
    exception?.["type"] !== "reporting-exceptions" ||
    attributes?.["lei"] !== lei ||
    attributes["category"] !== PARENT_CATEGORIES[role] ||
    !reason
  ) {
    return { status: "unavailable", sourceUrl };
  }
  return {
    status: reason === "NO_LEI" ? "not-registered" : "not-covered",
    reason,
    sourceUrl,
  };
};

export const lookupGleifCompany = async (
  input: string,
  { transport, detail }: LookupOptions,
): Promise<Result<GleifCompany | null, RegistryFailure>> => {
  if (!validateGleifLei(input)) {
    return Result.err(
      registryValidation("Use a 20-character LEI with valid check digits"),
    );
  }
  const lei = input.trim().toUpperCase();
  const response = await requestGleif(
    new URL(`${LEI_RECORDS_URL}/${lei}`),
    transport,
    true,
  );
  if (Result.isError(response)) {
    return Result.err(response.error);
  }
  if (response.value === null) {
    return Result.ok(null);
  }
  const company = readCompany(response.value.data);
  if (!company || company.lei !== lei) {
    return Result.err(unavailable());
  }
  if (detail !== "full") {
    return Result.ok(company);
  }

  const [direct, ultimate] = await Promise.all([
    readParent("direct", lei, response.value.data, transport),
    readParent("ultimate", lei, response.value.data, transport),
  ]);
  const statuses = [direct.status, ultimate.status];
  const status =
    statuses.find((value) => value === "unavailable") ??
    statuses.find((value) => value === "ok") ??
    statuses.find((value) => value === "not-registered") ??
    "not-covered";
  return Result.ok({ ...company, parents: { status, direct, ultimate } });
};

export const searchGleifCompanies = async (
  input: string,
  { transport, jurisdiction, limit: requestedLimit }: SearchOptions,
): Promise<Result<GleifCompany[], RegistryFailure>> => {
  const name = input.trim();
  if (!name || name.length > MAX_SEARCH_NAME_LENGTH) {
    return Result.err(
      registryValidation(
        `Use a company name between 1 and ${MAX_SEARCH_NAME_LENGTH} characters`,
      ),
    );
  }
  const limit = Math.max(
    1,
    Math.min(
      MAX_SEARCH_RESULTS,
      requestedLimit !== undefined && Number.isFinite(requestedLimit)
        ? Math.trunc(requestedLimit)
        : MAX_SEARCH_RESULTS,
    ),
  );
  const url = new URL(LEI_RECORDS_URL);
  url.searchParams.set("filter[entity.legalName]", name);
  url.searchParams.set("page[size]", String(limit));
  if (jurisdiction !== undefined) {
    const code = jurisdiction.trim();
    if (!/^[A-Za-z]{2}(?:-[0-9A-Za-z]{1,3})?$/u.test(code)) {
      return Result.err(
        registryValidation(
          "Use a GLEIF formation jurisdiction code such as US or US-CA",
        ),
      );
    }
    const normalized = code.toUpperCase();
    url.searchParams.set(
      "filter[entity.jurisdiction]",
      normalized.length === 2 ? `${normalized}*` : normalized,
    );
  }
  const response = await requestGleif(url, transport);
  if (Result.isError(response)) {
    return Result.err(response.error);
  }
  if (!Array.isArray(response.value?.data)) {
    return Result.err(unavailable());
  }

  const companies: GleifCompany[] = [];
  for (const data of response.value.data.slice(0, limit)) {
    const company = readCompany(data);
    if (!company) {
      return Result.err(unavailable());
    }
    companies.push(company);
  }
  return Result.ok(companies);
};
