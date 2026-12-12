import {
  type AresCompany,
  validateIco as validateAresIco,
} from "@stll/business-registries/ares";
/**
 * Registry lookup fields.
 *
 * A manifest field with `lookup` is filled by entering only the registry
 * number (e.g. a 10-digit KRS number); at fill time the company is resolved
 * via the shared business-registry dispatch and the marker is filled with the
 * rendered company details. With an author's format template, the [token]
 * slots ("[company name], with its seat in [seat], KRS [registry number]")
 * are substituted deterministically from the hit; otherwise a registry-specific
 * default (or "name, seat") is used. Grammar and wording adjustments are not the
 * lookup's job: they happen downstream in the per-occurrence aiAdapt pass.
 *
 * The resolution dependency is injected so the module stays testable
 * without network access; {@link createDispatchLookupResolver}
 * wires the real dispatch table for the fill boundaries. A lookup that fails
 * (malformed number, no match, upstream error) rejects the request at the
 * boundary with a message naming the field — silently passing the raw number
 * into the document would be worse than an actionable error.
 */
import {
  ARES_COURT_GENITIVE_TOKEN,
  ARES_COURT_INSTRUMENTAL_TOKEN,
  getAresCourtNameGenitive,
  getAresCourtNameInstrumental,
} from "@stll/business-registries/ares/court-names";
import {
  ARES_ACTIVE_TRADE_LICENCES_TOKEN,
  ARES_DEFAULT_FORMAT_PARTS,
  ARES_FILE_REFERENCE_TOKEN,
  ARES_IDENTIFIER_SPACED_TOKEN,
  formatAresIdentifierSpaced,
  isAresCommercialCompany,
} from "@stll/business-registries/ares/default-format";
import { getAresLegalFormName } from "@stll/business-registries/ares/legal-forms";
import { validateOrgnr } from "@stll/business-registries/brreg";
import {
  BRREG_IDENTIFIER_SPACED_TOKEN,
  formatBrregIdentifierSpaced,
} from "@stll/business-registries/brreg/identifier-format";
import { validateCompanyNumber } from "@stll/business-registries/companies-house";
import {
  isBuiltInRegistryFormat,
  isClauseDrivenRegistry,
  parseRegistryFormatMarkdown,
  REGISTRY_DEFAULT_FORMAT_CLAUSES,
  type RegistryFormatSlug,
} from "@stll/business-registries/default-formats";
import { validateEstablishmentId } from "@stll/business-registries/denue";
import { validateCik } from "@stll/business-registries/edgar";
import {
  EIN_DASHED_TOKEN,
  formatEinDashed,
} from "@stll/business-registries/edgar/identifier-format";
import { validateLicenceNumber } from "@stll/business-registries/eru";
import { templateForTokens } from "@stll/business-registries/format-clauses";
import { validateTaxId } from "@stll/business-registries/gcis";
import { validateKrsNumber } from "@stll/business-registries/krs";
import {
  type OrsrCompany,
  validateIco as validateOrsrIco,
} from "@stll/business-registries/orsr";
import {
  formatOrsrCourtFile,
  formatOrsrInsert,
} from "@stll/business-registries/orsr/court-file";
import {
  getOrsrCourtNameGenitive,
  ORSR_COURT_GENITIVE_TOKEN,
} from "@stll/business-registries/orsr/court-names";
import {
  ORSR_INSERT_TOKEN,
  ORSR_SECTION_TOKEN,
} from "@stll/business-registries/orsr/default-format";
import {
  formatOrsrIdentifierSpaced,
  ORSR_IDENTIFIER_SPACED_TOKEN,
} from "@stll/business-registries/orsr/identifier-format";
import { validateBusinessId } from "@stll/business-registries/prh";
import {
  hasCanonicalShape as hasRechercheEntreprisesShape,
  type RechercheEntreprisesCompany,
} from "@stll/business-registries/recherche-entreprises";
import {
  formatSirenSpaced,
  formatSiretSpaced,
  SIREN_SPACED_TOKEN,
  SIRET_SPACED_TOKEN,
} from "@stll/business-registries/recherche-entreprises/identifier-format";
import { isIcoShape as isRpoIcoShape } from "@stll/business-registries/rpo";
import type { RegistryRequestObservation } from "@stll/business-registries/shared/request-observer";
import { validateDosId } from "@stll/business-registries/us-ny-dos";
import { validateVatFormat } from "@stll/business-registries/vies";
import {
  mapRepeatablePath,
  readRowSubPath,
  writeRowSubPath,
} from "@stll/docx-engine/repeatable-paths";
import { replaceResolvedValue } from "@stll/docx-engine/resolved-values";
import type {
  FieldLookup,
  FieldMeta,
  LookupRegistry,
  RichPatchValue,
  RichRun,
} from "@stll/docx-engine/types";
import { validateGleifLei } from "@stll/registry-protocols/gleif";
import { normalizeFdicCertificate } from "@stll/registry-protocols/us-fdic";
import { assertNever, resolvePath } from "@stll/template-conditions";
import { parseIsoDateLocal } from "@stll/time";

