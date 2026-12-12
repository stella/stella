import { Result } from "better-result";

import type {
  BUSINESS_REGISTRY_SEARCH_CAPABILITIES,
  BusinessRegistryLookupDetail,
  BusinessRegistrySlug,
} from "@stll/api-contract";
// Shared backend dispatch for business-registry lookups.
//
// Single source of truth for the per-registry "this is how you look
// something up here" behaviour. Both the REST endpoint
// (`/contacts/business-registries`) and the chat tool
// (`business_registry_lookup`) drive their lookups through
// `executeRegistryLookup` so the two surfaces never drift in error
// mapping, normalisation, or shape detection.
import {
  type AresAddress,
  AresAPIError,
  type AresCompany,
  AresRequestError,
  type AresSearchResult,
  AresTooBroadError,
  AresValidationError,
  lookupByIco,
  normalizeIco,
  searchByName as searchAresByName,
} from "@stll/business-registries/ares";
import {
  BrregAPIError,
  type BrregEntity,
  BrregRequestError,
  type BrregSearchResult,
  BrregTooBroadError,
  BrregValidationError,
  lookupByOrgnr,
  normalizeOrgnr,
  searchByName as searchBrregByName,
} from "@stll/business-registries/brreg";
import {
  buildCompaniesHouseSectionRequest,
  CompaniesHouseAPIError,
  CompaniesHouseAuthError,
  companiesHouseChargesPage,
  type CompaniesHouseCompany,
  companiesHouseOfficersPage,
  type CompaniesHousePage,
  companiesHousePscPage,
  companiesHousePscStatementsPage,
  CompaniesHouseRequestError,
  type CompaniesHouseSearchResult,
  CompaniesHouseValidationError,
  lookupByCompanyNumber,
  normalizeCompanyNumber,
  searchByName as searchCompaniesHouseByName,
} from "@stll/business-registries/companies-house";
import {
  DenueAPIError,
  DenueAuthError,
  type DenueEstablishment,
  DenueRequestError,
  type DenueSearchResult,
  DenueValidationError,
  lookupByEstablishmentId,
  normalizeEstablishmentId,
  searchByName as searchDenueByName,
} from "@stll/business-registries/denue";
import {
  EdgarAPIError,
  type EdgarCompany,
  EdgarRequestError,
  EdgarValidationError,
  lookupByCik,
  normalizeCik,
} from "@stll/business-registries/edgar";
import {
  classifyEruQuery,
  ERU_MAX_DETAIL_READS,
  EruAPIError,
  type EruLicence,
  type EruLicenceSearchResult,
  EruRateLimitedError,
  EruRequestError,
  EruSourceRefusedError,
  EruTooBroadError,
  EruUnavailableError,
  EruValidationError,
  isLicenceNumberShape as isEruLicenceNumberShape,
} from "@stll/business-registries/eru";
import {
  GcisAPIError,
  type GcisCompany,
  GcisRequestError,
  type GcisSearchResult,
  GcisValidationError,
  lookupByTaxId,
  normalizeTaxId,
  searchByName as searchGcisByName,
} from "@stll/business-registries/gcis";
import {
  KrsAPIError,
  type KrsEntity,
  type KrsFullDetails,
  KrsRequestError,
  KrsValidationError,
  lookupByKrsNumber,
  lookupFullByKrsNumber,
  normalizeKrsNumber,
} from "@stll/business-registries/krs";
import {
  lookupByIco as lookupOrsrByIco,
  lookupFullRecordByIco as lookupOrsrFullRecordByIco,
  normalizeIco as normalizeOrsrIco,
  type OrsrAddress,
  OrsrAPIError,
  type OrsrCompany,
  type OrsrFullRecord,
  OrsrRequestError,
  OrsrSourceRefusedError,
  OrsrValidationError,
  validateIco as validateOrsrIco,
} from "@stll/business-registries/orsr";
import {
  lookupByBusinessId,
  normalizeBusinessId,
  PrhAPIError,
  type PrhCompany,
  PrhRequestError,
  type PrhSearchResult,
  PrhValidationError,
  searchByName as searchPrhByName,
} from "@stll/business-registries/prh";
import {
  hasCanonicalShape as hasRechercheEntreprisesShape,
  lookupBySiren,
  lookupBySiret,
  normalizeSiren,
  RechercheEntreprisesAPIError,
  type RechercheEntreprisesCompany,
  RechercheEntreprisesRequestError,
  type RechercheEntreprisesSearchResult,
  RechercheEntreprisesValidationError,
  searchByName as searchRechercheEntreprisesByName,
} from "@stll/business-registries/recherche-entreprises";
import {
  entityUrl as rpoEntityUrl,
  isIcoShape as isRpoIcoShape,
  lookupByIco as lookupRpoByIco,
  normalizeIco as normalizeRpoIco,
  observeRegistryRequest,
  type RpoAddress,
  RpoAPIError,
  type RpoEntity,
  RpoRequestError,
  type RpoSearchResult,
  RpoValidationError,
  searchByName as searchRpoByName,
} from "@stll/business-registries/rpo";
import type { RegistryRequestObservation } from "@stll/business-registries/shared/request-observer";
import {
  lookupByDosId,
  normalizeDosId,
  NyDosAPIError,
  type NyDosCorporation,
  NyDosRequestError,
  NyDosValidationError,
} from "@stll/business-registries/us-ny-dos";
import {
  isKnownVatCountry,
  parseVatNumber,
  validateVat,
  ViesAPIError,
  ViesRequestError,
  type ViesValidation,
  ViesValidationError,
} from "@stll/business-registries/vies";
import { PUBLISHER_GATES } from "@stll/case-law-ingestion-core/publisher-gates";
import { withTimeout } from "@stll/concurrency/with-timeout";
import type { CountryCode } from "@stll/country-codes";
import { classifyFailure } from "@stll/errors";
import {
  type GleifCompany,
  isGleifLei,
  lookupGleifCompany,
  searchGleifCompanies,
} from "@stll/registry-protocols/gleif";
import type { RegistryFailure } from "@stll/registry-protocols/transport";
import {
  type FdicInstitution,
  isFdicCertificate,
  lookupFdicInstitution,
  searchFdicInstitutions,
} from "@stll/registry-protocols/us-fdic";
import { sha256Hex } from "@stll/sha256/bun";

import { captureError } from "@/api/lib/analytics/capture";
import { safeOutboundFetchBytes } from "@/api/lib/auth/authorized-outbound-fetch";
import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { SafeId } from "@/api/lib/branded-types";
import { reserveAresRzpRequest } from "@/api/lib/business-registries/ares-rzp-budget";
import { normalizeRegisteredCompanyName } from "@/api/lib/business-registries/company-name";
import {
  type EruCallError,
  lookupEruLicence,
  searchEruLicences,
} from "@/api/lib/business-registries/eru-lookup";
import {
  type RegistryFacilityFilter,
  toEruFacilityFilter,
} from "@/api/lib/business-registries/facility-filter";
import {
  lookupNbsLicences,
  type NbsLicenceSection,
} from "@/api/lib/business-registries/nbs-licences";
import { reserveOrsrRequest } from "@/api/lib/business-registries/orsr-lookup-budget";
import { reserveKrsEnrichmentRequest } from "@/api/lib/business-registries/pl-request-budget";
import { authorizedRegistryTransport } from "@/api/lib/business-registries/public-registry-transport";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import {
  abortableSleep,
  createPublisherRequestSlot,
  publisherGateReserves,
} from "@/api/lib/rate-limit/publisher-request-gate";
import { searchWeb } from "@/api/lib/web-search/search";
import type { WebSearchRequestObserver } from "@/api/lib/web-search/search";
import type { WebSearchProvider } from "@/api/lib/web-search/types";

export { BUSINESS_REGISTRY_SLUGS } from "@stll/api-contract";
export type { BusinessRegistrySlug } from "@stll/api-contract";

/** Reuse the classified RPO adapter for exact company identity checks. */
export { lookupRpoByIco };
export const parseRpoIco = (input: string): string | null =>
  isRpoIcoShape(input) ? normalizeRpoIco(input) : null;

// ---------------------------------------------------------------------------
// Jurisdiction codes
//
// VIES and GLEIF use regional and global routing codes. Keep these out
// of the ISO country-code vocabulary used elsewhere.
// ---------------------------------------------------------------------------

const EU_PSEUDO_JURISDICTION = "EU" as const;
const WORLD_PSEUDO_JURISDICTION = "001" as const;
export type RegistryJurisdictionCode =
  | CountryCode
  | typeof EU_PSEUDO_JURISDICTION
  | typeof WORLD_PSEUDO_JURISDICTION;

// ---------------------------------------------------------------------------
// Normalised cross-registry shapes
// ---------------------------------------------------------------------------

type BusinessRegistryAddress = {
  line1: string | null;
  line2: string | null;
  postalCode: string | null;
  city: string | null;
  region: string | null;
  country: string | null;
  textAddress: string | null;
};

export type BusinessRegistryHit = {
  registry: BusinessRegistrySlug;
  id: string;
  name: string;
  legalForm: string | null;
  address: BusinessRegistryAddress | null;
  registryUrl: string;
  /**
   * Adapter-specific enrichment beyond the cross-registry baseline.
   * Present on canonical-ID lookups (where the upstream returns the
   * full entity) and absent on name-search hits (where the upstream
   * only returns a thin row). The chat tool surfaces `details` to the
   * model so it can answer questions about statutory bodies, court
   * files, industry codes, etc. — the cross-registry top-level fields
   * stay stable for callers that only need the baseline.
   *
   * Discriminated on `registry` so per-adapter narrowing yields the
   * typed upstream payload. Add a new branch each time a registry
   * adapter lands; the `BusinessRegistrySlug` union forces the
   * compiler to flag the missing case.
   */
  details?: BusinessRegistryHitDetails;
  provenance?: {
    identifierSource: "web-search";
    recordSource: "official-registry";
  };
};

type NameSearchCandidateFailure = {
  id: string;
  reason: "no-official-record" | "name-mismatch";
  officialName?: string;
};

type BusinessRegistryHitDetails =
  | { registry: "ares"; company: AresCompany }
  | { registry: "brreg"; entity: BrregEntity }
  | {
      registry: "companies-house";
      company: CompaniesHouseCompany;
      full?: Awaited<ReturnType<typeof readCompaniesHouseFull>>;
    }
  | { registry: "denue"; establishment: DenueEstablishment }
  | { registry: "edgar"; company: EdgarCompany }
  | { registry: "eru"; licence: EruLicence }
  | { registry: "gcis"; company: GcisCompany }
  | { registry: "gleif"; company: GleifCompany }
  | { registry: "us-fdic"; institution: FdicInstitution }
  | { registry: "us-ny-dos"; corporation: NyDosCorporation }
  | { registry: "krs"; entity: KrsEntity; full?: KrsFullDetails }
  | { registry: "orsr"; detail: "standard"; company: OrsrCompany }
  | ({ registry: "orsr"; detail: "full" } & OrsrFullRecord)
  | { registry: "prh"; company: PrhCompany }
  | { registry: "recherche-entreprises"; company: RechercheEntreprisesCompany }
  | { registry: "rpo"; entity: RpoEntity; nbsLicences?: NbsLicenceSection }
  | { registry: "vies"; validation: ViesValidation };

type MissingBusinessRegistryHitDetails = Exclude<
  BusinessRegistrySlug,
  BusinessRegistryHitDetails["registry"]
>;
type ExtraBusinessRegistryHitDetails = Exclude<
  BusinessRegistryHitDetails["registry"],
  BusinessRegistrySlug
>;

true satisfies [
  MissingBusinessRegistryHitDetails,
  ExtraBusinessRegistryHitDetails,
] extends [never, never]
  ? true
  : never;

export type RegistryLookupResponse =
  | {
      type: "lookup";
      registry: BusinessRegistrySlug;
      hit: BusinessRegistryHit | null;
    }
  | {
      type: "search";
      registry: BusinessRegistrySlug;
      hits: BusinessRegistryHit[];
      /**
       * Matches the register withholds and this answer does not return. Set
       * only when there are some, with `withheldNote` saying why. Matches
       * past the caller's `limit` are left out and not counted here.
       */
      withheldMatches?: number;
      withheldNote?: string;
    }
  | {
      type: "name-search-not-found";
      registry: BusinessRegistrySlug;
      candidates: NameSearchCandidateFailure[];
    }
  | {
      type: "name-search-unavailable";
      registry: BusinessRegistrySlug;
      reason: "web-search-unavailable";
    };

// ---------------------------------------------------------------------------
// Per-registry handler shape
// ---------------------------------------------------------------------------

