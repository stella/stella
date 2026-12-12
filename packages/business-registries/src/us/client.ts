import { encodeRegistryComponent } from "../shared/encode-registry-component.js";
import { hasOptionalString, isRecord } from "../shared/guards.js";
import { type RegistryClientOptions, registryFetch } from "../shared/http.js";
import {
  NyDosAPIError,
  NyDosRequestError,
  NyDosValidationError,
} from "./errors.js";
import { parseNyDosRow, parseSnapshotDate } from "./parse.js";
import type {
  NyDosCorporation,
  NyDosRawRow,
  NyDosSnapshotMetadata,
} from "./types.js";
import { normalizeDosId, validateDosId } from "./validation.js";

const DATASET_ID = "n9v6-gdp6";
const RESOURCE_BASE_URL = `https://data.ny.gov/resource/${DATASET_ID}.json`;
const VIEWS_BASE_URL = `https://data.ny.gov/api/views/${DATASET_ID}`;

const RAW_ROW_FIELDS = [
  "dos_id",
  "current_entity_name",
  "initial_dos_filing_date",
  "county",
  "jurisdiction",
  "entity_type",
  "dos_process_name",
  "dos_process_address_1",
  "dos_process_address_2",
  "dos_process_city",
  "dos_process_state",
  "dos_process_zip",
  "chairman_name",
  "chairman_address_1",
  "chairman_address_2",
  "chairman_city",
  "chairman_state",
  "chairman_zip",
  "registered_agent_name",
  "registered_agent_address_1",
  "registered_agent_address_2",
  "registered_agent_city",
  "registered_agent_state",
  "registered_agent_zip",
  "location_name",
  "location_address_1",
  "location_address_2",
  "location_city",
  "location_state",
  "location_zip",
] as const;

const isNyDosRawRow = (value: unknown): value is NyDosRawRow =>
  isRecord(value) &&
  typeof value["dos_id"] === "string" &&
  RAW_ROW_FIELDS.every((field) => hasOptionalString(value, field));

const isNyDosRows = (value: unknown): value is NyDosRawRow[] =>
  Array.isArray(value) && value.every(isNyDosRawRow);

const isNyDosSnapshotMetadata = (
  value: unknown,
): value is NyDosSnapshotMetadata =>
  isRecord(value) &&
  typeof value["rowsUpdatedAt"] === "number" &&
  Number.isFinite(value["rowsUpdatedAt"]) &&
  value["rowsUpdatedAt"] > 0;

const throwNyDosApiError = async (
  source: string,
  response: Response,
): Promise<never> => {
  let upstreamMessage: string | null = null;
  try {
    const body = await response.text();
    upstreamMessage = body.length > 0 ? body.slice(0, 200) : null;
  } catch {
    // non-readable body
  }
  throw new NyDosAPIError({
    message: `New York Active Corporations ${source} returned ${response.status}: ${upstreamMessage ?? response.statusText}`,
    httpStatus: response.status,
    upstreamMessage,
  });
};

const fetchSnapshotMetadata = async (
  config: RegistryClientOptions,
): Promise<NyDosSnapshotMetadata> => {
  const metadata = await registryFetch({
    url: VIEWS_BASE_URL,
    observer: config.observer,
    signal: config.signal,
    init: { headers: { Accept: "application/json" } },
    isExpectedShape: isNyDosSnapshotMetadata,
    wrapRequestError: (cause) =>
      new NyDosRequestError(
        VIEWS_BASE_URL,
        "New York Active Corporations snapshot request failed",
        { cause },
      ),
    wrapParseError: (response, cause) =>
      new NyDosAPIError({
        message:
          "New York Active Corporations snapshot metadata returned a non-JSON response",
        httpStatus: response.status,
        cause,
      }),
    wrapShapeError: (response) =>
      new NyDosAPIError({
        message:
          "New York Active Corporations snapshot metadata returned an unexpected response shape",
        httpStatus: response.status,
      }),
    onErrorResponse: (response) =>
      throwNyDosApiError("snapshot metadata", response),
  });
  // registryFetch resolves null only when onErrorResponse returns null;
  // the handler above always throws.
  return metadata ?? { rowsUpdatedAt: 0 };
};

const fetchRowsByDosId = async (
  dosId: string,
  config: RegistryClientOptions,
): Promise<NyDosRawRow[]> => {
  const url = `${RESOURCE_BASE_URL}?dos_id=${encodeRegistryComponent(dosId)}&$limit=1`;
  const rows = await registryFetch({
    url,
    observer: config.observer,
    signal: config.signal,
    init: { headers: { Accept: "application/json" } },
    isExpectedShape: isNyDosRows,
    wrapRequestError: (cause) =>
      new NyDosRequestError(
        url,
        "New York Active Corporations lookup request failed",
        { cause },
      ),
    wrapParseError: (response, cause) =>
      new NyDosAPIError({
        message:
          "New York Active Corporations lookup returned a non-JSON response",
        httpStatus: response.status,
        cause,
      }),
    wrapShapeError: (response) =>
      new NyDosAPIError({
        message:
          "New York Active Corporations lookup returned an unexpected response shape",
        httpStatus: response.status,
      }),
    onErrorResponse: (response) => throwNyDosApiError("lookup", response),
  });
  return rows ?? [];
};

/**
 * Look up an active New York corporation by exact DOS ID in the
 * monthly Active Corporations snapshot (dataset n9v6-gdp6).
 *
 * @returns The corporation record with the snapshot date, or `null`
 *   if the DOS ID is absent from the active snapshot.
 * @throws {NyDosValidationError} if the DOS ID fails shape validation.
 * @throws {NyDosAPIError} on dataset API errors.
 * @throws {NyDosRequestError} on network failures.
 */
export const lookupByDosId = async (
  dosId: string,
  config: RegistryClientOptions,
): Promise<NyDosCorporation | null> => {
  if (!validateDosId(dosId)) {
    throw new NyDosValidationError(`Invalid DOS ID: ${dosId}`);
  }

  const normalized = normalizeDosId(dosId);
  const [metadata, rows] = await Promise.all([
    fetchSnapshotMetadata(config),
    fetchRowsByDosId(normalized, config),
  ]);
  const raw = rows.at(0);
  if (!raw || raw.dos_id !== normalized) {
    return null;
  }

  const registryUrl = `${RESOURCE_BASE_URL}?dos_id=${encodeRegistryComponent(normalized)}`;
  return parseNyDosRow(raw, parseSnapshotDate(metadata), registryUrl);
};