import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { SafeId } from "@/api/lib/branded-types";
import { activeAresLicencesText } from "@/api/lib/business-registries/ares-licences";
import type {
  BusinessRegistryHit,
  RegistryHandler,
} from "@/api/lib/business-registries/dispatch";
import {
  BUSINESS_REGISTRY_DISPATCH,
  executeRegistryLookup,
  isRegistryConfigurationRequired,
  NO_REGISTRY_WEB_SEARCH,
  registryConfigurationRequired,
} from "@/api/lib/business-registries/dispatch";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

true satisfies [
  Exclude<LookupRegistry, RegistryFormatSlug>,
  Exclude<RegistryFormatSlug, LookupRegistry>,
] extends [never, never]
  ? true
  : never;

// ── Registry-number plausibility ─────────────────────────

/** Per-registry number validation, reusing the package validators. Each is a
 *  cheap structural/checksum check on the submitted identifier; semantic
 *  existence is settled by the lookup itself. */
const LOOKUP_VALUE_VALIDATORS: Record<
  LookupRegistry,
  (input: string) => boolean
> = {
  ares: validateAresIco,
  brreg: validateOrgnr,
  "companies-house": validateCompanyNumber,
  denue: validateEstablishmentId,
  edgar: validateCik,
  eru: validateLicenceNumber,
  gcis: validateTaxId,
  gleif: validateGleifLei,
  krs: validateKrsNumber,
  orsr: validateOrsrIco,
  prh: validateBusinessId,
  "recherche-entreprises": hasRechercheEntreprisesShape,
  rpo: isRpoIcoShape,
  "us-fdic": (input) => normalizeFdicCertificate(input) !== null,
  "us-ny-dos": validateDosId,
  vies: validateVatFormat,
};

/** Human-readable registry name for error messages, from the dispatch table
 *  that owns it — a second list here could name a registry the dispatch has
 *  since renamed. */
export const lookupRegistryName = (registry: LookupRegistry): string =>
  BUSINESS_REGISTRY_DISPATCH[registry].displayName;

/** True when the submitted value has the shape of the registry's canonical
 *  number (whitespace-tolerant; semantic existence is checked by the lookup). */
export const isPlausibleLookupValue = (
  registry: LookupRegistry,
  value: string,
): boolean => LOOKUP_VALUE_VALIDATORS[registry](value);

// ── Lookup resolution (injected) ─────────────────────────

export type LookupOutcome =
  | { type: "hit"; hit: BusinessRegistryHit }
  | { type: "not-found" }
  | {
      type: "error";
      message: string;
      upstreamFailure?: HandlerError;
      /** The register is not configured: every surface refuses it alike. */
      configurationRequired?: HandlerError<428>;
    };

export type LookupResolver = (input: {
  registry: LookupRegistry;
  query: string;
}) => Promise<LookupOutcome>;

type CreateDispatchLookupResolverOptions = {
  observer: RegistryRequestObservation;
  organizationId: SafeId<"organization">;
  permit: ThirdPartyOutboundPermit;
  dispatch?: Record<LookupRegistry, RegistryHandler>;
};

const configurationRefusal = (registry: LookupRegistry): LookupOutcome => {
  const refusal = registryConfigurationRequired(registry);
  return {
    type: "error",
    message: refusal.message,
    configurationRequired: refusal,
  };
};

/**
 * The real resolver over the shared registry dispatch. The per-registry
 * adapters own timeouts (`AbortSignal.timeout`) on their upstream calls.
 * The dispatch table is injectable for tests (mirroring how dispatch.test.ts
 * stubs handlers); production callers use the default.
 */
