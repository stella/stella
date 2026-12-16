import { Result } from "better-result";
import { Temporal } from "temporal-polyfill/full";

import { encodeRegistryComponent } from "../shared/encode-registry-component.js";
import {
  hasOptionalNullableString,
  hasOptionalString,
  isOptionalArrayOf,
  isRecord,
} from "../shared/guards.js";
import {
  performRegistryRequest,
  readRegistryJson,
  type RegistryClientOptions,
} from "../shared/http.js";
import { clampSearchLimit } from "../shared/search.js";
import {
  AresAPIError,
  AresRequestError,
  AresTooBroadError,
  AresValidationError,
} from "./errors.js";
import {
  aresSubjectIco,
  enrichWithVr,
  parseResRecord,
  parseSearchEntry,
  parseSubjectRecord,
} from "./parse.js";
import {
  type AresRzpEnrichment,
  isRzpResponse,
  parseRzpResponse,
} from "./rzp.js";
import type {
  AresCompany,
  AresErrorResponse,
  AresResResponse,
  AresSearchResponse,
  AresSearchResult,
  AresSubjectRecord,
  AresVrResponse,
} from "./types.js";
import { normalizeIco, validateIco } from "./validation.js";

const BASE = "https://ares.gov.cz/ekonomicke-subjekty-v-be/rest";

const RES_URL = `${BASE}/ekonomicke-subjekty-res`;
const RZP_REQUEST_TIMEOUT_MS = 4000;
const RZP_URL = `${BASE}/ekonomicke-subjekty-rzp`;
const VR_URL = `${BASE}/ekonomicke-subjekty-vr`;
const SUBJECT_URL = `${BASE}/ekonomicke-subjekty`;
const SEARCH_URL = `${SUBJECT_URL}/vyhledat`;

const DEFAULT_SEARCH_LIMIT = 50;
// ARES documents `pocet` as a plain non-negative integer with no
// published upper bound. Mirror the brreg/gcis/prh/orsr ceiling so a
// runaway caller cannot ask ARES for an unbounded result page.
const MAX_SEARCH_LIMIT = 100;

// ---------------------------------------------------------------------------
// Internal fetch helpers
// ---------------------------------------------------------------------------

const isOptionalStringArray = (value: unknown): boolean =>
  value === undefined ||
  (Array.isArray(value) && value.every((item) => typeof item === "string"));

const isOptionalRecordArray = (value: unknown): boolean =>
  value === undefined || (Array.isArray(value) && value.every(isRecord));

const isAresAddress = (value: unknown): boolean =>
  value === undefined ||
  (isRecord(value) &&
    [
      "nazevUlice",
      "cisloOrientacniPismeno",
      "nazevCastiObce",
      "nazevMestskehoObvodu",
      "nazevObce",
      "pscTxt",
      "nazevOkresu",
      "nazevStatu",
      "textovaAdresa",
    ].every((key) => hasOptionalNullableString(value, key)) &&
    ["cisloDomovni", "cisloOrientacni", "psc"].every(
      (key) =>
        value[key] === undefined ||
        value[key] === null ||
        typeof value[key] === "number",
    ));

const isAresValueEntry = (value: unknown): boolean =>
  isRecord(value) &&
  hasOptionalString(value, "hodnota") &&
  hasOptionalString(value, "datumVymazu");

const isAresNameEntry = (value: unknown): boolean =>
  isRecord(value) &&
  typeof value["hodnota"] === "string" &&
  hasOptionalString(value, "datumVymazu");

const isAresAddressEntry = (value: unknown): boolean =>
  isRecord(value) &&
  hasOptionalString(value, "datumVymazu") &&
  isAresAddress(value["adresa"]);

const isAresPhysicalPerson = (value: unknown): boolean =>
  value === undefined ||
  (isRecord(value) &&
    ["titulPredJmenem", "jmeno", "prijmeni", "titulZaJmenem"].every((key) =>
      hasOptionalString(value, key),
    ));

const isAresLegalPerson = (value: unknown): boolean =>
  value === undefined ||
  (isRecord(value) &&
    hasOptionalString(value, "obchodniJmeno") &&
    isAresAddress(value["adresa"]));

const isAresPerson = (value: unknown): boolean =>
  value === undefined ||
  (isRecord(value) &&
    isAresPhysicalPerson(value["fyzickaOsoba"]) &&
    isAresLegalPerson(value["pravnickaOsoba"]) &&
    hasOptionalString(value, "nazevAngazma"));