/** Agent-facing wording of the lookup `detail` input, shared by every tool. */
export const LOOKUP_DETAIL_DESCRIPTION =
  "Full adds history, filings, linked people, KRS representation, RPO NBS licences, ARES RŽP trade licences, Companies House officers, PSCs and charges, GLEIF accounting parents, FDIC history and regulator. Default: standard.";

const RPO_REGISTRY_GUIDANCE = "Use rpo for ordinary Slovak company lookups.";
const ORSR_REGISTRY_GUIDANCE =
  "Select orsr only for full commercial-register history or filing metadata (IČO and detail full).";
export const SLOVAK_REGISTRY_GUIDANCE = `${RPO_REGISTRY_GUIDANCE} ${ORSR_REGISTRY_GUIDANCE}`;
const ERU_REGISTRY_GUIDANCE = `Select eru for Czech energy licences by IČO, licence number or holder name prefix. Up to ${2 + ERU_MAX_DETAIL_READS} requests per call, at most ${ERU_MAX_DETAIL_READS} licence details; an informational extract.`;

/** Why an energy licence search counts matches it does not return. */
export const ERU_WITHHELD_MATCHES_NOTE =
  "The register withholds natural-person holders, so their licences are counted and not returned.";
const GLEIF_REGISTRY_GUIDANCE =
  "Select gleif for an LEI or legal name worldwide.";
const FDIC_REGISTRY_GUIDANCE = "Select us-fdic for FDIC-insured banks.";
const NY_DOS_REGISTRY_GUIDANCE =
  "Select us-ny-dos for a New York corporation by DOS ID in the Active Corporations snapshot.";

export const describeRegistrySelection = (
  slugs: readonly BusinessRegistrySlug[],
): string =>
  [
    "Business register to query.",
    slugs.includes("rpo") ? RPO_REGISTRY_GUIDANCE : "",
    slugs.includes("orsr") ? ORSR_REGISTRY_GUIDANCE : "",
    slugs.includes("eru") ? ERU_REGISTRY_GUIDANCE : "",
  ]
    .filter(Boolean)
    .join(" ");

/** An ordinary Slovak lookup must use RPO. A current ORSR extract needs its own request. */
export const validateRegistryLookupSelection = (
  registry: BusinessRegistrySlug,
  detail: BusinessRegistryLookupDetail | undefined,
  query: string | undefined,
  purpose?: "commercial-register-extract",
): HandlerError | undefined =>
  registry === "orsr" &&
  ((detail !== "full" && purpose !== "commercial-register-extract") ||
    !validateOrsrIco(normalizeOrsrIco(query ?? "")))
    ? new HandlerError({
        status: 400,
        code: "validation_error",
        message:
          purpose === "commercial-register-extract"
            ? "ORSR requires a valid Slovak IČO"
            : "ORSR requires a Slovak IČO and full detail",
        hint: SLOVAK_REGISTRY_GUIDANCE,
      })
    : undefined;

type RegistryLookupOptions = {
  observer: RegistryRequestObservation;
  /** The organization the lookup runs for; a shared allowance is split by it. */
  organizationId: SafeId<"organization">;
  /** A register is a third-party service: only a permit holder reaches it. */
  permit: ThirdPartyOutboundPermit;
  credential?: string | undefined;
  /** Registers without more to read answer `full` with their standard record. */
  detail?: BusinessRegistryLookupDetail | undefined;
};

type RegistryJurisdictionRole =
  | { type: "primary" }
  | {
      type: "explicit-only";
      /** When to select this registry explicitly. */
      guidance: string;
    };

type WebCandidateNameSearch = {
  /** Global matching is added by dispatch; declare only the canonical shape. */
  canonicalIdPattern: RegExp;
  normalizeCanonicalId: (input: string) => string;
  identifyingWords: string;
};

export type RegistryNameSearchFilters = {
  legalJurisdiction?: string | undefined;
  location?: string | undefined;
};

/** Name search: the hits, or with a register that withholds some matches, the hits and their count. */
type RegistryNameSearch = (
  input: string,
  options: {
    observer: RegistryRequestObservation;
    organizationId: SafeId<"organization">;
    permit: ThirdPartyOutboundPermit;
    limit?: number;
    searchFilters?: RegistryNameSearchFilters;
    credential?: string;
  },
) => Promise<BusinessRegistryHit[] | RegistrySearchHits | HandlerError>;

/**
 * A register's search answer: its hits, and the further matches it withholds
 * with the reason (`null` when it withholds none). Only the energy licence
 * register withholds matches today.
 */
type RegistrySearchHits = {
  hits: BusinessRegistryHit[];
  withheld: { matches: number; note: string } | null;
};

/** Search a register by its facility filter, with or without a query. */
type RegistryFacilitySearch = (
  query: string | undefined,
  facility: RegistryFacilityFilter,
  options: {
    observer: RegistryRequestObservation;
    organizationId: SafeId<"organization">;
    permit: ThirdPartyOutboundPermit;
    limit?: number | undefined;
  },
) => Promise<Result<RegistrySearchHits, unknown>>;

type RegistryNameSearchMembers<Slug extends BusinessRegistrySlug> =
  (typeof BUSINESS_REGISTRY_SEARCH_CAPABILITIES)[Slug]["nameSearch"] extends "native"
    ? { search: RegistryNameSearch; webCandidateNameSearch?: never }
    : (typeof BUSINESS_REGISTRY_SEARCH_CAPABILITIES)[Slug]["nameSearch"] extends "verified-web"
      ? { search: null; webCandidateNameSearch: WebCandidateNameSearch }
      : { search: null; webCandidateNameSearch?: never };

type RegistryHandlerBase<Slug extends BusinessRegistrySlug> = {
  /** Changes on credential rotation so cached preview failures cannot survive it. */
  cacheVersion?: string;
  /** Slug as it appears in the catalogue + the REST `?registry=` param. */
  slug: Slug;
  /**
   * Registry proper name for messages that a person or an agent reads
   * ("ARES", "Companies House"). Not translatable UI copy: these are the
   * registers' own names.
   */
  displayName: string;
  /**
   * Jurisdiction the registry covers. The chat tool uses this to
   * route a user-supplied jurisdiction to the right adapter
   * (CZ → ares, NO → brreg, EU → vies, ...).
   *
   * Usually an ISO 3166-1 alpha-2 country code. EU and 001 identify
   * the regional VIES and worldwide GLEIF sources.
   */
  country: RegistryJurisdictionCode;
  /**
   * Whether this is the jurisdiction's default register or an additional
   * one. Routing by jurisdiction alone (the chat tool without a `registry`,
   * the desktop default) resolves to the primary register; an explicit-only
   * register is reached by its slug. A jurisdiction has at most one primary.
   */
  jurisdictionRole: RegistryJurisdictionRole;
  /** Catalog slug used by `isNativeToolEnabledForOrg`. */
  nativeToolSlug: string;
  /**
   * True when the trimmed input has the *shape* of the registry's
   * canonical ID — e.g. eight digits for a Czech IČO, nine digits for
   * a Norwegian orgnr. Intentionally a cheap, permissive structural
   * check, NOT a full validator. Semantic validation (checksums,
   * country prefixes, etc.) belongs in `lookup`; bad-checksum inputs
   * surface as a `*ValidationError` → mapped to HTTP 400 by `mapError`.
   * Returning `false` here would fall through to `search`, which
   * silently swallows malformed IDs as empty name-search results.
   */
  isCanonicalId: (input: string) => boolean;
  /**
   * Search by the facility filter. Only registers that publish licensed
   * facilities define it; elsewhere a facility filter is refused.
   */
  facilitySearch?: RegistryFacilitySearch;
  /** Lookup by canonical ID. */
  lookup: (
    input: string,
    options: RegistryLookupOptions,
  ) => Promise<BusinessRegistryHit | HandlerError | null>;
  /** Deployment-level gate for adapters that require server config. */
  isDeployAvailable: (credential?: string) => boolean;
  /**
   * Translate per-registry tagged errors into HandlerError.
   *
   * A failure of the upstream register itself (its API answering
   * non-2xx, or the request never completing) must carry
   * `code: "upstream_unavailable"` alongside its 502. Consumers branch
   * on the code, not the status: the MCP envelope maps the code to a
   * retryable `upstream_unavailable` error and anything else with a 5xx
   * status to a generic, non-retryable `internal_error`, and the chat
   * boundary reads the same code as `transient` rather than
   * `server-defect`. A bare 502 therefore reports an unreachable
   * register as a fault in this codebase and tells the caller not to
   * retry something that is worth retrying.
   *
   * An operator-configuration failure (a missing or rejected API
   * credential) is deliberately not tagged: retrying cannot fix it.
   */
  mapError: (error: unknown) => HandlerError | null;
};

/** Handler shape derived from the contract's per-registry search capability. */
export type RegistryHandler<Slug extends BusinessRegistrySlug = never> = [
  Slug,
] extends [never]
  ? RegistryHandlerBase<BusinessRegistrySlug> & {
      search: RegistryNameSearch | null;
      webCandidateNameSearch?: WebCandidateNameSearch;
    }
  : Slug extends BusinessRegistrySlug
    ? RegistryHandlerBase<Slug> & RegistryNameSearchMembers<Slug>
    : never;

const isAlwaysDeployAvailable = (): boolean => true;

/**
 * Adapters whose clients return Results report a failure through the handler
 * contract, which rejects into the handler's `mapError`.
 */
const settleRegistryResult = <T>(result: Result<T, unknown>): T => {
  if (result.isErr()) {
    throw result.error;
  }
  return result.value;
};

const publicRegistryHandlerError = (failure: RegistryFailure): HandlerError =>
  failure.type === "validation"
    ? new HandlerError({
        status: 400,
        code: "validation_error",
        message: failure.message,
      })
    : new HandlerError({
        status: 502,
        code: "upstream_unavailable",
        retryable: true,
        ...(failure.type === "rate-limited" &&
        failure.retryAfterMs !== undefined
          ? { retryAfterMs: failure.retryAfterMs }
          : {}),
        message: failure.message,
      });

const mapPublicRegistryError = (error: unknown): HandlerError | null =>
  HandlerError.is(error) ? error : null;

const gleifCompanyToHit = (company: GleifCompany): BusinessRegistryHit => ({
  registry: "gleif",
  id: company.lei,
  name: company.name,
  legalForm: company.legalForm,
  address: company.address,
  registryUrl: company.registryUrl,
  details: { registry: "gleif", company },
});

const GLEIF_HANDLER: RegistryHandler<"gleif"> = {
  slug: "gleif",
  displayName: "GLEIF",
  country: WORLD_PSEUDO_JURISDICTION,
  jurisdictionRole: {
    type: "explicit-only",
    guidance: GLEIF_REGISTRY_GUIDANCE,
  },
  nativeToolSlug: "gleif",
  isCanonicalId: isGleifLei,
  lookup: async (input, { detail, observer, permit }) => {
    const result = await lookupGleifCompany(input, {
      ...(detail === undefined ? {} : { detail }),
      transport: authorizedRegistryTransport("gleif", permit, observer),
    });
    if (result.isErr()) {
      return publicRegistryHandlerError(result.error);
    }
    return result.value === null ? null : gleifCompanyToHit(result.value);
  },
  search: async (input, { observer, searchFilters, limit, permit }) => {
    const jurisdiction = searchFilters?.legalJurisdiction;
    const result = await searchGleifCompanies(input, {
      ...(jurisdiction === undefined ? {} : { jurisdiction }),
      ...(limit === undefined ? {} : { limit }),
      transport: authorizedRegistryTransport("gleif", permit, observer),
    });
    return result.isErr()
      ? publicRegistryHandlerError(result.error)
      : result.value.map(gleifCompanyToHit);
  },
  isDeployAvailable: isAlwaysDeployAvailable,
  mapError: mapPublicRegistryError,
};

const fdicInstitutionToHit = (
  institution: FdicInstitution,
): BusinessRegistryHit => ({
  registry: "us-fdic",
  id: institution.certificate,
  name: institution.name,
  legalForm: institution.legalForm,
  address: institution.address,
  registryUrl: institution.registryUrl,
  details: { registry: "us-fdic", institution },
});