export const createDispatchLookupResolver =
  ({
    dispatch = BUSINESS_REGISTRY_DISPATCH,
    observer,
    organizationId,
    permit,
  }: CreateDispatchLookupResolverOptions): LookupResolver =>
  async ({ registry, query }) => {
    const handler = dispatch[registry];
    // Never call a registry whose credentials are not configured (e.g.
    // Companies House / EDGAR in a self-hosted or test env). A template may
    // offer every registry, but at fill time an unavailable one fails with the
    // same answer every other surface gives.
    if (!handler.isDeployAvailable()) {
      return configurationRefusal(registry);
    }
    const response = await executeRegistryLookup({
      loadWebSearch: NO_REGISTRY_WEB_SEARCH,
      handler,
      query,
      detail: registry === "ares" ? "full" : undefined,
      observer,
      organizationId,
      permit,
    });
    if (HandlerError.is(response)) {
      if (isRegistryConfigurationRequired(response)) {
        return {
          type: "error",
          message: response.message,
          configurationRequired: response,
        };
      }
      return {
        type: "error",
        message: response.message,
        ...(registry === "orsr" && response.code === "upstream_unavailable"
          ? { upstreamFailure: response }
          : {}),
      };
    }
    if (response.type !== "lookup" || response.hit === null) {
      return { type: "not-found" };
    }
    return { type: "hit", hit: response.hit };
  };

// ── Deterministic rendering ──────────────────────────────

const COMPANIES_HOUSE_LEGAL_FORM_NAMES = new Map<string, string>([
  ["plc", "public limited company"],
  ["ltd", "private limited company"],
  [
    "private-limited-guarant-nsc",
    "private company limited by guarantee without share capital",
  ],
  [
    "private-limited-guarant-nsc-limited-exemption",
    "private company limited by guarantee without share capital",
  ],
  ["private-unlimited", "private unlimited company"],
  ["private-unlimited-nsc", "private unlimited company without share capital"],
  ["llp", "limited liability partnership"],
  ["limited-partnership", "limited partnership"],
]);

const COMPANIES_HOUSE_JURISDICTION_NAMES = new Map<string, string>([
  ["england-wales", "England and Wales"],
  ["england", "England"],
  ["wales", "Wales"],
  ["scotland", "Scotland"],
  ["northern-ireland", "Northern Ireland"],
  ["united-kingdom", "the United Kingdom"],
  ["european-union", "the European Union"],
]);

const wordsFromCode = (value: string): string => value.replaceAll("-", " ");

const companiesHouseLegalFormName = (value: string | null): string | null =>
  value === null
    ? null
    : (COMPANIES_HOUSE_LEGAL_FORM_NAMES.get(value) ?? wordsFromCode(value));

const companiesHouseJurisdictionName = (
  value: string | null | undefined,
): string | null =>
  value === null || value === undefined
    ? null
    : (COMPANIES_HOUSE_JURISDICTION_NAMES.get(value) ??
      `${wordsFromCode(value).charAt(0).toUpperCase()}${wordsFromCode(value).slice(1)}`);

const addressText = (hit: BusinessRegistryHit): string | null =>
  hit.address?.textAddress ?? hit.address?.city ?? null;

const renderGenericLookupHit = (hit: BusinessRegistryHit): string =>
  [hit.name, addressText(hit)].filter((part) => part !== null).join(", ");

const renderLabelledParts = (
  name: string,
  parts: readonly (string | null)[],
): string =>
  [`**${name}**`, ...parts.filter((part) => part !== null)].join(", ");

const renderDenueLookupHit = (hit: BusinessRegistryHit): string =>
  renderLabelledParts(hit.name, [
    `DENUE establishment ${hit.id}`,
    addressText(hit),
  ]);

const renderEdgarLookupHit = (hit: BusinessRegistryHit): string => {
  const ein =
    hit.details?.registry === "edgar" ? hit.details.company.ein : null;
  return renderLabelledParts(hit.name, [
    `SEC CIK ${hit.id}`,
    ein === null ? null : `EIN ${ein}`,
    addressText(hit),
  ]);
};

// Mirrors the ERÚ built-in format; a seat the record lacks drops its clause.
const renderEruLookupHit = (hit: BusinessRegistryHit): string => {
  const reference = `licence ERÚ č. ${hit.id}`;
  const address = addressText(hit);
  return renderLabelledParts(hit.name, [
    address === null ? null : `se sídlem ${address}`,
    reference,
  ]);
};

const renderGcisLookupHit = (hit: BusinessRegistryHit): string => {
  const authority =
    hit.details?.registry === "gcis"
      ? hit.details.company.registerOrganization
      : null;
  const address = addressText(hit);
  return [
    `**${hit.name}**`,
    `統一編號 ${hit.id}`,
    address === null ? null : `公司所在地 ${address}`,
    authority === null ? null : `登記機關 ${authority}`,
  ]
    .filter((part) => part !== null)
    .join("，");
};

// Mirrors the RPO built-in format; a legal form or seat the record lacks
// drops its clause instead of leaving an empty label.
const renderRpoLookupHit = (hit: BusinessRegistryHit): string => {
  const address = addressText(hit);
  return [
    `**${hit.name}**`,
    hit.legalForm,
    address === null ? null : `sídlo: ${address}`,
    `IČO: ${hit.id}`,
  ]
    .filter((part) => part !== null && part !== "")
    .join(", ");
};