const isAresMembership = (value: unknown): boolean =>
  value === undefined ||
  (isRecord(value) &&
    (value["clenstvi"] === undefined ||
      (isRecord(value["clenstvi"]) &&
        hasOptionalString(value["clenstvi"], "vznikClenstvi"))) &&
    (value["funkce"] === undefined ||
      (isRecord(value["funkce"]) &&
        hasOptionalString(value["funkce"], "nazev"))));

const isAresMember = (value: unknown): boolean =>
  isRecord(value) &&
  hasOptionalString(value, "datumVymazu") &&
  hasOptionalString(value, "nazevAngazma") &&
  isAresPhysicalPerson(value["fyzickaOsoba"]) &&
  isAresLegalPerson(value["pravnickaOsoba"]) &&
  isAresPerson(value["osoba"]) &&
  isAresMembership(value["clenstvi"]) &&
  isAresAddress(value["adresa"]);

const isAresBody = (value: unknown): boolean =>
  isRecord(value) &&
  hasOptionalString(value, "datumVymazu") &&
  hasOptionalString(value, "nazevOrganu") &&
  isOptionalArrayOf(value["clenoveOrganu"], isAresMember) &&
  isOptionalArrayOf(value["zpusobJednani"], isAresValueEntry);

const isAresCourtFile = (value: unknown): boolean =>
  isRecord(value) &&
  ["soud", "oddil", "datumVymazu"].every((key) =>
    hasOptionalString(value, key),
  ) &&
  (value["vlozka"] === undefined ||
    typeof value["vlozka"] === "string" ||
    typeof value["vlozka"] === "number");

const isAresCapital = (value: unknown): boolean =>
  isRecord(value) &&
  hasOptionalString(value, "datumVymazu") &&
  (value["vklad"] === undefined ||
    (isRecord(value["vklad"]) &&
      hasOptionalString(value["vklad"], "hodnota") &&
      hasOptionalString(value["vklad"], "typObnos")));

const isAresResRecord = (
  value: unknown,
): value is AresResResponse["zaznamy"][number] =>
  isRecord(value) &&
  typeof value["ico"] === "string" &&
  typeof value["obchodniJmeno"] === "string" &&
  typeof value["primarniZaznam"] === "boolean" &&
  isAresAddress(value["sidlo"]) &&
  ["pravniForma", "datumVzniku", "datumZapisu"].every((key) =>
    hasOptionalString(value, key),
  ) &&
  isOptionalStringArray(value["czNace"]);

const isAresResResponse = (value: unknown): value is AresResResponse =>
  isRecord(value) &&
  typeof value["icoId"] === "string" &&
  Array.isArray(value["zaznamy"]) &&
  value["zaznamy"].every(isAresResRecord);

const isAresSubjectSourceDetail = (value: unknown): boolean =>
  isRecord(value) &&
  ["pravniForma", "pravniFormaRos", "datovyZdroj"].every((key) =>
    hasOptionalString(value, key),
  );

const isOptionalStringRecord = (value: unknown): boolean =>
  value === undefined ||
  (isRecord(value) &&
    Object.values(value).every((entry) => typeof entry === "string"));

const isAresSubjectRecord = (value: unknown): value is AresSubjectRecord =>
  isRecord(value) &&
  (typeof value["ico"] === "string" ||
    ((value["ico"] === undefined || value["ico"] === null) &&
      typeof value["icoId"] === "string")) &&
  hasOptionalString(value, "icoId") &&
  typeof value["obchodniJmeno"] === "string" &&
  isAresAddress(value["sidlo"]) &&
  [
    "pravniForma",
    "pravniFormaRos",
    "datumVzniku",
    "datumZaniku",
    "primarniZdroj",
  ].every((key) => hasOptionalString(value, key)) &&
  isOptionalStringArray(value["czNace"]) &&
  isOptionalStringRecord(value["seznamRegistraci"]) &&
  isOptionalArrayOf(value["dalsiUdaje"], isAresSubjectSourceDetail);

