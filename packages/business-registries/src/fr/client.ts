import { Result } from "better-result";

import {
  normalizeSiren,
  validateSiren,
} from "../recherche-entreprises/validation.js";
import { isRecord } from "../shared/guards.js";
import {
  performRegistryRequest,
  readRegistryJson,
  type RegistryClientOptions,
} from "../shared/http.js";
import {
  BodaccAPIError,
  BodaccError,
  BodaccRequestError,
  BodaccValidationError,
} from "./errors.js";

const RECORDS_URL =
  "https://bodacc-datadila.opendatasoft.com/api/explore/v2.1/catalog/datasets/annonces-commerciales/records";
const MAX_NOTICES = 100;
const MODIFICATION_FAMILY = "modification";

type BodaccRecord = {
  id: string;
  dateparution: string;
  registre: string[];
  familleavis: string;
  typeavis?: unknown;
  tribunal?: unknown;
  url_complete?: unknown;
  modificationsgenerales?: unknown;
};

type BodaccResponse = { total_count: number; results: BodaccRecord[] };

export type BodaccNotice = {
  id: string;
  publishedAt: string;
  noticeType: string | null;
  court: string | null;
  description: string | null;
  url: string | null;
};

/** Newest notices first; `totalCount` exceeds their number when capped. */
export type BodaccChanges = { totalCount: number; notices: BodaccNotice[] };

const isBodaccRecord = (value: unknown): boolean =>
  isRecord(value) &&
  typeof value["id"] === "string" &&
  typeof value["dateparution"] === "string" &&
  typeof value["familleavis"] === "string" &&
  Array.isArray(value["registre"]) &&
  value["registre"].every((entry) => typeof entry === "string");

const isBodaccResponse = (value: unknown): value is BodaccResponse =>
  isRecord(value) &&
  typeof value["total_count"] === "number" &&
  Array.isArray(value["results"]) &&
  value["results"].every(isBodaccRecord);

const textOrNull = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

// BODACC sends this field as JSON inside a string.
const parseDescription = (value: unknown): string | null => {
  if (typeof value !== "string") {
    return null;
  }
  const parsed = Result.try((): unknown => JSON.parse(value)).unwrapOr(null);
  return isRecord(parsed) ? textOrNull(parsed["descriptif"]) : null;
};

export const lookupRegistrationChanges = async (
  siren: string,
  { signal, observer }: RegistryClientOptions,
): Promise<Result<BodaccChanges, BodaccError>> => {
  const normalized = normalizeSiren(siren);
  if (!validateSiren(normalized)) {
    return Result.err(new BodaccValidationError(`Invalid SIREN: ${siren}`));
  }
  const params = new URLSearchParams({
    where: `registre="${normalized}" and familleavis="${MODIFICATION_FAMILY}"`,
    order_by: "dateparution desc",
    limit: String(MAX_NOTICES),
  });
  const url = `${RECORDS_URL}?${params.toString()}`;
  const toBodaccError = (cause: unknown): BodaccError =>
    cause instanceof BodaccError
      ? cause
      : new BodaccRequestError(url, "BODACC request failed", { cause });

  const requested = await Result.tryPromise({
    try: async () =>
      await performRegistryRequest({
        url,
        observer,
        init: { headers: { Accept: "application/json" } },
        signal,
        wrapRequestError: toBodaccError,
      }),
    catch: toBodaccError,
  });
  signal?.throwIfAborted();
  if (Result.isError(requested)) {
    return Result.err(requested.error);
  }
  const response = requested.value;
  if (!response.ok) {
    return Result.err(
      new BodaccAPIError(`BODACC ${response.status}`, response.status),
    );
  }

  const read = await Result.tryPromise({
    try: async () =>
      await readRegistryJson({
        response,
        signal,
        isExpectedShape: isBodaccResponse,
        wrapParseError: (cause) =>
          new BodaccAPIError("BODACC sent unreadable JSON", response.status, {
            cause,
          }),
        wrapShapeError: () =>
          new BodaccAPIError(
            "BODACC sent an unexpected shape",
            response.status,
          ),
      }),
    catch: toBodaccError,
  });
  signal?.throwIfAborted();
  if (Result.isError(read)) {
    return Result.err(read.error);
  }
  const { total_count: totalCount, results } = read.value;

  // An answer that contradicts its own count or the requested filter proves
  // neither a match nor an absence.
  if (
    results.length !== Math.min(totalCount, MAX_NOTICES) ||
    !results.every(
      (record) =>
        record.familleavis === MODIFICATION_FAMILY &&
        record.registre.some((entry) => normalizeSiren(entry) === normalized),
    )
  ) {
    return Result.err(
      new BodaccAPIError("BODACC sent an inconsistent answer", response.status),
    );
  }

  return Result.ok({
    totalCount,
    notices: results.map((record) => ({
      id: record.id,
      publishedAt: record.dateparution,
      noticeType: textOrNull(record.typeavis),
      court: textOrNull(record.tribunal),
      description: parseDescription(record.modificationsgenerales),
      url: textOrNull(record.url_complete),
    })),
  });
};