const renderViesLookupHit = (hit: BusinessRegistryHit): string =>
  renderLabelledParts(hit.name, [`VAT number ${hit.id}`, addressText(hit)]);

/** Registry-owned built-in output. Missing particulars never produce dangling
 * clauses; non-company sources render an explicit registry reference. */
export const renderLookupHit = (hit: BusinessRegistryHit): string => {
  if (hit.registry === "ares") {
    const tokens = lookupTemplateTokens(hit);
    const company = isAresCommercialCompany(hit.legalForm);
    const parts = [
      company ? ARES_DEFAULT_FORMAT_PARTS.name : "**[company name]**",
    ];
    if (tokens["address"]) {
      parts.push(ARES_DEFAULT_FORMAT_PARTS.address);
    }
    parts.push(ARES_DEFAULT_FORMAT_PARTS.identifier);
    if (
      company &&
      tokens[ARES_COURT_INSTRUMENTAL_TOKEN] &&
      tokens[ARES_FILE_REFERENCE_TOKEN]
    ) {
      parts.push(ARES_DEFAULT_FORMAT_PARTS.registration);
    }
    return renderLookupTemplate(parts.join(", "), hit);
  }
  if (isClauseDrivenRegistry(hit.registry)) {
    // The author-facing default string and this rendering are both derived
    // from the one clause list, so the starting template an author edits and
    // the built-in output cannot drift apart.
    return renderLookupTemplate(
      templateForTokens(
        REGISTRY_DEFAULT_FORMAT_CLAUSES[hit.registry],
        lookupTemplateTokens(hit),
      ),
      hit,
    );
  }
  switch (hit.registry) {
    case "denue":
      return renderDenueLookupHit(hit);
    case "edgar":
      return renderEdgarLookupHit(hit);
    case "eru":
      return renderEruLookupHit(hit);
    case "gcis":
      return renderGcisLookupHit(hit);
    case "gleif":
      return renderLabelledParts(hit.name, [`LEI ${hit.id}`, addressText(hit)]);
    case "us-fdic":
      return renderLabelledParts(hit.name, [
        `FDIC certificate ${hit.id}`,
        addressText(hit),
      ]);
    case "us-ny-dos":
      return renderLabelledParts(hit.name, [
        `DOS ID ${hit.id}`,
        addressText(hit),
      ]);
    case "rpo":
      return renderRpoLookupHit(hit);
    case "vies":
      return renderViesLookupHit(hit);
    default: {
      return assertNever(hit.registry);
    }
  }
};

/** "court, section insert" court-file reference, or null when the registry
 *  filed none. Shared by the ARES (insert) and ORSR (insertNumber) variants. */
const formatCourtFile = (
  parts: { court: string; section: string; insert: string } | null,
): string | null =>
  parts === null ? null : `${parts.court}, ${parts.section} ${parts.insert}`;

const formatAresDate = (value: string): string => {
  const date = parseIsoDateLocal(value);
  return date === null
    ? value
    : date.toLocaleDateString("cs-CZ", { dateStyle: "medium" });
};

// Keeps the baseline `hit.id` for "registry number": the dispatch already
// sets it to the matched establishment's SIRET (14 digits) for a branch
// lookup, falling back to the SIREN — overriding with `company.siren` would
// drop the SIRET that selected the address.
const rechercheEntreprisesDetailTokens = (
  company: RechercheEntreprisesCompany,
): Record<string, string | null> => ({
  SIREN: company.siren,
  SIRET: company.matchedEstablishment?.siret ?? null,
  [SIREN_SPACED_TOKEN]: formatSirenSpaced(company.siren),
  [SIRET_SPACED_TOKEN]: company.matchedEstablishment
    ? formatSiretSpaced(company.matchedEstablishment.siret)
    : null,
  "head office address": company.headOffice?.address?.textAddress ?? null,
  "registered on": company.registeredAt,
});