const FDIC_HANDLER: RegistryHandler<"us-fdic"> = {
  slug: "us-fdic",
  displayName: "FDIC BankFind",
  country: "US",
  jurisdictionRole: {
    type: "explicit-only",
    guidance: FDIC_REGISTRY_GUIDANCE,
  },
  nativeToolSlug: "us-fdic",
  isCanonicalId: isFdicCertificate,
  lookup: async (input, { detail, observer, permit }) => {
    const result = await lookupFdicInstitution(input, {
      ...(detail === undefined ? {} : { detail }),
      transport: authorizedRegistryTransport("us-fdic", permit, observer),
    });
    if (result.isErr()) {
      return publicRegistryHandlerError(result.error);
    }
    return result.value === null ? null : fdicInstitutionToHit(result.value);
  },
  search: async (input, { observer, searchFilters, limit, permit }) => {
    const location = searchFilters?.location;
    const result = await searchFdicInstitutions(input, {
      ...(location === undefined ? {} : { location }),
      ...(limit === undefined ? {} : { limit }),
      transport: authorizedRegistryTransport("us-fdic", permit, observer),
    });
    return result.isErr()
      ? publicRegistryHandlerError(result.error)
      : result.value.map(fdicInstitutionToHit);
  },
  isDeployAvailable: isAlwaysDeployAvailable,
  mapError: mapPublicRegistryError,
};

// ---------------------------------------------------------------------------
// ARES (Czech Republic)
// ---------------------------------------------------------------------------

const aresAddressToHit = (
  address: AresAddress | null,
): BusinessRegistryAddress | null => {
  if (!address) {
    return null;
  }
  const houseSegment = [
    address.houseNumber,
    address.orientationNumber
      ? `/${address.orientationNumber}${address.orientationLetter ?? ""}`
      : null,
  ]
    .filter(Boolean)
    .join("");
  // ARES sometimes returns the place name in `municipalityPart` and
  // leaves `street` empty — typical for small municipalities without
  // numbered street names. Falling back keeps the registered seat
  // visible in the contact form's first address line.
  const streetOrLocality = address.street ?? address.municipalityPart;
  const lineParts = [streetOrLocality, houseSegment].filter(Boolean);
  const line1 = lineParts.length > 0 ? lineParts.join(" ") : null;
  // Avoid duplicating municipalityPart in line2 if we already
  // promoted it to line1 above.
  const line2 =
    !address.street && address.municipalityPart
      ? null
      : address.municipalityPart;
  return {
    line1,
    line2,
    postalCode: address.postalCode,
    city: address.municipality,
    region: address.district,
    country: address.country,
    textAddress: address.textAddress,
  };
};

const aresCompanyToHit = (company: AresCompany): BusinessRegistryHit => ({
  registry: "ares",
  id: company.ico,
  name: company.name,
  legalForm: company.legalForm,
  address: aresAddressToHit(company.address),
  registryUrl: company.registryUrl,
  details: { registry: "ares", company },
});

const aresSearchResultToHit = (
  result: AresSearchResult,
): BusinessRegistryHit => ({
  registry: "ares",
  id: result.ico,
  name: result.name,
  legalForm: null,
  address: result.address
    ? {
        line1: null,
        line2: null,
        postalCode: null,
        city: null,
        region: null,
        country: null,
        textAddress: result.address,
      }
    : null,
  registryUrl: `https://ares.gov.cz/ekonomicke-subjekty?ico=${result.ico}`,
});

const mapAresError = (error: unknown): HandlerError | null => {
  if (error instanceof AresValidationError) {
    return new HandlerError({ status: 400, message: error.message });
  }
  if (error instanceof AresTooBroadError) {
    return new HandlerError({
      status: 400,
      message: "Search too broad. Please refine your query.",
    });
  }
  if (error instanceof AresAPIError) {
    return new HandlerError({
      code: "upstream_unavailable",
      status: 502,
      message: "ARES is temporarily unavailable",
      cause: error,
    });
  }
  if (error instanceof AresRequestError) {
    return new HandlerError({
      code: "upstream_unavailable",
      status: 502,
      message: "ARES is temporarily unavailable",
      cause: error,
    });
  }
  return null;
};

const ARES_RZP_FAILURE = failureSink({
  event: "businessregistries.ares.rzp_lookup_failed",
  expected: [],
});

const ARES_HANDLER: RegistryHandler<"ares"> = {
  slug: "ares",
  displayName: "ARES",
  country: "CZ",
  jurisdictionRole: { type: "primary" },
  nativeToolSlug: "ares",
  isCanonicalId: (input) => /^\d{8}$/u.test(normalizeIco(input)),
  lookup: async (input, options) => {
    const company = await lookupByIco(input, {
      observer: options.observer,
      ...(options.detail === "full"
        ? {
            rzp: {
              reserveRequest: reserveAresRzpRequest,
              onError: (httpStatus) =>
                observeFailure(
                  new AresAPIError({
                    message: "ARES trade-register enrichment unavailable",
                    httpStatus: httpStatus ?? 0,
                  }),
                  { sink: ARES_RZP_FAILURE },
                ),
            },
          }
        : {}),
      onVrError: (error) =>
        captureError(
          error,
          handlerErrorContext("businessregistries.company", {
            operation: "vr-enrichment",
            registry: "ares",
            source: "business-registry",
          }),
        ),
    });
    return company ? aresCompanyToHit(company) : null;
  },
  search: async (input, options) => {
    const results = await searchAresByName(input, options);
    return results.map(aresSearchResultToHit);
  },
  isDeployAvailable: isAlwaysDeployAvailable,
  mapError: mapAresError,
};

// ---------------------------------------------------------------------------
// Brreg (Norway)
// ---------------------------------------------------------------------------

const brregEntityToHit = (entity: BrregEntity): BusinessRegistryHit => ({
  registry: "brreg",
  id: entity.orgnr,
  name: entity.name,
  legalForm: entity.legalForm,
  address: entity.businessAddress
    ? {
        line1: entity.businessAddress.street,
        line2: null,
        postalCode: entity.businessAddress.postalCode,
        city: entity.businessAddress.city,
        region: entity.businessAddress.municipality,
        country: entity.businessAddress.country,
        textAddress: entity.businessAddress.textAddress,
      }
    : null,
  registryUrl: entity.registryUrl,
  // Carry postal address, industry codes, employee count, status
  // discriminator, etc. — same rationale as ARES.
  details: { registry: "brreg", entity },
});

const brregSearchResultToHit = (
  result: BrregSearchResult,
): BusinessRegistryHit => ({
  registry: "brreg",
  id: result.orgnr,
  name: result.name,
  legalForm: null,
  address: result.address
    ? {
        line1: null,
        line2: null,
        postalCode: null,
        city: null,
        region: null,
        country: null,
        textAddress: result.address,
      }
    : null,
  registryUrl: `https://virksomhet.brreg.no/nb/oppslag/enheter/${result.orgnr}`,
});

const mapBrregError = (error: unknown): HandlerError | null => {
  if (error instanceof BrregValidationError) {
    return new HandlerError({ status: 400, message: error.message });
  }
  if (error instanceof BrregTooBroadError) {
    return new HandlerError({
      status: 400,
      message: "Search too broad. Please refine your query.",
    });
  }
  if (error instanceof BrregAPIError) {
    return new HandlerError({
      code: "upstream_unavailable",
      status: 502,
      message: `Brreg API error: ${error.message}`,
    });
  }
  if (error instanceof BrregRequestError) {
    return new HandlerError({
      code: "upstream_unavailable",
      status: 502,
      message: `Brreg request failed: ${error.message}`,
    });
  }
  return null;
};

const BRREG_HANDLER: RegistryHandler<"brreg"> = {
  slug: "brreg",
  displayName: "BRREG",
  country: "NO",
  jurisdictionRole: { type: "primary" },
  nativeToolSlug: "brreg",
  isCanonicalId: (input) => /^\d{9}$/u.test(normalizeOrgnr(input)),
  lookup: async (input, options) => {
    const entity = await lookupByOrgnr(input, options);
    return entity ? brregEntityToHit(entity) : null;
  },
  search: async (input, options) => {
    const results = await searchBrregByName(input, options);
    return results.map(brregSearchResultToHit);
  },
  isDeployAvailable: isAlwaysDeployAvailable,
  mapError: mapBrregError,
};

// ---------------------------------------------------------------------------
// Companies House (United Kingdom)
// ---------------------------------------------------------------------------

const companiesHouseCompanyToHit = (
  company: CompaniesHouseCompany,
  full?: Awaited<ReturnType<typeof readCompaniesHouseFull>>,
): BusinessRegistryHit => ({
  registry: "companies-house",
  id: company.companyNumber,
  name: company.name,
  legalForm: company.type,
  address: company.registeredOfficeAddress
    ? {
        // Surface c/o + PO box ahead of the structured street so
        // downstream consumers that prefer the structured fields
        // (e.g. the contact form's `toBillingAddress` mapper, which
        // reads `line1` directly without falling back to
        // `textAddress`) still see the delivery identifier for
        // agent-held or PO-box-only filings. Mirrors the formatting
        // applied to `textAddress` upstream in the parser.
        line1:
          [
            company.registeredOfficeAddress.careOf
              ? `c/o ${company.registeredOfficeAddress.careOf}`
              : null,
            company.registeredOfficeAddress.poBox
              ? `PO Box ${company.registeredOfficeAddress.poBox}`
              : null,
            company.registeredOfficeAddress.premises,
            company.registeredOfficeAddress.addressLine1,
          ]
            .filter(Boolean)
            .join(" ") || null,
        line2: company.registeredOfficeAddress.addressLine2,
        postalCode: company.registeredOfficeAddress.postalCode,
        city: company.registeredOfficeAddress.locality,
        region: company.registeredOfficeAddress.region,
        country: company.registeredOfficeAddress.country,
        textAddress: company.registeredOfficeAddress.textAddress,
      }
    : null,
  registryUrl: company.registryUrl,
  // Carry status discriminator, SIC codes, accounts / confirmation
  // statement timing, previous names, etc. so chat callers can answer
  // questions the baseline shape cannot.
  details: { registry: "companies-house", company, ...(full && { full }) },
});

const companiesHouseSearchResultToHit = (
  result: CompaniesHouseSearchResult,
): BusinessRegistryHit => ({
  registry: "companies-house",
  id: result.companyNumber,
  name: result.name,
  legalForm: result.type,
  address: result.address
    ? {
        line1: null,
        line2: null,
        postalCode: null,
        city: null,
        region: null,
        country: null,
        textAddress: result.address,
      }
    : null,
  registryUrl: result.registryUrl,
});

const mapCompaniesHouseError = (error: unknown): HandlerError | null => {
  if (error instanceof CompaniesHouseValidationError) {
    return new HandlerError({ status: 400, message: error.message });
  }
  if (error instanceof CompaniesHouseAuthError) {
    // The deployment's key was refused: an operator-configuration fault,
    // not something the end user can fix, so not a 401 they cannot act on.
    return new HandlerError({
      status: 502,
      code: "internal_error",
      message: `UK Companies House refused the configured API key: ${error.message}`,
    });
  }
  if (error instanceof CompaniesHouseAPIError) {
    return new HandlerError({
      code: "upstream_unavailable",
      status: 502,
      message: `UK Companies House API error: ${error.message}`,
    });
  }
  if (error instanceof CompaniesHouseRequestError) {
    return new HandlerError({
      code: "upstream_unavailable",
      status: 502,
      message: `UK Companies House request failed: ${error.message}`,
    });
  }
  return null;
};

// The handler resolves the Companies House API key at call time
// rather than at module load. Reading `process.env` directly here
// (instead of via the centralised `env` import) keeps `dispatch.ts`
// free of side effects at import time — the chat tool catalogue imports
// this module from contexts that don't run full env validation
// (workers, scripts, tests). The env schema in `apps/api/src/env.ts`
// still declares `COMPANIES_HOUSE_API_KEY` so the API server boot path
// validates it like the rest of config.
const COMPANIES_HOUSE_API_KEY_ENV_VAR = "COMPANIES_HOUSE_API_KEY";

/**
 * A register that needs a credential nobody configured for this caller. The
 * one typed answer for it, whichever surface asked.
 */
export const registryConfigurationRequired = (
  registry: BusinessRegistrySlug,
): HandlerError<428> =>
  new HandlerError({
    status: 428,
    code: "registry_configuration_required",
    message: `Configure credentials for the '${registry}' registry before using it`,
    hint: "An organization admin can add the registry's credential in organization settings, or the deployment operator can configure it for every organization.",
  });

/** True for the refusal `registryConfigurationRequired` builds. */
export const isRegistryConfigurationRequired = (
  error: HandlerError,
): error is HandlerError<428> =>
  error.status === 428 && error.code === "registry_configuration_required";

const isCompaniesHouseDeployAvailable = (credential?: string): boolean =>
  Boolean(
    credential?.trim() || process.env[COMPANIES_HOUSE_API_KEY_ENV_VAR]?.trim(),
  );