const isAresVrRecord = (
  value: unknown,
): value is AresVrResponse["zaznamy"][number] =>
  isRecord(value) &&
  typeof value["primarniZaznam"] === "boolean" &&
  isOptionalArrayOf(value["obchodniJmeno"], isAresNameEntry) &&
  isOptionalRecordArray(value["ico"]) &&
  isOptionalArrayOf(value["adresy"], isAresAddressEntry) &&
  (value["pravniForma"] === undefined ||
    typeof value["pravniForma"] === "string" ||
    isOptionalRecordArray(value["pravniForma"])) &&
  isOptionalArrayOf(value["spisovaZnacka"], isAresCourtFile) &&
  isOptionalArrayOf(value["zakladniKapital"], isAresCapital) &&
  isOptionalArrayOf(value["statutarniOrgany"], isAresBody) &&
  isOptionalArrayOf(value["ostatniOrgany"], isAresBody) &&
  isOptionalArrayOf(value["datumVzniku"], isAresValueEntry) &&
  hasOptionalString(value, "datumZapisu");

const isAresVrResponse = (value: unknown): value is AresVrResponse =>
  isRecord(value) &&
  typeof value["icoId"] === "string" &&
  Array.isArray(value["zaznamy"]) &&
  value["zaznamy"].every(isAresVrRecord) &&
  hasOptionalString(value, "stavSubjektu");

const isAresSearchEntry = (
  value: unknown,
): value is AresSearchResponse["ekonomickeSubjekty"][number] =>
  isRecord(value) &&
  (value["ico"] === undefined || typeof value["ico"] === "string") &&
  typeof value["obchodniJmeno"] === "string" &&
  isAresAddress(value["sidlo"]);

const isAresSearchResponse = (value: unknown): value is AresSearchResponse =>
  isRecord(value) &&
  typeof value["pocetCelkem"] === "number" &&
  Array.isArray(value["ekonomickeSubjekty"]) &&
  value["ekonomickeSubjekty"].every(isAresSearchEntry);

const parseErrorBody = (value: unknown): AresErrorResponse => {
  if (!isRecord(value)) {
    return {};
  }
  const result: AresErrorResponse = {};
  if (typeof value["kod"] === "string") {
    result.kod = value["kod"];
  }
  if (typeof value["subKod"] === "string") {
    result.subKod = value["subKod"];
  }
  if (typeof value["popis"] === "string") {
    result.popis = value["popis"];
  }
  return result;
};

const handleAresError = async (
  response: Response,
  url: string,
  signal?: AbortSignal,
): Promise<never> => {
  let body: AresErrorResponse = {};
  try {
    body = parseErrorBody(await response.json());
  } catch {
    signal?.throwIfAborted();
    // non-JSON error body; leave defaults
  }

  if (
    response.status === 400 &&
    body.subKod === "VYSTUP_PRILIS_MNOHO_VYSLEDKU"
  ) {
    throw new AresTooBroadError(url);
  }

  throw new AresAPIError({
    message: `ARES ${response.status}: ${body.popis ?? response.statusText}`,
    httpStatus: response.status,
    aresCode: body.kod ?? null,
    aresDescription: body.popis ?? null,
  });
};

const readAresJson = async <T>(
  response: Response,
  isExpectedShape: (value: unknown) => value is T,
  signal?: AbortSignal,
): Promise<T> =>
  await readRegistryJson({
    response,
    signal,
    isExpectedShape,
    wrapParseError: (cause) =>
      new AresAPIError({
        message: "ARES returned a non-JSON response",
        httpStatus: response.status,
        cause,
      }),
    wrapShapeError: () =>
      new AresAPIError({
        message: "ARES returned an unexpected response shape",
        httpStatus: response.status,
      }),
  });

type AresGetOptions<T> = RegistryClientOptions & {
  url: string;
  isExpectedShape: (value: unknown) => value is T;
  timeoutMs?: number;
};

const aresGet = async <T>({
  url,
  isExpectedShape,
  timeoutMs,
  signal,
  observer,
}: AresGetOptions<T>): Promise<T | null> => {
  const response = await performRegistryRequest({
    url,
    observer,
    init: { headers: { Accept: "application/json" } },
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    signal,
    wrapRequestError: (cause) =>
      new AresRequestError(url, "ARES request failed", { cause }),
  });

  if (response.status === 404) {
    let body: AresErrorResponse = {};
    try {
      body = parseErrorBody(await response.json());
    } catch {
      signal?.throwIfAborted();
      // ignore
    }
    if (body.kod === "NENALEZENO") {
      return null;
    }
    throw new AresAPIError({
      message: `ARES 404: ${body.popis ?? "Not found"}`,
      httpStatus: 404,
      aresCode: body.kod ?? null,
      aresDescription: body.popis ?? null,
    });
  }

  if (!response.ok) {
    await handleAresError(response, url, signal);
  }

  return readAresJson(response, isExpectedShape, signal);
};