const orsrDetailTokens = (
  company: OrsrCompany,
): Record<string, string | null> => {
  const { courtFile } = company;
  return {
    "share capital": company.shareCapital,
    "share capital paid": company.shareCapitalPaid,
    // Slovak citation order: the court letter belongs to the insert number
    // ("Sro 3586/B"), not in front of the reference.
    "court file": courtFile ? formatOrsrCourtFile(courtFile) : null,
    [ORSR_SECTION_TOKEN]: courtFile?.section ?? null,
    [ORSR_INSERT_TOKEN]: courtFile ? formatOrsrInsert(courtFile) : null,
    // The extract endpoint supplies the full court name; a file reference
    // parsed from a leaner payload carries only the insert letter. Both
    // resolve against the same table, so try the name first and fall back.
    [ORSR_COURT_GENITIVE_TOKEN]: courtFile
      ? (getOrsrCourtNameGenitive(courtFile.courtName ?? courtFile.court) ??
        getOrsrCourtNameGenitive(courtFile.court))
      : null,
    "registered on": company.establishedAt,
    "acting clause": company.actingClause,
  };
};

const lookupTokenDetails = (details: BusinessRegistryHit["details"]) =>
  details?.registry === "gleif" || details?.registry === "us-fdic"
    ? undefined
    : details;

const addAresCompanyTokens = (
  tokens: Map<string, string | null | undefined>,
  company: AresCompany,
) => {
  tokens.set(
    "legal form",
    company.legalForm
      ? (getAresLegalFormName(company.legalForm) ?? company.legalForm)
      : null,
  );
  if (company.rzp.status === "complete") {
    tokens.set(
      ARES_ACTIVE_TRADE_LICENCES_TOKEN,
      activeAresLicencesText(company.rzp.licences),
    );
  }
  tokens.set("share capital", company.shareCapital);
  tokens.set("court file", formatCourtFile(company.courtFile));
  tokens.set(
    ARES_COURT_INSTRUMENTAL_TOKEN,
    company.courtFile
      ? getAresCourtNameInstrumental(company.courtFile.court)
      : null,
  );
  tokens.set(
    ARES_COURT_GENITIVE_TOKEN,
    company.courtFile
      ? getAresCourtNameGenitive(company.courtFile.court)
      : null,
  );
  tokens.set(
    ARES_FILE_REFERENCE_TOKEN,
    company.courtFile?.section.trim() && company.courtFile.insert.trim()
      ? `${company.courtFile.section.trim()} ${company.courtFile.insert.trim()}`
      : null,
  );
  tokens.set(
    "registered on",
    company.dateRegistered === null
      ? null
      : formatAresDate(company.dateRegistered),
  );
  tokens.set("acting clause", company.actingClause);
  tokens.set(
    "statutory bodies",
    company.statutoryBodies
      .map(({ organName, members }) =>
        [
          organName,
          ...members.map(({ name, role, address, since }) =>
            [name, role, address, since ? `od ${formatAresDate(since)}` : null]
              .filter((part) => part !== null && part !== "")
              .join(", "),
          ),
        ].join("\n"),
      )
      .join("\n\n"),
  );
};

/** The [token] names the config UI offers, mapped onto hit fields. The
 *  baseline tokens come from the cross-registry hit (every registry); the
 *  switch adds and overrides per-registry tokens from the typed `details`
 *  payload. Exhaustive over the discriminated union so a new registry forces
 *  a branch here. */