export const requireCompaniesHouseApiKey = (credential?: string): string => {
  const apiKey =
    credential?.trim() || process.env[COMPANIES_HOUSE_API_KEY_ENV_VAR]?.trim();
  if (!apiKey) {
    throw registryConfigurationRequired("companies-house");
  }
  return apiKey;
};

const COMPANIES_HOUSE_SECTION_TIMEOUT_MS = 4000;
const COMPANIES_HOUSE_FULL_TIMEOUT_MS = 12_000;
const COMPANIES_HOUSE_MAX_PAGE_BYTES = 1_048_576;
const COMPANIES_HOUSE_MAX_PAGES_PER_SECTION = 4;

const COMPANIES_HOUSE_ENRICHMENT_COOLDOWN_MS = 300_000;
const COMPANIES_HOUSE_COOLDOWN_FAILURE = failureSink({
  event: "businessregistries.companies_house.cooldown_failed",
  expected: [],
});
type CompaniesHouseEnrichmentSlot = ReturnType<
  typeof createPublisherRequestSlot
>;
// The map keeps the gate's dev-only local state between lookups, oldest
// credential evicted first. Deployed workers share the keyed state in Redis.
const COMPANIES_HOUSE_ENRICHMENT_SLOTS_MAX = 128;
const companiesHouseEnrichmentSlots = new Map<
  string,
  CompaniesHouseEnrichmentSlot
>();

const companiesHouseEnrichmentSlot = (
  apiKey: string,
): CompaniesHouseEnrichmentSlot => {
  // Companies House measures quota per key. A workspace using a different
  // credential must neither see nor inherit this credential's cooldown.
  const key = sha256Hex(`stella:companies-house:enrichment:v1:${apiKey}`);
  const cached = companiesHouseEnrichmentSlots.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const oldest = companiesHouseEnrichmentSlots.keys().next();
  if (
    !oldest.done &&
    companiesHouseEnrichmentSlots.size >= COMPANIES_HOUSE_ENRICHMENT_SLOTS_MAX
  ) {
    companiesHouseEnrichmentSlots.delete(oldest.value);
  }
  const slot = createPublisherRequestSlot({
    ...PUBLISHER_GATES["gb-companies-house"],
    key: `gb-companies-house-enrichment:${key}`,
    publisherCode: "gb-companies-house",
    cooldown: "shared",
  });
  companiesHouseEnrichmentSlots.set(key, slot);
  return slot;
};

const reserveCompaniesHouseSection = async (
  slot: CompaniesHouseEnrichmentSlot,
  signal: AbortSignal,
): Promise<boolean> => {
  // A lookup can expire before a booked future slot, especially during a
  // provider cooldown. Claim only a slot that can be used immediately.
  while (!(await slot.tryReserve(signal))) {
    const cooldown = await withTimeout(async () => await slot.readCooldown(), {
      label: "Companies House enrichment cooldown",
      signal,
      timeoutMs: COMPANIES_HOUSE_SECTION_TIMEOUT_MS,
    });
    if (cooldown !== null) {
      return false;
    }
    await abortableSleep(
      PUBLISHER_GATES["gb-companies-house"].intervalMs,
      signal,
    );
  }
  return true;
};

type CompaniesHouseSectionResult<T> = { sourceUrl: string } & (
  | { status: "ok"; items: T[] }
  | { status: "not-covered" | "not-registered" }
  | {
      status: "unavailable";
      reason:
        "request-failed" | "invalid-response" | "page-limit" | "rate-limited";
    }
);

type CompaniesHouseSectionPageRequest = {
  path: Parameters<typeof buildCompaniesHouseSectionRequest>[0]["path"];
  company: CompaniesHouseCompany;
  apiKey: string;
  options: RegistryLookupOptions;
  signal: AbortSignal;
  slot: CompaniesHouseEnrichmentSlot | null;
  offset: number;
};

// Reserves the credential's enrichment slot, then fetches one section page.
// Null means the slot is in a provider cooldown.
const fetchCompaniesHouseSectionPage = async ({
  path,
  company,
  apiKey,
  options,
  signal,
  slot,
  offset,
}: CompaniesHouseSectionPageRequest) => {
  if (slot && !(await reserveCompaniesHouseSection(slot, signal))) {
    return null;
  }
  signal.throwIfAborted();
  const request = buildCompaniesHouseSectionRequest({
    companyNumber: company.companyNumber,
    path,
    offset,
    apiKey,
  });
  if (options.observer !== "unobserved") {
    options.observer.onRequest();
  }
  return await safeOutboundFetchBytes({
    ...request,
    permit: options.permit,
    signal: AbortSignal.any([
      signal,
      AbortSignal.timeout(COMPANIES_HOUSE_SECTION_TIMEOUT_MS),
    ]),
    maxBytes: COMPANIES_HOUSE_MAX_PAGE_BYTES,
    timeout: { type: "headers", ms: COMPANIES_HOUSE_SECTION_TIMEOUT_MS },
  });
};

const readCompaniesHouseSection = async <T>({
  resource,
  company,
  apiKey,
  options,
  signal,
  sourceUrl,
  slot,
  distinctKey,
}: {
  resource: {
    path: Parameters<typeof buildCompaniesHouseSectionRequest>[0]["path"];
    parse: (value: unknown, offset: number) => CompaniesHousePage<T> | null;
  };
  company: CompaniesHouseCompany;
  apiKey: string;
  options: RegistryLookupOptions;
  signal: AbortSignal;
  sourceUrl: string;
  slot: CompaniesHouseEnrichmentSlot | null;
  distinctKey?: (item: T) => number;
}): Promise<CompaniesHouseSectionResult<T>> => {
  const items: T[] = [];
  const keys = new Set<number>();
  let total: number | undefined;
  for (
    let pageIndex = 0;
    pageIndex < COMPANIES_HOUSE_MAX_PAGES_PER_SECTION;
    pageIndex += 1
  ) {
    // Pages are read in sequence: each offset is the count the preceding
    // pages returned, and the shared deadline and page cap bound the loop.
    const response = await Result.tryPromise(
      async () =>
        await fetchCompaniesHouseSectionPage({
          path: resource.path,
          company,
          apiKey,
          options,
          signal,
          slot,
          offset: items.length,
        }),
    );
    if (response.isErr()) {
      return { status: "unavailable", sourceUrl, reason: "request-failed" };
    }
    if (response.value === null) {
      return { status: "unavailable", sourceUrl, reason: "rate-limited" };
    }
    if (response.value.isErr()) {
      return { status: "unavailable", sourceUrl, reason: "request-failed" };
    }
    const { status, ok, body } = response.value.value;
    if (status === 404 && pageIndex === 0) {
      return { status: "not-covered", sourceUrl };
    }
    if (status === 429) {
      if (slot) {
        // The section is answered as rate-limited either way; a cooldown that
        // fails to record is reported, and the next lookup probes again.
        const deferred = await Result.tryPromise(
          async () =>
            await slot.defer(COMPANIES_HOUSE_ENRICHMENT_COOLDOWN_MS, signal),
        );
        if (deferred.isErr()) {
          observeFailure(deferred.error, {
            sink: COMPANIES_HOUSE_COOLDOWN_FAILURE,
          });
        }
      }
      return { status: "unavailable", sourceUrl, reason: "rate-limited" };
    }
    if (!ok) {
      return { status: "unavailable", sourceUrl, reason: "request-failed" };
    }
    const parsed = Result.try(() => {
      const payload: unknown = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(body),
      );
      return resource.parse(payload, items.length);
    }).unwrapOr(null);
    if (!parsed || (total !== undefined && parsed.total !== total)) {
      return { status: "unavailable", sourceUrl, reason: "invalid-response" };
    }
    if (distinctKey) {
      for (const item of parsed.items) {
        const key = distinctKey(item);
        if (keys.has(key)) {
          return {
            status: "unavailable",
            sourceUrl,
            reason: "invalid-response",
          };
        }
        keys.add(key);
      }
    }
    total = parsed.total;
    items.push(...parsed.items);
    if (items.length === total) {
      return total === 0
        ? { status: "not-registered", sourceUrl }
        : { status: "ok", items, sourceUrl };
    }
  }
  return { status: "unavailable", sourceUrl, reason: "page-limit" };
};

const readCompaniesHouseFull = async (
  company: CompaniesHouseCompany,
  apiKey: string,
  options: RegistryLookupOptions,
) => {
  const shared = {
    company,
    apiKey,
    options,
    signal: AbortSignal.timeout(COMPANIES_HOUSE_FULL_TIMEOUT_MS),
    slot: publisherGateReserves() ? companiesHouseEnrichmentSlot(apiKey) : null,
  };
  const registryUrl = company.registryUrl;
  const [officers, psc, pscStatements, charges] = await Promise.all([
    readCompaniesHouseSection({
      ...shared,
      resource: companiesHouseOfficersPage,
      sourceUrl: `${registryUrl}/officers`,
    }),
    readCompaniesHouseSection({
      ...shared,
      resource: companiesHousePscPage,
      sourceUrl: `${registryUrl}/persons-with-significant-control`,
    }),
    readCompaniesHouseSection({
      ...shared,
      resource: companiesHousePscStatementsPage,
      sourceUrl: `${registryUrl}/persons-with-significant-control`,
    }),
    readCompaniesHouseSection({
      ...shared,
      resource: companiesHouseChargesPage,
      sourceUrl: `${registryUrl}/charges`,
      distinctKey: (charge) => charge.chargeNumber,
    }),
  ]);
  return { officers, reportedControl: psc, pscStatements, charges };
};

const COMPANIES_HOUSE_HANDLER: RegistryHandler<"companies-house"> = {
  slug: "companies-house",
  displayName: "Companies House",
  country: "GB",
  jurisdictionRole: { type: "primary" },
  nativeToolSlug: "companies-house",
  // SHAPE-only: matches numeric CRNs (E&W), two-letter-prefix CRNs
  // (SC, OC, NI, FC, …), and the pre-partition NI `R0` outlier where
  // the `0` is part of the prefix code rather than the sequence. Full
  // structural validation runs in lookupByCompanyNumber and surfaces
  // as CompaniesHouseValidationError → HTTP 400.
  isCanonicalId: (input) =>
    /^(?:R0\d{6}|[A-Z]{2}\d{6}|\d{8})$/u.test(normalizeCompanyNumber(input)),
  lookup: async (input, options) => {
    const apiKey = requireCompaniesHouseApiKey(options.credential);
    const company = await lookupByCompanyNumber(input, {
      observer: options.observer,
      apiKey,
    });
    if (!company) {
      return null;
    }
    const full =
      options.detail === "full"
        ? await readCompaniesHouseFull(company, apiKey, options)
        : undefined;
    return companiesHouseCompanyToHit(company, full);
  },
  search: async (input, options) => {
    const results = await searchCompaniesHouseByName(
      input,
      {
        observer: options.observer,
        apiKey: requireCompaniesHouseApiKey(options.credential),
      },
      options,
    );
    return results.map(companiesHouseSearchResultToHit);
  },
  isDeployAvailable: isCompaniesHouseDeployAvailable,
  mapError: mapCompaniesHouseError,
};

// ---------------------------------------------------------------------------
// INEGI DENUE (Mexico)
// ---------------------------------------------------------------------------

const denueEstablishmentToHit = (
  establishment: DenueEstablishment,
): BusinessRegistryHit => ({
  registry: "denue",
  id: establishment.id,
  name: establishment.name,
  // DENUE is an establishment / economic-unit directory. It exposes
  // legal name and economic activity, but not a corporate legal-form
  // classification, so keep the cross-registry field unambiguous.
  legalForm: null,
  address: establishment.address
    ? {
        line1: establishment.address.line1,
        line2: establishment.address.line2,
        postalCode: establishment.address.postalCode,
        city:
          establishment.address.municipality ?? establishment.address.locality,
        region: establishment.address.state,
        country: establishment.address.country,
        textAddress: establishment.address.textAddress,
      }
    : null,
  registryUrl: establishment.registryUrl,
  // Carry legal name, activity class, employee stratum, coordinates,
  // and contact fields for chat callers. The top-level shape remains
  // intentionally limited to the cross-registry baseline.
  details: { registry: "denue", establishment },
});

const denueSearchResultToHit = (
  result: DenueSearchResult,
): BusinessRegistryHit => ({
  registry: "denue",
  id: result.id,
  name: result.name,
  legalForm: null,
  address: result.address
    ? {
        line1: null,
        line2: null,
        postalCode: null,
        city: null,
        region: null,
        country: "MX",
        textAddress: result.address,
      }
    : null,
  registryUrl: result.registryUrl,
});