type AresPostOptions<T> = AresGetOptions<T> & {
  payload: unknown;
};

const aresPost = async <T>({
  url,
  payload,
  isExpectedShape,
  signal,
  observer,
}: AresPostOptions<T>): Promise<T> => {
  const response = await performRegistryRequest({
    url,
    observer,
    init: {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    },
    signal,
    wrapRequestError: (cause) =>
      new AresRequestError(url, "ARES request failed", { cause }),
  });

  if (!response.ok) {
    await handleAresError(response, url, signal);
  }

  return readAresJson(response, isExpectedShape, signal);
};

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export const RZP_REQUEST_RESERVATION = {
  RESERVED: "reserved",
  LIMIT_REACHED: "limit_reached",
  BUDGET_UNAVAILABLE: "budget_unavailable",
} as const;

type RzpRequestReservation =
  (typeof RZP_REQUEST_RESERVATION)[keyof typeof RZP_REQUEST_RESERVATION];

export type LookupOptions = RegistryClientOptions & {
  /**
   * Whether to fetch VR (commercial register) data for enrichment.
   * Adds statutory bodies, share capital, court file, acting clause.
   * @default true
   */
  includeVr?: boolean;
  /** Observe a recoverable failure of the optional VR enrichment request. */
  onVrError?: (error: AresAPIError | AresRequestError) => void;
  /** Opt into trade-register enrichment with the caller's outbound budget. */
  rzp?: {
    reserveRequest: () => Promise<RzpRequestReservation>;
    onError?: (httpStatus: number | null) => void;
  };
};

type RzpLookupOptions = {
  ico: string;
  budget: NonNullable<LookupOptions["rzp"]>;
  observer: LookupOptions["observer"];
  signal: AbortSignal;
};

const lookupRzp = async ({
  ico,
  budget,
  observer,
  signal,
}: RzpLookupOptions): Promise<AresRzpEnrichment> => {
  signal.throwIfAborted();
  if ((await budget.reserveRequest()) !== RZP_REQUEST_RESERVATION.RESERVED) {
    return { status: "unavailable" };
  }
  const response = await Result.tryPromise({
    try: async () =>
      await aresGet({
        url: `${RZP_URL}/${encodeRegistryComponent(ico)}`,
        isExpectedShape: isRzpResponse,
        timeoutMs: RZP_REQUEST_TIMEOUT_MS,
        signal,
        observer,
      }),
    catch: (error) => error,
  });
  if (response.isErr()) {
    signal.throwIfAborted();
    const error = response.error;
    if (error instanceof AresAPIError || error instanceof AresRequestError) {
      // Upstream errors can echo response content. Report only the status.
      budget.onError?.(error instanceof AresAPIError ? error.httpStatus : null);
      return { status: "unavailable" };
    }
    throw error;
  }
  if (response.value && response.value.icoId !== ico) {
    budget.onError?.(null);
    return { status: "unavailable" };
  }
  return parseRzpResponse(
    response.value,
    Temporal.Now.plainDateISO("Europe/Prague").toString(),
  );
};

/**
 * Read the basic subject record, which covers every source register ARES
 * aggregates. Used for subjects RES does not hold.
 */
const lookupSubjectRecord = async (
  ico: string,
  options: RegistryClientOptions,
): Promise<AresCompany | null> => {
  const subject = await aresGet({
    url: `${SUBJECT_URL}/${encodeRegistryComponent(ico)}`,
    isExpectedShape: isAresSubjectRecord,
    signal: options.signal,
    observer: options.observer,
  });
  // A record for a different subject is never attributed to the request.
  if (!subject || aresSubjectIco(subject) !== ico) {
    return null;
  }
  return parseSubjectRecord(subject);
};