const lookupTemplateTokens = (
  hit: BusinessRegistryHit,
): Record<string, string | null | undefined> => {
  const tokens = new Map<string, string | null | undefined>([
    ["company name", hit.name],
    ["legal form", hit.legalForm],
    ["seat", hit.address?.city ?? null],
    ["address", hit.address?.textAddress ?? null],
    ["registry number", hit.id],
    ["postal code", hit.address?.postalCode ?? null],
    ["country", hit.address?.country ?? null],
  ]);
  // Derived from the hit itself, not from `details`: the built-in ARES default
  // uses this token and must still render for a hit carrying no particulars.
  if (hit.registry === "ares") {
    tokens.set(
      ARES_IDENTIFIER_SPACED_TOKEN,
      formatAresIdentifierSpaced(hit.id),
    );
  }
  // Same for the Slovak IČO, which an ORSR search row carries without any
  // extract particulars. The Slovak grouping is "dd ddd ddd", not the Czech
  // "ddd dd ddd", so the two registries keep separate formatters.
  if (hit.registry === "orsr") {
    tokens.set(
      ORSR_IDENTIFIER_SPACED_TOKEN,
      formatOrsrIdentifierSpaced(hit.id),
    );
  }
  if (hit.registry === "brreg") {
    tokens.set(
      BRREG_IDENTIFIER_SPACED_TOKEN,
      formatBrregIdentifierSpaced(hit.id),
    );
  }
  if (hit.registry === "companies-house") {
    tokens.set("legal form", companiesHouseLegalFormName(hit.legalForm));
  }
  const details = lookupTokenDetails(hit.details);
  if (details === undefined) {
    return Object.fromEntries(tokens);
  }
  switch (details.registry) {
    case "ares":
      addAresCompanyTokens(tokens, details.company);
      break;
    case "orsr": {
      for (const [key, value] of Object.entries(
        orsrDetailTokens(details.company),
      )) {
        tokens.set(key, value);
      }
      break;
    }
    case "krs": {
      const { entity } = details;
      tokens.set("seat", entity.registeredSeat?.locality ?? null);
      tokens.set("registry number", entity.krsNumber);
      tokens.set("NIP", entity.identifiers.nip);
      tokens.set("REGON", entity.identifiers.regon);
      tokens.set(
        "share capital",
        entity.shareCapital === null
          ? null
          : `${entity.shareCapital.amount} ${entity.shareCapital.currency}`,
      );
      tokens.set("registered on", entity.registeredAt);
      break;
    }
    case "companies-house": {
      const { company } = details;
      tokens.set("legal form", companiesHouseLegalFormName(company.type));
      tokens.set("registry number", company.companyNumber);
      tokens.set("registered on", company.dateOfCreation);
      tokens.set(
        "jurisdiction",
        companiesHouseJurisdictionName(company.jurisdiction),
      );
      break;
    }
    case "denue": {
      const { establishment } = details;
      tokens.set("registry number", establishment.id);
      break;
    }
    case "brreg": {
      const { entity } = details;
      tokens.set("registry number", entity.orgnr);
      tokens.set("registered on", entity.registeredAt);
      break;
    }
    case "prh": {
      const { company } = details;
      tokens.set("registry number", company.businessId);
      tokens.set("registered on", company.registeredAt);
      break;
    }
    case "recherche-entreprises": {
      for (const [key, value] of Object.entries(
        rechercheEntreprisesDetailTokens(details.company),
      )) {
        tokens.set(key, value);
      }
      break;
    }
    case "edgar": {
      const { company } = details;
      tokens.set("registry number", company.cik);
      tokens.set("EIN", company.ein);
      tokens.set(
        EIN_DASHED_TOKEN,
        company.ein === null ? null : formatEinDashed(company.ein),
      );
      break;
    }
    case "gcis": {
      const { company } = details;
      tokens.set("registry number", company.taxId);
      tokens.set("registering authority", company.registerOrganization);
      tokens.set("registered on", company.setupDate);
      break;
    }
    case "eru": {
      tokens.set("registered on", details.licence.authorisedOn);
      break;
    }
    case "rpo": {
      tokens.set("registered on", details.entity.establishedAt);
      break;
    }
    case "us-ny-dos": {
      const { corporation } = details;
      tokens.set("registry number", corporation.dosId);
      tokens.set("registered on", corporation.initialDosFilingDate);
      tokens.set("snapshot date", corporation.snapshotDate);
      tokens.set("legal form", corporation.entityType);
      tokens.set("jurisdiction", corporation.jurisdiction);
      break;
    }
    case "vies": {
      const { validation } = details;
      tokens.set(
        "VAT number",
        `${validation.vatNumber.country}${validation.vatNumber.vat}`,
      );
      break;
    }
    default: {
      // Exhaustive over `BusinessRegistryHitDetails`: a new registry adds a
      // branch to the union and the compiler flags this `never` assignment.
      return assertNever(details);
    }
  }
  return Object.fromEntries(tokens);
};

/** Deterministic rendering of the author's format template: [tokens] are
 *  substituted from the hit; unknown or missing tokens render empty. */
export const renderLookupTemplate = (
  template: string,
  hit: BusinessRegistryHit,
): string => {
  const tokens = lookupTemplateTokens(hit);
  return template
    .replace(
      /\[(?<token>[^[\]]{1,64})\]/gu,
      (_match, raw: string) => tokens[raw.trim()] ?? "",
    )
    .replace(/ {2,}/gu, " ")
    .trim();
};

/** The rendered output for a hit: the author's format template when present
 *  (with its `**bold**` / `*italic*` markers intact — the consumer decides
 *  how to interpret them), falling back to the registry's deterministic default
 *  when there is no template or it renders empty. */
export const renderLookupOutput = (
  format: string | null | undefined,
  hit: BusinessRegistryHit,
): string => {
  if (format === null || format === undefined) {
    return renderLookupHit(hit);
  }
  const template = format.trim();
  // A saved copy of the built-in (current, or one shipped earlier) is not
  // authored text, so it keeps the particulars-aware built-in rendering.
  if (isBuiltInRegistryFormat(hit.registry, template)) {
    return renderLookupHit(hit);
  }
  if (template === "") {
    return hit.registry === "ares"
      ? renderLookupHit(hit)
      : renderGenericLookupHit(hit);
  }
  const rendered = renderLookupTemplate(template, hit);
  return rendered !== "" ? rendered : renderGenericLookupHit(hit);
};