const mapDenueError = (error: unknown): HandlerError | null => {
  if (error instanceof DenueValidationError) {
    return new HandlerError({ status: 400, message: error.message });
  }
  if (error instanceof DenueAuthError) {
    return new HandlerError({
      status: 502,
      code: "internal_error",
      message: `INEGI DENUE rejected the configured API token: ${error.message}`,
    });
  }
  if (error instanceof DenueAPIError) {
    return new HandlerError({
      code: "upstream_unavailable",
      status: 502,
      message: `INEGI DENUE API error: ${error.message}`,
    });
  }
  if (error instanceof DenueRequestError) {
    return new HandlerError({
      code: "upstream_unavailable",
      status: 502,
      message: `INEGI DENUE request failed: ${error.message}`,
    });
  }
  return null;
};

// The handler resolves the INEGI token at call time rather than at
// module load so importing dispatch.ts remains side-effect free in
// worker/test contexts that do not run full env validation.
const INEGI_DENUE_API_TOKEN_ENV_VAR = "INEGI_DENUE_API_TOKEN";

const isDenueDeployAvailable = (credential?: string): boolean =>
  Boolean(
    credential?.trim() || process.env[INEGI_DENUE_API_TOKEN_ENV_VAR]?.trim(),
  );

export const requireDenueApiToken = (credential?: string): string => {
  const token =
    credential?.trim() || process.env[INEGI_DENUE_API_TOKEN_ENV_VAR]?.trim();
  if (!token) {
    throw registryConfigurationRequired("denue");
  }
  return token;
};

const DENUE_HANDLER = {
  slug: "denue",
  displayName: "INEGI DENUE",
  country: "MX",
  jurisdictionRole: { type: "primary" },
  nativeToolSlug: "denue",
  // Shape check only: DENUE establishment Ids are numeric. Full
  // validation lives in lookupByEstablishmentId and surfaces as
  // DenueValidationError -> HTTP 400.
  isCanonicalId: (input) => /^\d{1,12}$/u.test(normalizeEstablishmentId(input)),
  lookup: async (input, options) => {
    const establishment = await lookupByEstablishmentId(input, {
      observer: options.observer,
      token: requireDenueApiToken(options.credential),
    });
    return establishment ? denueEstablishmentToHit(establishment) : null;
  },
  search: async (input, options) => {
    const results = await searchDenueByName(
      input,
      {
        observer: options.observer,
        token: requireDenueApiToken(options.credential),
      },
      options,
    );
    return results.map(denueSearchResultToHit);
  },
  isDeployAvailable: isDenueDeployAvailable,
  mapError: mapDenueError,
} satisfies RegistryHandler<"denue">;

// ---------------------------------------------------------------------------
// SEC EDGAR (United States)
// ---------------------------------------------------------------------------

const edgarPickAddress = (
  company: EdgarCompany,
): BusinessRegistryAddress | null => {
  // Prefer the business address; fall back to mailing so the contact
  // form always gets something for active issuers.
  const address = company.addresses.business ?? company.addresses.mailing;
  if (!address) {
    return null;
  }
  return {
    line1: address.street,
    line2: null,
    postalCode: address.postalCode,
    city: address.city,
    region: address.region,
    country: address.country,
    textAddress: address.textAddress,
  };
};

const edgarCompanyToHit = (company: EdgarCompany): BusinessRegistryHit => ({
  registry: "edgar",
  id: company.cik,
  name: company.name,
  // EDGAR has no notion of legal form on the submissions endpoint;
  // the closest field is SIC (industry classification), which is not
  // a legal form. Leave null instead of overloading the field.
  legalForm: null,
  address: edgarPickAddress(company),
  registryUrl: company.registryUrl,
  // Carry tickers, exchanges, recent filings, status discriminator
  // and former names so chat callers can answer questions the
  // cross-registry baseline can't express.
  details: { registry: "edgar", company },
});

const mapEdgarError = (error: unknown): HandlerError | null => {
  if (error instanceof EdgarValidationError) {
    return new HandlerError({ status: 400, message: error.message });
  }
  if (error instanceof EdgarAPIError) {
    return new HandlerError({
      code: "upstream_unavailable",
      status: 502,
      message: `SEC EDGAR API error: ${error.message}`,
    });
  }
  if (error instanceof EdgarRequestError) {
    return new HandlerError({
      code: "upstream_unavailable",
      status: 502,
      message: `SEC EDGAR request failed: ${error.message}`,
    });
  }
  return null;
};

// The handler resolves the SEC-mandated User-Agent at call time
// rather than at module load. Reading `process.env` directly here
// (instead of via the centralised `env` import) keeps `dispatch.ts`
// free of side effects at import time — important because the chat
// tool catalogue imports this module from contexts that don't run
// full env validation (workers, scripts, tests). The env schema in
// `apps/api/src/env.ts` still declares `EDGAR_USER_AGENT` so the
// API server boot path validates it like the rest of config.
const EDGAR_USER_AGENT_ENV_VAR = "EDGAR_USER_AGENT";

const isEdgarDeployAvailable = (credential?: string): boolean =>
  Boolean(credential?.trim() || process.env[EDGAR_USER_AGENT_ENV_VAR]?.trim());

export const requireEdgarUserAgent = (credential?: string): string => {
  const userAgent =
    credential?.trim() || process.env[EDGAR_USER_AGENT_ENV_VAR]?.trim();
  if (!userAgent) {
    throw registryConfigurationRequired("edgar");
  }
  return userAgent;
};

const EDGAR_HANDLER: RegistryHandler<"edgar"> = {
  slug: "edgar",
  displayName: "SEC EDGAR",
  country: "US",
  jurisdictionRole: { type: "primary" },
  nativeToolSlug: "edgar",
  // SHAPE-only: 1-10 digits after stripping the optional zero
  // padding. Semantic validation (e.g. the reserved zero CIK) lives
  // in the adapter and surfaces as EdgarValidationError -> HTTP 400.
  isCanonicalId: (input) => /^\d{1,10}$/u.test(normalizeCik(input)),
  lookup: async (input, options) => {
    const company = await lookupByCik(input, {
      observer: options.observer,
      userAgent: requireEdgarUserAgent(options.credential),
    });
    return company ? edgarCompanyToHit(company) : null;
  },
  // The cgi-bin EDGAR name search returns Atom XML and is heavy to
  // parse for the first slice. Surface "canonical-ID only" cleanly
  // via the existing null-search path; name search lands in a follow-up.
  search: null,
  isDeployAvailable: isEdgarDeployAvailable,
  mapError: mapEdgarError,
};

// ---------------------------------------------------------------------------
// New York DOS Active Corporations (United States, explicit by slug)
// ---------------------------------------------------------------------------

const nyDosCorporationToHit = (
  corporation: NyDosCorporation,
): BusinessRegistryHit => {
  const process = corporation.dosProcess;
  const textAddress = process
    ? [
        [process.addressLine1, process.addressLine2].filter(Boolean).join(", "),
        [process.postalCode, process.city].filter(Boolean).join(" "),
        process.state,
      ]
        .filter(Boolean)
        .join(", ")
    : "";
  return {
    registry: "us-ny-dos",
    id: corporation.dosId,
    name: corporation.name ?? process?.name ?? corporation.dosId,
    legalForm: corporation.entityType,
    address: process
      ? {
          line1: process.addressLine1,
          line2: process.addressLine2,
          postalCode: process.postalCode,
          city: process.city,
          region: process.state,
          country: "US",
          textAddress: textAddress.length > 0 ? textAddress : null,
        }
      : null,
    registryUrl: corporation.registryUrl,
    details: { registry: "us-ny-dos", corporation },
  };
};

const mapNyDosError = (error: unknown): HandlerError | null => {
  if (error instanceof NyDosValidationError) {
    return new HandlerError({ status: 400, message: error.message });
  }
  if (error instanceof NyDosAPIError) {
    return new HandlerError({
      code: "upstream_unavailable",
      status: 502,
      message: `New York Active Corporations API error: ${error.message}`,
    });
  }
  if (error instanceof NyDosRequestError) {
    return new HandlerError({
      code: "upstream_unavailable",
      status: 502,
      message: `New York Active Corporations request failed: ${error.message}`,
    });
  }
  return null;
};

const NY_DOS_HANDLER: RegistryHandler<"us-ny-dos"> = {
  slug: "us-ny-dos",
  displayName: "New York DOS Active Corporations",
  country: "US",
  jurisdictionRole: {
    type: "explicit-only",
    guidance: NY_DOS_REGISTRY_GUIDANCE,
  },
  nativeToolSlug: "us-ny-dos",
  // SHAPE-only, as with EDGAR: semantic validation (the reserved zero
  // DOS ID) lives in the adapter and surfaces as NyDosValidationError.
  isCanonicalId: (input) => /^\d{1,7}$/u.test(normalizeDosId(input)),
  lookup: async (input, options) => {
    const corporation = await lookupByDosId(input, {
      observer: options.observer,
    });
    return corporation ? nyDosCorporationToHit(corporation) : null;
  },
  search: null,
  isDeployAvailable: isAlwaysDeployAvailable,
  mapError: mapNyDosError,
};

// ---------------------------------------------------------------------------
// GCIS (Taiwan)
// ---------------------------------------------------------------------------

const gcisCompanyToHit = (company: GcisCompany): BusinessRegistryHit => ({
  registry: "gcis",
  id: company.taxId,
  name: company.name,
  // GCIS exposes the registering authority (e.g. 商業發展署 / city
  // government) rather than a legal-form descriptor; we leave
  // legalForm null at the cross-registry surface and surface the
  // registering authority via the `details.company` payload.
  legalForm: null,
  // GCIS reports the registered seat as a single free-form Chinese
  // string with no structured atoms (no separate postal code, city,
  // or region fields). Mirror that to `textAddress` instead of
  // guessing structure that the upstream does not provide.
  address: company.location
    ? {
        line1: null,
        line2: null,
        postalCode: null,
        city: null,
        region: null,
        country: "TW",
        textAddress: company.location,
      }
    : null,
  registryUrl: company.registryUrl,
  // Carry capital, responsible person, suspension lifecycle, ROC +
  // Gregorian dates so chat callers can answer the questions the
  // baseline shape cannot — same rationale as ARES / Brreg.
  details: { registry: "gcis", company },
});

const gcisSearchResultToHit = (
  result: GcisSearchResult,
): BusinessRegistryHit => ({
  registry: "gcis",
  id: result.taxId,
  name: result.name,
  legalForm: null,
  address: result.location
    ? {
        line1: null,
        line2: null,
        postalCode: null,
        city: null,
        region: null,
        country: "TW",
        textAddress: result.location,
      }
    : null,
  // See gcis/parse.ts for why this points at the dataset API call:
  // GCIS does not host a stable per-entity HTML page; findbiz.nat.gov.tw
  // uses session-bound keys that 404 once the session expires.
  registryUrl: `https://data.gcis.nat.gov.tw/od/data/api/5F64D864-61CB-4D0D-8AD9-492047CC1EA6?$format=json&$filter=Business_Accounting_NO%20eq%20%27${encodeURIComponent(result.taxId)}%27`,
});

const mapGcisError = (error: unknown): HandlerError | null => {
  if (error instanceof GcisValidationError) {
    return new HandlerError({ status: 400, message: error.message });
  }
  if (error instanceof GcisAPIError) {
    return new HandlerError({
      code: "upstream_unavailable",
      status: 502,
      message: `GCIS API error: ${error.message}`,
    });
  }
  if (error instanceof GcisRequestError) {
    return new HandlerError({
      code: "upstream_unavailable",
      status: 502,
      message: `GCIS request failed: ${error.message}`,
    });
  }
  return null;
};

const GCIS_HANDLER: RegistryHandler<"gcis"> = {
  slug: "gcis",
  displayName: "GCIS",
  country: "TW",
  jurisdictionRole: { type: "primary" },
  nativeToolSlug: "gcis",
  // Shape check only — full MoF-checksum validation runs in
  // lookupByTaxId and surfaces as GcisValidationError → HTTP 400.
  // Falling through to search would silently turn a bad-checksum
  // tongbian into an empty name-search result.
  isCanonicalId: (input) => /^\d{8}$/u.test(normalizeTaxId(input)),
  lookup: async (input, options) => {
    const company = await lookupByTaxId(input, options);
    return company ? gcisCompanyToHit(company) : null;
  },
  search: async (input, options) => {
    const results = await searchGcisByName(input, options);
    return results.map(gcisSearchResultToHit);
  },
  isDeployAvailable: isAlwaysDeployAvailable,
  mapError: mapGcisError,
};