/**
 * Look up a Czech economic subject by IČO.
 *
 * Reads the RES record. RES does not hold every subject ARES lists (trusts,
 * for example, are only in ROS), so when RES has no record the basic
 * subject record, the same record kind the name search returns, is read
 * instead; `source` says which register the base record came from. If
 * `includeVr` is true (default), the VR register is fetched in parallel and
 * its richer data merged.
 *
 * @returns The company data, or `null` if ARES does not know the IČO.
 * @throws {AresValidationError} if the IČO fails checksum validation
 * @throws {AresAPIError} on ARES API errors
 * @throws {AresRequestError} on network failures
 */
export const lookupByIco = async (
  ico: string,
  options: LookupOptions,
): Promise<AresCompany | null> => {
  const normalized = normalizeIco(ico);

  if (!validateIco(normalized)) {
    throw new AresValidationError(`Invalid IČO: ${ico}`);
  }

  const includeVr = options.includeVr ?? true;
  const enrichmentController = new AbortController();
  const enrichmentSignal = options.signal
    ? AbortSignal.any([options.signal, enrichmentController.signal])
    : enrichmentController.signal;

  // Fetch RES (always) and VR (optionally, in parallel)
  const resPromise = aresGet({
    url: `${RES_URL}/${encodeRegistryComponent(normalized)}`,
    isExpectedShape: isAresResResponse,
    signal: options.signal,
    observer: options.observer,
  });
  const vrPromise = includeVr
    ? aresGet({
        url: `${VR_URL}/${encodeRegistryComponent(normalized)}`,
        isExpectedShape: isAresVrResponse,
        signal: enrichmentSignal,
        observer: options.observer,
      })
    : null;

  // Attach both handlers immediately so an optional VR rejection is observed,
  // while allowing the required RES request to fail without waiting for VR.
  const vrResultPromise = (vrPromise ?? Promise.resolve(null))
    .then((value) => ({ status: "fulfilled" as const, value }))
    .catch((error: unknown) => ({
      status: "rejected" as const,
      reason: error,
    }));
  try {
    const resData = await resPromise;
    const primaryRecord = resData?.zaznamy.find((z) => z.primarniZaznam);
    const company = primaryRecord
      ? parseResRecord(primaryRecord)
      : await lookupSubjectRecord(normalized, options);

    if (!company) {
      return null;
    }

    const [enriched, rzp] = await Promise.all([
      vrResultPromise.then((vrResult) => {
        if (!includeVr) {
          return company;
        }
        if (vrResult.status === "rejected") {
          options.signal?.throwIfAborted();
          if (
            vrResult.reason instanceof AresAPIError ||
            vrResult.reason instanceof AresRequestError
          ) {
            options.onVrError?.(vrResult.reason);
            return { ...company, vrEnrichmentStatus: "unavailable" } as const;
          }
          throw vrResult.reason;
        }
        if (!vrResult.value) {
          return { ...company, vrEnrichmentStatus: "not_found" } as const;
        }
        return enrichWithVr(company, vrResult.value);
      }),
      options.rzp
        ? lookupRzp({
            ico: normalized,
            budget: options.rzp,
            observer: options.observer,
            signal: enrichmentSignal,
          })
        : company.rzp,
    ]);
    options.signal?.throwIfAborted();
    return { ...enriched, rzp };
  } finally {
    // Stop parallel enrichment if the base record cannot be read or no
    // source holds the subject.
    enrichmentController.abort();
  }
};

export type SearchOptions = RegistryClientOptions & {
  /** Maximum number of results. @default 50 */
  limit?: number;
};

/**
 * Search for Czech economic subjects by company name.
 *
 * @returns A list of matching companies (may be empty).
 * @throws {AresTooBroadError} if the search is too broad
 * @throws {AresAPIError} on ARES API errors
 * @throws {AresRequestError} on network failures
 */
export const searchByName = async (
  name: string,
  options: SearchOptions,
): Promise<AresSearchResult[]> => {
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    throw new AresValidationError("Search name must not be empty");
  }

  const requestedLimit = options.limit ?? DEFAULT_SEARCH_LIMIT;
  const limit = clampSearchLimit(requestedLimit, MAX_SEARCH_LIMIT);

  const payload = {
    obchodniJmeno: trimmed,
    start: 0,
    pocet: limit,
  };

  const data = await aresPost({
    url: SEARCH_URL,
    payload,
    isExpectedShape: isAresSearchResponse,
    signal: options.signal,
    observer: options.observer,
  });

  return data.ekonomickeSubjekty.flatMap((entry) =>
    entry.ico ? [parseSearchEntry(entry)] : [],
  );
};