// ── Inline markdown in the rendered output ───────────────

/**
 * Parse a rendered lookup output into formatted runs: `**bold**` and
 * `*italic*` spans become correspondingly formatted runs, everything else
 * stays a plain run. Unmatched asterisks are left literal.
 */
export const parseLookupMarkdown = (text: string): RichRun[] =>
  parseRegistryFormatMarkdown(text).map(({ text: runText, style }) => {
    if (style === "bold") {
      return { text: runText, bold: true };
    }
    if (style === "italic") {
      return { text: runText, italic: true };
    }
    return { text: runText };
  });

/** Plain text of a rendered lookup output with the `**` / `*` formatting
 *  markers removed — the live-preview path renders plain text only. */
export const stripLookupMarkdown = (text: string): string =>
  parseLookupMarkdown(text)
    .map((run) => run.text)
    .join("");

/** The fill value for a rendered lookup output: a rich multi-run patch when
 *  the author used `**bold**` / `*italic*` in the format template (the patch
 *  engine renders the runs with the marker run's other formatting intact),
 *  otherwise the plain string. */
export const lookupValueFromRendered = (text: string): RichPatchValue => {
  const runs = parseLookupMarkdown(text);
  if (!runs.some((run) => run.bold === true || run.italic === true)) {
    return text;
  }
  return { paragraphs: [{ runs }] };
};

// ── Resolution over manifest fields ──────────────────────

type LookupFieldError = {
  /** Manifest path of the lookup field. */
  path: string;
  message: string;
  configurationRequired?: HandlerError<428>;
};

/**
 * Why a fill step refused the values: the message naming each field, and the
 * typed refusal of a register nobody configured, which callers answer with
 * its own status, code and hint.
 */
export type FillStepRefusal = {
  message: string;
  configurationRequired?: HandlerError<428>;
};

export type LookupResolution =
  | { ok: true; values: Record<string, unknown> }
  | { ok: false; errors: LookupFieldError[] };

/**
 * Resolve every lookup field's submitted registry number into the rendered
 * company details. An absent or empty value is left for the fill's
 * required/unmatched diagnostics; a malformed number, a number with no match,
 * or an upstream failure produces an error naming the field.
 */