// ---------------------------------------------------------------------------
// ERÚ (Czech Republic): energy licences
// ---------------------------------------------------------------------------

const eruHit = (licence: EruLicence): BusinessRegistryHit => {
  const { holder } = licence;
  const { address } = holder;
  return {
    registry: "eru",
    id: licence.licenceNumber,
    name: holder.name,
    legalForm: null,
    address: address
      ? {
          line1: address.street,
          line2: null,
          postalCode: address.postalCode,
          city: address.city,
          region: address.region,
          country: address.country,
          textAddress: address.textAddress,
        }
      : null,
    registryUrl: licence.source_url,
    details: { registry: "eru", licence },
  };
};

const mapEruError = (error: unknown): HandlerError | null => {
  if (error instanceof EruValidationError) {
    return new HandlerError({
      status: 400,
      code: "validation_error",
      message: error.message,
    });
  }
  if (error instanceof EruTooBroadError) {
    const listed =
      error.licences.length > 0
        ? `: ${error.licences.map(({ licenceNumber, status }) => `${licenceNumber} (${status})`).join(", ")}`
        : "";
    return new HandlerError({
      status: 400,
      code: "validation_error",
      message: `ERÚ matched ${error.matched} licences, more than the ${error.limit} one call reads${listed}`,
      hint: "Look up one licence number, the holder's IČO or a longer holder name.",
    });
  }
  if (HandlerError.is(error)) {
    return error;
  }
  if (error instanceof EruRateLimitedError) {
    return new HandlerError({
      code: "upstream_unavailable",
      status: 502,
      message: "ERÚ is limiting requests. Retry the licence lookup later.",
      retryable: true,
      ...(error.retryAfterMs === null
        ? {}
        : { retryAfterMs: error.retryAfterMs }),
      cause: error,
    });
  }
  if (error instanceof EruAPIError || error instanceof EruRequestError) {
    // A page the adapter does not recognise stays so on a retry; a refusal
    // likewise. An outage or a failed request is worth retrying.
    const unrecognised =
      error instanceof EruUnavailableError && !error.retryable;
    return new HandlerError({
      code: "upstream_unavailable",
      status: 502,
      message: unrecognised
        ? "ERÚ served a licence page this lookup cannot read"
        : "ERÚ could not serve the licence register",
      ...(unrecognised
        ? { hint: "Don't retry; open the register directly." }
        : {}),
      retryable: !unrecognised && !(error instanceof EruSourceRefusedError),
      cause: error,
    });
  }
  return null;
};

const eruSearchHits = ({
  licences,
  withheldMatches,
}: {
  licences: EruLicence[];
  withheldMatches: number;
}): RegistrySearchHits => ({
  hits: licences.map(eruHit),
  withheld:
    withheldMatches === 0
      ? null
      : { matches: withheldMatches, note: ERU_WITHHELD_MATCHES_NOTE },
});

const eruSearch = async (
  query: string | undefined,
  facility: RegistryFacilityFilter | undefined,
  options: {
    observer: RegistryRequestObservation;
    organizationId: SafeId<"organization">;
    permit: ThirdPartyOutboundPermit;
    limit?: number | undefined;
  },
): Promise<Result<EruLicenceSearchResult, EruCallError>> => {
  const classified =
    query === undefined ? Result.ok(undefined) : classifyEruQuery(query);
  return classified.isErr()
    ? Result.err(classified.error)
    : await searchEruLicences(
        {
          query: classified.value,
          facility:
            facility === undefined ? undefined : toEruFacilityFilter(facility),
        },
        options,
      );
};

const ERU_HANDLER: RegistryHandler<"eru"> = {
  slug: "eru",
  displayName: "ERÚ",
  country: "CZ",
  jurisdictionRole: {
    type: "explicit-only",
    guidance: ERU_REGISTRY_GUIDANCE,
  },
  nativeToolSlug: "eru",
  // Nine digits are a licence number; a malformed type prefix surfaces as
  // EruValidationError → HTTP 400 rather than an empty name search.
  isCanonicalId: (input) => isEruLicenceNumberShape(input.trim()),
  lookup: async (input, options) => {
    const licence = settleRegistryResult(
      await lookupEruLicence(input, options),
    );
    return licence ? eruHit(licence) : null;
  },
  // An IČO lists the holder's licences; other text is the start of a name.
  search: async (input, options) =>
    eruSearchHits(
      settleRegistryResult(await eruSearch(input, undefined, options)),
    ),
  facilitySearch: async (query, facility, options) =>
    (await eruSearch(query, facility, options)).map(eruSearchHits),
  isDeployAvailable: isAlwaysDeployAvailable,
  mapError: mapEruError,
};

// ---------------------------------------------------------------------------
// ORSR (Slovakia)
// ---------------------------------------------------------------------------

const orsrAddressToHit = (
  address: OrsrAddress | null,
): BusinessRegistryAddress | null => {
  if (!address) {
    return null;
  }
  return {
    line1: address.street,
    line2: null,
    postalCode: address.postalCode,
    city: address.city,
    region: null,
    country: address.country,
    textAddress: address.textAddress,
  };
};

type OrsrDetails = Extract<BusinessRegistryHitDetails, { registry: "orsr" }>;

const orsrHit = (details: OrsrDetails): BusinessRegistryHit => ({
  registry: "orsr",
  id: details.company.ico,
  name: details.company.name,
  legalForm: details.company.legalForm,
  address: orsrAddressToHit(details.company.address),
  registryUrl: details.company.registryUrl,
  // Carry the full extract payload: Slovak corporate-law work needs
  // statutory bodies, stakeholders, court file, and acting clause; the
  // baseline cross-registry shape only surfaces name + address.
  details,
});

// The full record costs three requests more, so only on request.
const lookupOrsrHit = async (
  input: string,
  options: RegistryLookupOptions,
): Promise<BusinessRegistryHit | null> => {
  const { detail } = options;
  const guarded = { ...options, beforeRequest: reserveOrsrRequest };
  if (detail === "full") {
    const record = await lookupOrsrFullRecordByIco(input, guarded);
    return record ? orsrHit({ registry: "orsr", detail, ...record }) : null;
  }
  const company = await lookupOrsrByIco(input, guarded);
  return company
    ? orsrHit({ registry: "orsr", detail: "standard", company })
    : null;
};

const mapOrsrError = (error: unknown): HandlerError | null => {
  if (error instanceof OrsrValidationError) {
    return new HandlerError({ status: 400, message: error.message });
  }
  if (error instanceof OrsrAPIError || error instanceof OrsrRequestError) {
    return new HandlerError({
      code: "upstream_unavailable",
      status: 502,
      message: "ORSR could not serve the requested record",
      retryable: !(error instanceof OrsrSourceRefusedError),
    });
  }
  return null;
};

const ORSR_HANDLER: RegistryHandler<"orsr"> = {
  slug: "orsr",
  displayName: "ORSR",
  country: "SK",
  jurisdictionRole: {
    type: "explicit-only",
    guidance: SLOVAK_REGISTRY_GUIDANCE,
  },
  nativeToolSlug: "orsr",
  // Shape check only — full MOD-11 validation happens in lookupByIco
  // and surfaces as OrsrValidationError → HTTP 400 via mapOrsrError.
  // Falling through to search would silently turn a bad-checksum IČO
  // into an empty name-search result.
  isCanonicalId: (input) => /^\d{8}$/u.test(normalizeOrsrIco(input)),
  lookup: async (input, options) => await lookupOrsrHit(input, options),
  // Company names belong in RPO. Explicit ORSR extracts require an IČO.
  search: null,
  isDeployAvailable: isAlwaysDeployAvailable,
  mapError: mapOrsrError,
};

// ---------------------------------------------------------------------------
// RPO (Slovakia): every legal person, entrepreneur, and public body
// ---------------------------------------------------------------------------

const rpoAddressToHit = (
  address: RpoAddress | null,
): BusinessRegistryAddress | null =>
  address
    ? {
        line1: address.street,
        line2: null,
        postalCode: address.postalCode,
        city: address.city,
        region: null,
        country: address.country,
        textAddress: address.textAddress,
      }
    : null;

const rpoEntityToHit = (
  entity: RpoEntity,
  nbsLicences?: NbsLicenceSection,
): BusinessRegistryHit => ({
  registry: "rpo",
  id: entity.ico,
  name: entity.name,
  legalForm: entity.legalForm?.label ?? null,
  address: rpoAddressToHit(entity.address),
  registryUrl: entity.registryUrl,
  // Sole traders, associations, foundations, and public bodies have no
  // commercial-register extract; the RPO record (source register and file
  // number, statutory body, activities, legal predecessors) is the detail.
  details: { registry: "rpo", entity, ...(nbsLicences && { nbsLicences }) },
});

const rpoSearchResultToHit = (
  result: RpoSearchResult,
): BusinessRegistryHit => ({
  registry: "rpo",
  id: result.ico,
  name: result.name,
  legalForm: null,
  address: result.address
    ? {
        line1: null,
        line2: null,
        postalCode: null,
        city: null,
        region: null,
        country: null,
        textAddress: result.address,
      }
    : null,
  registryUrl: rpoEntityUrl(result.rpoId),
});

const mapRpoError = (error: unknown): HandlerError | null => {
  if (error instanceof RpoValidationError) {
    return new HandlerError({ status: 400, message: error.message });
  }
  if (error instanceof RpoAPIError) {
    return new HandlerError({
      code: "upstream_unavailable",
      status: 502,
      message: `RPO API error: ${error.message}`,
    });
  }
  if (error instanceof RpoRequestError) {
    return new HandlerError({
      code: "upstream_unavailable",
      status: 502,
      message: `RPO request failed: ${error.message}`,
    });
  }
  return null;
};

export const createRpoLookup =
  ({
    lookupEntity = lookupRpoByIco,
    lookupLicences = lookupNbsLicences,
  }: {
    lookupEntity?: typeof lookupRpoByIco;
    lookupLicences?: typeof lookupNbsLicences;
  } = {}): RegistryHandler<"rpo">["lookup"] =>
  async (input, options) => {
    const entity = settleRegistryResult(
      await lookupEntity(input, {
        observer: options.observer,
        view: options.detail === "full" ? "historical" : "current",
      }),
    );
    if (entity === null) {
      return null;
    }
    const nbsLicences =
      options.detail === "full"
        ? await lookupLicences(entity.ico, {
            permit: options.permit,
            observeRequest: () => observeRegistryRequest(options.observer),
          })
        : undefined;
    return rpoEntityToHit(entity, nbsLicences);
  };

const RPO_HANDLER: RegistryHandler<"rpo"> = {
  slug: "rpo",
  displayName: "RPO",
  country: "SK",
  jurisdictionRole: { type: "primary" },
  nativeToolSlug: "rpo",
  // Shape only: RPO holds bodies whose IČO predates the MOD-11 check digit.
  isCanonicalId: isRpoIcoShape,
  lookup: createRpoLookup(),
  search: async (input, options) => {
    const results = settleRegistryResult(await searchRpoByName(input, options));
    return results.map(rpoSearchResultToHit);
  },
  isDeployAvailable: isAlwaysDeployAvailable,
  mapError: mapRpoError,
};

// ---------------------------------------------------------------------------
// KRS (Poland)
// ---------------------------------------------------------------------------

const krsEntityToHit = (
  entity: KrsEntity,
  full?: KrsFullDetails,
): BusinessRegistryHit => ({
  registry: "krs",
  id: entity.krsNumber,
  name: entity.name,
  legalForm: entity.legalForm,
  address: entity.address
    ? {
        line1: entity.address.street,
        line2: null,
        postalCode: entity.address.postalCode,
        city: entity.address.city,
        // KRS files an administrative seat (wojewodztwo / powiat /
        // gmina) separately from the postal address. We surface the
        // voivodeship here because it's the cross-cutting region
        // identifier callers expect; the full seat travels inside
        // `details` for chat callers that need finer granularity.
        region: entity.registeredSeat?.voivodeship ?? null,
        country: entity.address.country,
        textAddress: entity.address.textAddress,
      }
    : null,
  registryUrl: entity.registryUrl,
  // Surface identifiers (NIP / REGON), registered seat, lifecycle
  // status, and contact channels — the chat tool needs more than
  // name + address to answer questions about Polish entities.
  details: { registry: "krs", entity, ...(full === undefined ? {} : { full }) },
});

const mapKrsError = (error: unknown): HandlerError | null => {
  if (error instanceof KrsValidationError) {
    return new HandlerError({ status: 400, message: error.message });
  }
  if (error instanceof KrsAPIError) {
    return new HandlerError({
      code: "upstream_unavailable",
      status: 502,
      message: `KRS API error: ${error.message}`,
    });
  }
  if (error instanceof KrsRequestError) {
    return new HandlerError({
      code: "upstream_unavailable",
      status: 502,
      message: `KRS request failed: ${error.message}`,
    });
  }
  return null;
};

const KRS_HANDLER: RegistryHandler<"krs"> = {
  slug: "krs",
  displayName: "KRS",
  country: "PL",
  jurisdictionRole: { type: "primary" },
  nativeToolSlug: "krs",
  // Shape check only — full 10-digit validation happens in
  // lookupByKrsNumber and surfaces as KrsValidationError → HTTP 400
  // via mapKrsError. Falling through to search would silently turn a
  // malformed KRS number into "unsupported name search" (KRS has no
  // name endpoint), which is a worse error message for the user.
  isCanonicalId: (input) => /^\d{10}$/u.test(normalizeKrsNumber(input)),
  lookup: async (input, options) => {
    if (options.detail === "full") {
      const record = await lookupFullByKrsNumber(input, {
        ...options,
        reserveHistoryRequest: reserveKrsEnrichmentRequest,
      });
      return record === null
        ? null
        : krsEntityToHit(record.entity, record.full);
    }
    const entity = await lookupByKrsNumber(input, options);
    return entity ? krsEntityToHit(entity) : null;
  },
  // KRS has no public name-search endpoint; the declared capability below
  // supplies candidates that this handler verifies through canonical lookup.
  search: null,
  webCandidateNameSearch: {
    canonicalIdPattern: /\b\d{10}\b/u,
    normalizeCanonicalId: normalizeKrsNumber,
    identifyingWords: "KRS Poland company register",
  },
  isDeployAvailable: isAlwaysDeployAvailable,
  mapError: mapKrsError,
};

// ---------------------------------------------------------------------------
// PRH (Finland)
// ---------------------------------------------------------------------------

const prhCompanyToHit = (company: PrhCompany): BusinessRegistryHit => {
  // PRH separates the legal street address (type 1) from the postal
  // address (type 2). Entities that only file a postal address (PO
  // boxes, agent-held mail) leave streetAddress null. Fall back to
  // postalAddress so REST / chat consumers that only read the
  // baseline `address` field do not lose all address information.
  const source = company.streetAddress ?? company.postalAddress;
  return {
    registry: "prh",
    id: company.businessId,
    name: company.name,
    legalForm: company.legalForm,
    address: source
      ? {
          line1: source.street,
          line2: null,
          postalCode: source.postalCode,
          city: source.city,
          region: null,
          country: source.country,
          textAddress: source.textAddress,
        }
      : null,
    registryUrl: company.registryUrl,
    // Surface trade-register membership, status, business line, etc.
    // — the unified chat tool needs more than name+address to answer
    // questions about Finnish entities.
    details: { registry: "prh", company },
  };
};

const prhSearchResultToHit = (
  result: PrhSearchResult,
): BusinessRegistryHit => ({
  registry: "prh",
  id: result.businessId,
  name: result.name,
  legalForm: null,
  address: result.address
    ? {
        line1: null,
        line2: null,
        postalCode: null,
        city: null,
        region: null,
        country: null,
        textAddress: result.address,
      }
    : null,
  // See parse.ts for why this points at the AvoinData JSON endpoint
  // rather than the YTJ web portal: yavain/tarkiste is an internal
  // record key, not the business ID.
  registryUrl: `https://avoindata.prh.fi/opendata-ytj-api/v3/companies?businessId=${encodeURIComponent(result.businessId)}`,
});

const mapPrhError = (error: unknown): HandlerError | null => {
  if (error instanceof PrhValidationError) {
    return new HandlerError({ status: 400, message: error.message });
  }
  if (error instanceof PrhAPIError) {
    return new HandlerError({
      code: "upstream_unavailable",
      status: 502,
      message: `PRH API error: ${error.message}`,
    });
  }
  if (error instanceof PrhRequestError) {
    return new HandlerError({
      code: "upstream_unavailable",
      status: 502,
      message: `PRH request failed: ${error.message}`,
    });
  }
  return null;
};

// ---------------------------------------------------------------------------
// VIES (EU-wide VAT validation)
//
// Special-case: VIES is not a per-country business registry. The input
// already carries the 2-letter country prefix (e.g. "DE143593636"),
// so the handler's jurisdiction is the synthetic "EU" pseudo-code and
// `isCanonicalId` accepts any VAT-shaped input.
//
// There is no name-search endpoint: VIES validates a fully-qualified
// VAT number and that is it. The handler's `search` is null so the
// dispatch layer surfaces a 400 with a useful message rather than
// silently returning an empty list.
// ---------------------------------------------------------------------------

const VIES_HOMEPAGE = "https://ec.europa.eu/taxation_customs/vies/";

const viesValidationToHit = (
  validation: ViesValidation,
): BusinessRegistryHit => {
  const fullVat = `${validation.vatNumber.country}${validation.vatNumber.vat}`;
  return {
    registry: "vies",
    id: fullVat,
    // Fall back to the VAT itself when the member state suppresses
    // trader data (DE, ES, AT, …) so callers always have something
    // to render in the name slot.
    name: validation.name ?? fullVat,
    legalForm: null,
    address: validation.address
      ? {
          line1: null,
          line2: null,
          postalCode: null,
          city: null,
          region: null,
          country: validation.vatNumber.country,
          textAddress: validation.address,
        }
      : null,
    registryUrl: VIES_HOMEPAGE,
    // Carry the structured validation so the chat model can answer
    // "is VAT DE143593636 valid?" with the registered name + address
    // and the timestamp VIES stamped.
    details: { registry: "vies", validation },
  };
};

const mapViesError = (error: unknown): HandlerError | null => {
  if (error instanceof ViesValidationError) {
    return new HandlerError({ status: 400, message: error.message });
  }
  if (error instanceof ViesAPIError) {
    return new HandlerError({
      code: "upstream_unavailable",
      status: 502,
      message: `VIES API error: ${error.message}`,
    });
  }
  if (error instanceof ViesRequestError) {
    return new HandlerError({
      code: "upstream_unavailable",
      status: 502,
      message: `VIES request failed: ${error.message}`,
    });
  }
  return null;
};

const PRH_HANDLER: RegistryHandler<"prh"> = {
  slug: "prh",
  displayName: "PRH",
  country: "FI",
  jurisdictionRole: { type: "primary" },
  nativeToolSlug: "prh",
  // Shape check only — full MOD-11 validation happens in lookupByBusinessId
  // and surfaces as PrhValidationError → HTTP 400 via mapPrhError. Falling
  // through to search would silently turn a bad-checksum Y-tunnus into an
  // empty name-search result.
  isCanonicalId: (input) => /^\d{7}-\d$/u.test(normalizeBusinessId(input)),
  lookup: async (input, options) => {
    const company = await lookupByBusinessId(input, options);
    return company ? prhCompanyToHit(company) : null;
  },
  search: async (input, options) => {
    const results = await searchPrhByName(input, options);
    return results.map(prhSearchResultToHit);
  },
  isDeployAvailable: isAlwaysDeployAvailable,
  mapError: mapPrhError,
};

const VIES_HANDLER: RegistryHandler<"vies"> = {
  slug: "vies",
  displayName: "VIES",
  country: EU_PSEUDO_JURISDICTION,
  jurisdictionRole: { type: "primary" },
  nativeToolSlug: "vies",
  // Shape check only — accept inputs whose prefix matches a known
  // VAT country (`isKnownVatCountry` includes historical members
  // like GB) followed by ≥2 VAT characters and at least one digit
  // (Romanian VAT numbers can be as short as 2 digits, e.g. `RO12`).
  // Without the prefix whitelist and digit check, a plain name like
  // `Deutsche Bank` would parse as prefix `DE` + VAT `UTSCHEBANK`
  // and route to the lookup path, surfacing a confusing VAT-format
  // error instead of the intended "name search not supported" 400.
  // Removed participants (GB) still pass the shape check; the lookup
  // handler owns their tailored `ViesValidationError`.
  isCanonicalId: (input) => {
    const parsed = parseVatNumber(input);
    if (!parsed) {
      return false;
    }
    if (!isKnownVatCountry(parsed.country)) {
      return false;
    }
    return /[0-9]/u.test(parsed.vat) && /^[A-Z0-9+*]{2,}$/u.test(parsed.vat);
  },
  lookup: async (input, options) => {
    const validation = await validateVat(input, options);
    return viesValidationToHit(validation);
  },
  // VIES has no name-search endpoint — VAT-only validation. Returning
  // `null` lets `executeRegistryLookup` produce the standard
  // "name-search not supported" 400 instead of guessing.
  search: null,
  isDeployAvailable: isAlwaysDeployAvailable,
  mapError: mapViesError,
};

// ---------------------------------------------------------------------------
// recherche-entreprises (France)
// ---------------------------------------------------------------------------

// Upstream is keyed by unité légale (SIREN); on SIRET lookups the
// adapter additionally surfaces the matched etablissement. Prefer the
// matched etablissement's address when present so SIRET callers see
// the specific establishment they asked about; fall back to the head
// office (siège) for SIREN lookups.
const rechercheEntreprisesCompanyToHit = (
  company: RechercheEntreprisesCompany,
): BusinessRegistryHit => {
  const source = company.matchedEstablishment ?? company.headOffice;
  return {
    registry: "recherche-entreprises",
    id: company.matchedEstablishment?.siret ?? company.siren,
    name: company.name,
    legalForm: company.legalFormCode,
    address: source?.address
      ? {
          line1: source.address.street,
          line2: null,
          postalCode: source.address.postalCode,
          city: source.address.city,
          region: null,
          country: source.address.country,
          textAddress: source.address.textAddress,
        }
      : null,
    registryUrl: company.registryUrl,
    // Carry directors, head office, matched establishment, etc. — the
    // unified chat tool needs more than name+address to answer
    // questions about French entities.
    details: { registry: "recherche-entreprises", company },
  };
};

const rechercheEntreprisesSearchResultToHit = (
  result: RechercheEntreprisesSearchResult,
): BusinessRegistryHit => ({
  registry: "recherche-entreprises",
  id: result.siren,
  name: result.name,
  legalForm: null,
  address: result.address
    ? {
        line1: null,
        line2: null,
        postalCode: null,
        city: null,
        region: null,
        country: null,
        textAddress: result.address,
      }
    : null,
  registryUrl: `https://annuaire-entreprises.data.gouv.fr/entreprise/${encodeURIComponent(result.siren)}`,
});

const mapRechercheEntreprisesError = (error: unknown): HandlerError | null => {
  if (error instanceof RechercheEntreprisesValidationError) {
    return new HandlerError({ status: 400, message: error.message });
  }
  if (error instanceof RechercheEntreprisesAPIError) {
    return new HandlerError({
      code: "upstream_unavailable",
      status: 502,
      message: `recherche-entreprises API error: ${error.message}`,
    });
  }
  if (error instanceof RechercheEntreprisesRequestError) {
    return new HandlerError({
      code: "upstream_unavailable",
      status: 502,
      message: `recherche-entreprises request failed: ${error.message}`,
    });
  }
  return null;
};

const RECHERCHE_ENTREPRISES_HANDLER: RegistryHandler<"recherche-entreprises"> =
  {
    slug: "recherche-entreprises",
    displayName: "RNE",
    country: "FR",
    jurisdictionRole: { type: "primary" },
    nativeToolSlug: "recherche-entreprises",
    // Shape check only — Luhn validation happens in lookupBy{Siren,Siret}
    // and surfaces as RechercheEntreprisesValidationError → HTTP 400.
    // Falling through to search would silently turn a bad-checksum
    // SIREN/SIRET into an empty name-search result.
    isCanonicalId: (input) => hasRechercheEntreprisesShape(input),
    lookup: async (input, options) => {
      const normalized = normalizeSiren(input);
      // Dispatch by length: 9 = SIREN, 14 = SIRET. The shape check
      // above guarantees one of the two; anything else falls through to
      // name search and never reaches this branch.
      const company =
        normalized.length === 14
          ? await lookupBySiret(normalized, options)
          : await lookupBySiren(normalized, options);
      return company ? rechercheEntreprisesCompanyToHit(company) : null;
    },
    search: async (input, options) => {
      const results = await searchRechercheEntreprisesByName(input, options);
      return results.map(rechercheEntreprisesSearchResultToHit);
    },
    isDeployAvailable: isAlwaysDeployAvailable,
    mapError: mapRechercheEntreprisesError,
  };