export const resolveLookupFields = async ({
  values,
  fields,
  resolve,
}: {
  values: Record<string, unknown>;
  fields: readonly FieldMeta[];
  resolve: LookupResolver;
}): Promise<LookupResolution> => {
  const lookupFields = fields.filter((field) => field.lookup !== undefined);
  if (lookupFields.length === 0) {
    return { ok: true, values };
  }

  const resolved: Record<string, unknown> = { ...values };
  const errors: LookupFieldError[] = [];

  for (const field of lookupFields) {
    const lookup = field.lookup;
    if (lookup === undefined) {
      continue;
    }
    const incoming = resolvePath(field.path, resolved);
    if (incoming === undefined) {
      // A lookup field inside an `{% for %}` loop keeps a dotted path
      // (`companies.krs`) while the value arrives as an array of rows
      // (`companies: [{ krs }]`); the direct `resolvePath` then returns
      // undefined, so each row's sub-path registry number is resolved and the
      // rendering(s) written back in place. Collect the rows first
      // (mapRepeatablePath is synchronous) and resolve them sequentially, since
      // resolution is an async, rate-limited external lookup.
      const rows: { row: Record<string, unknown>; subPath: string }[] = [];
      const mapped = mapRepeatablePath(
        resolved,
        field.path,
        ({ row, subPath }) => {
          rows.push({ row, subPath });
        },
      );
      if (mapped) {
        for (const { row, subPath } of rows) {
          await resolveLookupValue({
            lookup,
            aiAdapt: field.aiAdapt,
            path: field.path,
            incoming: readRowSubPath(row, subPath),
            resolve,
            errors,
            writeDefault: (value) => writeRowSubPath(row, subPath, value),
            writeKeyed: (key, value) => {
              // The keyed value is a FLAT dotted key on the row so the loop
              // expander's `registerItemPatchValues` flattens it to the
              // `{{companies.krs.<key>}}` marker (the base value at `subPath` is
              // a string, so a nested walk would miss `<key>`).
              row[`${subPath}.${key}`] = value;
            },
          });
        }
      }
      continue;
    }

    await resolveLookupValue({
      lookup,
      aiAdapt: field.aiAdapt,
      path: field.path,
      incoming,
      resolve,
      errors,
      writeDefault: (value) =>
        replaceResolvedValue(resolved, field.path, value),
      // The keyed values are written as a FLAT dotted key so the marker
      // resolves them directly (the base value at `field.path` is a string, so
      // a nested walk would miss `<key>`); duplicate keys keep the last template.
      writeKeyed: (key, value) => {
        Object.defineProperty(resolved, `${field.path}.${key}`, {
          value,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      },
    });
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, values: resolved };
};

type ResolveLookupValueArgs = {
  lookup: FieldLookup;
  aiAdapt: boolean | undefined;
  /** Manifest path of the lookup field, used only for error messages. */
  path: string;
  /** The submitted registry number for this value (one field, or one loop row). */
  incoming: unknown;
  resolve: LookupResolver;
  errors: LookupFieldError[];
  /** Write the default-format rendering where the registry number was read. */
  writeDefault: (value: RichPatchValue) => void;
  /** Write a keyed-format rendering under its format key (`{{path.key}}`). */
  writeKeyed: (key: string, value: RichPatchValue) => void;
};

/**
 * Resolve one submitted registry number and write its rendering(s) back via the
 * supplied writers. Shared by the top-level path and the per-row repeatable
 * path so both validate, look up, and render identically; only where the value
 * is read/written differs. Pushes a field-named error (and writes nothing) on a
 * non-string, malformed, not-found, or failed value.
 */
const resolveLookupValue = async ({
  lookup,
  aiAdapt,
  path,
  incoming,
  resolve,
  errors,
  writeDefault,
  writeKeyed,
}: ResolveLookupValueArgs): Promise<void> => {
  if (typeof incoming !== "string" || incoming.trim() === "") {
    return;
  }

  const registryName = lookupRegistryName(lookup.registry);
  if (!isPlausibleLookupValue(lookup.registry, incoming)) {
    errors.push({
      path,
      message: `Field "${path}": "${incoming}" is not a valid ${registryName} number.`,
    });
    return;
  }

  const outcome = await resolve({ registry: lookup.registry, query: incoming });
  if (outcome.type === "not-found") {
    errors.push({
      path,
      message: `Field "${path}": no company found in ${registryName} for "${incoming}".`,
    });
    return;
  }
  if (outcome.type === "error") {
    errors.push({
      path,
      message: `Field "${path}": ${registryName} lookup failed: ${outcome.message}`,
      ...(outcome.configurationRequired === undefined
        ? {}
        : { configurationRequired: outcome.configurationRequired }),
    });
    return;
  }

  // The registry is resolved once; every format renders that one hit. The
  // author's templates render deterministically ([tokens] substituted from
  // the hit); grammar and wording adjustments happen downstream in the
  // per-occurrence aiAdapt pass, never at lookup time.
  const renderHit = (format: string | null | undefined): RichPatchValue => {
    const text = renderLookupOutput(format, outcome.hit);
    // The aiAdapt pass rewrites plain string stubs only, so a Person + AI
    // lookup keeps a plain value (formatting markers stripped); otherwise
    // **bold** / *italic* spans in the format become formatted runs.
    return aiAdapt === true
      ? stripLookupMarkdown(text)
      : lookupValueFromRendered(text);
  };

  // The formats list is non-empty (lookup schema invariant). EVERY format is a
  // keyed `{{company.<key>}}` rendering of the SAME hit, so a template can
  // address the whole set by key and never write a bare marker; duplicate keys
  // keep the last template. The first format is additionally the default the
  // bare `{{company}}` marker (or its nested `company.value`) renders.
  for (const [index, format] of lookup.formats.entries()) {
    const value = renderHit(format.template);
    writeKeyed(format.key, value);
    if (index === 0) {
      writeDefault(value);
    }
  }
};

/**
 * Boundary convenience for the fill handlers: resolve lookup values in place
 * and return the combined validation message with any configuration refusal,
 * or null when every lookup resolved (or there is no manifest).
 */
export const applyLookupFields = async (
  values: Record<string, unknown>,
  manifest: { fields: FieldMeta[] } | null,
  options: {
    resolve: LookupResolver;
  },
): Promise<FillStepRefusal | null> => {
  if (!manifest) {
    return null;
  }
  const resolution = await resolveLookupFields({
    values,
    fields: manifest.fields,
    resolve: options.resolve,
  });
  if (!resolution.ok) {
    const configurationRequired = resolution.errors.find(
      (error) => error.configurationRequired !== undefined,
    )?.configurationRequired;
    return {
      message: resolution.errors.map((e) => e.message).join(" "),
      ...(configurationRequired === undefined ? {} : { configurationRequired }),
    };
  }
  for (const [key, value] of Object.entries(resolution.values)) {
    Object.defineProperty(values, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return null;
};