// ---------------------------------------------------------------------------
// Registry table + lookups
// ---------------------------------------------------------------------------

export const BUSINESS_REGISTRY_DISPATCH: {
  [Slug in BusinessRegistrySlug]: RegistryHandler<Slug>;
} = {
  ares: ARES_HANDLER,
  brreg: BRREG_HANDLER,
  "companies-house": COMPANIES_HOUSE_HANDLER,
  denue: DENUE_HANDLER,
  edgar: EDGAR_HANDLER,
  eru: ERU_HANDLER,
  gcis: GCIS_HANDLER,
  gleif: GLEIF_HANDLER,
  krs: KRS_HANDLER,
  orsr: ORSR_HANDLER,
  prh: PRH_HANDLER,
  "recherche-entreprises": RECHERCHE_ENTREPRISES_HANDLER,
  rpo: RPO_HANDLER,
  "us-fdic": FDIC_HANDLER,
  "us-ny-dos": NY_DOS_HANDLER,
  vies: VIES_HANDLER,
};

export const isBusinessRegistryNativeToolDeployAvailable = (
  nativeToolSlug: string,
): boolean => {
  const handler = Object.values(BUSINESS_REGISTRY_DISPATCH).find(
    (candidate) => candidate.nativeToolSlug === nativeToolSlug,
  );
  return handler?.isDeployAvailable() ?? true;
};

const HANDLERS_BY_JURISDICTION: ReadonlyMap<
  RegistryJurisdictionCode,
  RegistryHandler
> = new Map(
  Object.values(BUSINESS_REGISTRY_DISPATCH)
    .filter(({ jurisdictionRole }) => jurisdictionRole.type === "primary")
    .map((handler) => [handler.country, handler]),
);

/**
 * Look up the registry handler for a given jurisdiction code, if
 * Stella has an adapter shipped for it. The chat tool uses this to
 * dispatch from a user-facing jurisdiction (CZ, NO, EU, …) to the
 * underlying adapter.
 *
 * Accepts the special "EU" pseudo-jurisdiction for EU-wide adapters
 * (currently just VIES); see `RegistryJurisdictionCode`.
 */
export const getRegistryHandlerByCountry = (
  country: RegistryJurisdictionCode,
): RegistryHandler | undefined => {
  const handler = getRegistryHandlerDefinitionByCountry(country);
  if (!handler?.isDeployAvailable()) {
    return undefined;
  }
  return handler;
};

const getRegistryHandlerDefinitionByCountry = (
  country: RegistryJurisdictionCode,
): RegistryHandler | undefined => HANDLERS_BY_JURISDICTION.get(country);

type RegistryWebSearch = {
  provider: WebSearchProvider;
  observer: WebSearchRequestObserver;
  abortSignal?: AbortSignal | undefined;
};

type RegistryWebSearchResult = Result<RegistryWebSearch | null, Error>;

export type LoadRegistryWebSearch = () =>
  RegistryWebSearchResult | Promise<RegistryWebSearchResult>;

/** Explicit capability value for lookup surfaces that cannot provide web search. */
export const NO_REGISTRY_WEB_SEARCH: LoadRegistryWebSearch = () =>
  Result.ok(null);

const unexpectedRegistryLookupFailure = (
  registry: BusinessRegistrySlug,
  cause: unknown,
) =>
  new HandlerError({
    status: 500,
    message: `Registry '${registry}' lookup failed`,
    cause,
  });

/** A facility filter on a register that cannot search facilities. */
export const unsupportedFacilityFilter = (registry: BusinessRegistrySlug) =>
  new HandlerError({
    status: 400,
    code: "validation_error",
    message: `'facility' is not supported by registry '${registry}'`,
    hint: "Pass facility only with registry eru.",
  });

const searchResponse = (
  registry: BusinessRegistrySlug,
  { hits, withheld }: RegistrySearchHits,
): RegistryLookupResponse => ({
  type: "search",
  registry,
  hits,
  ...(withheld === null
    ? {}
    : { withheldMatches: withheld.matches, withheldNote: withheld.note }),
});

/** A facility-filtered search, refused by registers without one. */
const searchByFacility = async ({
  handler,
  query,
  facility,
  options,
}: {
  handler: RegistryHandler;
  query: string;
  facility: RegistryFacilityFilter;
  options: Parameters<RegistryFacilitySearch>[2];
}): Promise<RegistryLookupResponse | HandlerError> => {
  const { facilitySearch } = handler;
  if (facilitySearch === undefined) {
    return unsupportedFacilityFilter(handler.slug);
  }
  const found = await facilitySearch(
    query.length === 0 ? undefined : query,
    facility,
    options,
  );
  return found.isOk()
    ? searchResponse(handler.slug, found.value)
    : (handler.mapError(found.error) ??
        unexpectedRegistryLookupFailure(handler.slug, found.error));
};

/**
 * Run the dispatch flow for a registry handler: detect lookup vs.
 * search by canonical-ID shape, run the upstream call, normalise the
 * result onto `BusinessRegistryHit`. Returns either a
 * `RegistryLookupResponse` or a `HandlerError` (rather than throwing)
 * so callers can route the failure mode without their own try/catch
 * boilerplate.
 *
 * @returns `RegistryLookupResponse` on success; `HandlerError` for
 *   validation failures, unsupported name-search, or upstream errors.
 */
export const executeRegistryLookup = async ({
  handler,
  query,
  facility,
  limit,
  detail,
  searchFilters,
  observer,
  organizationId,
  permit,
  loadWebSearch,
}: {
  handler: RegistryHandler;
  observer: RegistryRequestObservation;
  /** The organization the lookup runs for. */
  organizationId: SafeId<"organization">;
  permit: ThirdPartyOutboundPermit;
  /** Optional only with `facility`, on a register that searches facilities. */
  query?: string | undefined;
  /** Facility filter; refused by registers without `facilitySearch`. */
  facility?: RegistryFacilityFilter | undefined;
  /** Forwarded to the canonical-ID lookup; ignored by name search. */
  detail?: BusinessRegistryLookupDetail | undefined;
  /**
   * Forwarded to the adapter's name-search and facility-search calls.
   * Ignored on the lookup path (canonical-ID resolution always returns at most one
   * hit). Per-adapter clamps still apply (e.g. Brreg caps each page
   * at 100); a passed value larger than the adapter's max is
   * silently clamped to the adapter's max.
   */
  limit?: number;
  searchFilters?: RegistryNameSearchFilters;
  loadWebSearch: LoadRegistryWebSearch;
}): Promise<RegistryLookupResponse | HandlerError> => {
  const trimmed = query?.trim() ?? "";
  if (facility !== undefined) {
    return await searchByFacility({
      handler,
      query: trimmed,
      facility,
      options: { observer, organizationId, permit, limit },
    });
  }
  if (trimmed.length === 0) {
    return new HandlerError({
      status: 400,
      message: "'query' must not be empty",
    });
  }

  const searchFn = handler.search;
  // `isCanonicalId` runs inside the guard: adapters validate through native
  // checksum bindings, and a binding failure must map like any adapter error.
  try {
    const canonicalId = handler.isCanonicalId(trimmed);
    if (
      searchFilters?.legalJurisdiction !== undefined &&
      (handler.slug !== "gleif" || canonicalId)
    ) {
      return new HandlerError({
        status: 400,
        code: "validation_error",
        message: "Use legal_jurisdiction with a GLEIF name search.",
      });
    }
    if (
      searchFilters?.location !== undefined &&
      (handler.slug !== "us-fdic" || canonicalId)
    ) {
      return new HandlerError({
        status: 400,
        code: "validation_error",
        message: "Use location with an FDIC BankFind name search.",
      });
    }
    if (canonicalId) {
      const hit = await handler.lookup(trimmed, {
        detail,
        observer,
        organizationId,
        permit,
      });
      return HandlerError.is(hit)
        ? hit
        : { type: "lookup", registry: handler.slug, hit };
    }
    if (!searchFn && handler.webCandidateNameSearch) {
      const availability = await loadWebSearch();
      if (availability.isErr()) {
        return HandlerError.is(availability.error)
          ? availability.error
          : unexpectedRegistryLookupFailure(handler.slug, availability.error);
      }
      const webSearch = availability.value;
      if (webSearch === null) {
        return {
          type: "name-search-unavailable",
          registry: handler.slug,
          reason: "web-search-unavailable",
        };
      }
      return await searchRegistryByWebCandidates({
        handler,
        capability: handler.webCandidateNameSearch,
        query: trimmed,
        observer,
        organizationId,
        permit,
        webSearch,
      });
    }
    if (!searchFn) {
      return classifyFailure(
        new HandlerError({
          status: 400,
          code: "name_search_unsupported",
          message: `Registry '${handler.slug}' does not support name search; provide a canonical identifier`,
        }),
        "request_invalid",
      );
    }
    const found = await searchFn(trimmed, {
      observer,
      organizationId,
      permit,
      ...(limit === undefined ? {} : { limit }),
      ...(searchFilters === undefined ? {} : { searchFilters }),
    });
    if (HandlerError.is(found)) {
      return found;
    }
    return searchResponse(
      handler.slug,
      Array.isArray(found) ? { hits: found, withheld: null } : found,
    );
  } catch (error) {
    // Dispatch's own typed answers (configuration, pacing) pass through as is.
    if (HandlerError.is(error)) {
      return error;
    }
    const mapped = handler.mapError(error);
    if (mapped) {
      return mapped;
    }
    return unexpectedRegistryLookupFailure(handler.slug, error);
  }
};

const WEB_CANDIDATE_LIMIT = 5;

type SearchRegistryByWebCandidatesOptions = {
  handler: RegistryHandler;
  capability: WebCandidateNameSearch;
  query: string;
  observer: RegistryRequestObservation;
  organizationId: SafeId<"organization">;
  permit: ThirdPartyOutboundPermit;
  webSearch: RegistryWebSearch;
};

const searchRegistryByWebCandidates = async ({
  handler,
  capability,
  query,
  observer,
  organizationId,
  permit,
  webSearch,
}: SearchRegistryByWebCandidatesOptions): Promise<
  RegistryLookupResponse | HandlerError
> => {
  const searched = await Result.tryPromise({
    try: async () =>
      await searchWeb({
        provider: webSearch.provider,
        observer: webSearch.observer,
        abortSignal: webSearch.abortSignal,
        query: `${query} ${capability.identifyingWords}`,
        jurisdiction: "global",
        freshness: "any",
        maxResults: 10,
      }),
    catch: (cause) =>
      new HandlerError({
        status: 502,
        code: "upstream_unavailable",
        retryable: true,
        message: `Registry '${handler.slug}' name search is unavailable`,
        cause,
      }),
  });
  if (searched.isErr()) {
    return searched.error;
  }
  const { results } = searched.value;
  const candidateIds: string[] = [];
  const seen = new Set<string>();
  const matcher = new RegExp(
    capability.canonicalIdPattern.source,
    `${capability.canonicalIdPattern.flags.replaceAll("g", "")}g`,
  );
  for (const result of results) {
    const candidateText = `${result.title}\n${result.snippet}\n${result.url}`;
    for (const match of candidateText.matchAll(matcher)) {
      const rawId = match.at(0);
      if (!rawId) {
        continue;
      }
      const id = capability.normalizeCanonicalId(rawId);
      if (!seen.has(id)) {
        seen.add(id);
        candidateIds.push(id);
      }
      if (candidateIds.length === WEB_CANDIDATE_LIMIT) {
        break;
      }
    }
    if (candidateIds.length === WEB_CANDIDATE_LIMIT) {
      break;
    }
  }

  const expectedName = normalizeRegisteredCompanyName(query);
  const hits: BusinessRegistryHit[] = [];
  const candidates: NameSearchCandidateFailure[] = [];
  for (const id of candidateIds) {
    const hit = await handler.lookup(id, { observer, organizationId, permit });
    if (HandlerError.is(hit)) {
      return hit;
    }
    if (!hit) {
      candidates.push({ id, reason: "no-official-record" });
      continue;
    }
    const officialName = normalizeRegisteredCompanyName(hit.name);
    if (
      expectedName === null ||
      officialName === null ||
      officialName !== expectedName
    ) {
      candidates.push({
        id,
        reason: "name-mismatch",
        officialName: hit.name,
      });
      continue;
    }
    hits.push({
      ...hit,
      provenance: {
        identifierSource: "web-search",
        recordSource: "official-registry",
      },
    });
  }
  if (hits.length > 0) {
    return { type: "search", registry: handler.slug, hits };
  }
  return { type: "name-search-not-found", registry: handler.slug, candidates };
};
