import { panic, Result } from "better-result";

import type { RegistryRequestObservation } from "@stll/business-registries/shared/request-observer";
import type { CountryCode } from "@stll/country-codes";

import type { ScopedDb } from "@/api/db/safe-db-types";
import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { SafeId } from "@/api/lib/branded-types";
import type { DateOfBirth } from "@/api/lib/business-registries/date-of-birth";
import {
  BUSINESS_REGISTRY_DISPATCH,
  NO_REGISTRY_WEB_SEARCH,
} from "@/api/lib/business-registries/dispatch";
import type { executeRegistryLookup } from "@/api/lib/business-registries/dispatch";
import { lookupBusinessRegistryShared } from "@/api/lib/business-registries/registry-lookup";
import {
  POLISH_SANCTIONS_COVERAGE_NOTE,
  SANCTIONS_COMPANY_REGISTRY_BY_COUNTRY,
} from "@/api/lib/business-registries/sanctions-check-vocabulary";
import type {
  SanctionsCompanyIdCountry,
  SanctionsCompanyRegistry,
} from "@/api/lib/business-registries/sanctions-check-vocabulary";
import { loadPracticeJurisdictions } from "@/api/lib/db/practice-jurisdictions";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  SANCTIONS_SUBJECT_ERROR_MESSAGES,
  screenSanctionsSubject,
  signedInScreening,
  unavailableSanctionsScreening,
} from "@/api/lib/lists/sanctions/screening-service";
import type {
  SanctionsPossibleMatch,
  SanctionsScreeningSubject,
  SignedInSanctionsScreening,
} from "@/api/lib/lists/sanctions/screening-service";
import type { SanctionsSignedInUnavailableReason } from "@/api/lib/lists/sanctions/screening-vocabulary";

// The sanctions check of the counterparty check: resolves the subject the
// caller named into a name to screen, reads the firm's practice
// jurisdictions (which only label each list binding or informational), and
// hands both to the shared screening service. Nothing here logs the subject.

const HUNGARIAN_SANCTIONS_COVERAGE_NOTE =
  "Screening excludes Hungary’s national terrorism sanctions list.";

const COMPANY_ID_FORMATS = {
  CZ: "Czech IČO (8 digits)",
  SK: "Slovak IČO (8 digits)",
  PL: "Polish KRS number (10 digits)",
  GB: "UK Companies House company number (CRN)",
} as const satisfies Record<SanctionsCompanyIdCountry, string>;

/** Who the caller asked to screen, as the counterparty check reads it. */
type SanctionsCheckSubject =
  | {
      type: "company-id";
      value: string;
      country: SanctionsCompanyIdCountry;
    }
  | {
      type: "organization";
      name: string;
      /** Screened as an identifier beside the name; no register is read. */
      companyId: string | null;
    }
  | {
      type: "person";
      firstName: string;
      lastName: string;
      dateOfBirth: DateOfBirth | null;
      nationalityCodes: readonly CountryCode[];
    };

/** The subject as screened, so a reader sees which name was used. */
type SanctionsCheckedSubject =
  | {
      type: "organization";
      name: string;
      identifiers: string[];
      /** Set when the name came from a register rather than the caller. */
      resolvedFrom: {
        type: "company-id";
        value: string;
        country: SanctionsCompanyIdCountry;
        registry: SanctionsCompanyRegistry;
      } | null;
    }
  | {
      type: "person";
      name: string;
      dateOfBirth: DateOfBirth | null;
      nationalityCodes: CountryCode[];
    }
  | {
      /** A company ID whose name could not be resolved; nothing was screened. */
      type: "company-id";
      value: string;
      country: SanctionsCompanyIdCountry;
    };

type PublisherLinkedMatch = Omit<SanctionsPossibleMatch, "sourceUrl"> & {
  source_url: string;
};

/** A list's matches with each publisher link under `source_url`: a list
 * with no match keeps its empty tuple, a possible match its first entry. */
type PublisherLinkedMatches<TMatches> = TMatches extends []
  ? []
  : [PublisherLinkedMatch, ...PublisherLinkedMatch[]];

/** One list's answer with each match's publisher link under `source_url`. */
type PublisherLinkedList<TList> = TList extends {
  possibleMatches: infer TMatches;
}
  ? Omit<TList, "possibleMatches"> & {
      possibleMatches: PublisherLinkedMatches<TMatches>;
    }
  : never;

/** One list's answer as the counterparty check states it. */
export type SanctionsCheckListOutcome = PublisherLinkedList<
  SignedInSanctionsScreening["lists"][number]
>;

type PublisherLinkedScreening = Omit<SignedInSanctionsScreening, "lists"> & {
  lists: SanctionsCheckListOutcome[];
};

const withLinkedMatch = ({
  sourceUrl,
  ...match
}: SanctionsPossibleMatch): PublisherLinkedMatch => ({
  ...match,
  source_url: sourceUrl,
});

const withLinkedMatches = (
  list: SignedInSanctionsScreening["lists"][number],
): SanctionsCheckListOutcome => {
  if (list.status !== "possible-match") {
    return { ...list, possibleMatches: [] };
  }
  const [first, ...rest] = list.possibleMatches;
  return {
    ...list,
    possibleMatches: [withLinkedMatch(first), ...rest.map(withLinkedMatch)],
  };
};

/**
 * A screening as the counterparty check states it: a payload names a
 * publisher link `source_url`, here as beside a register finding.
 */
export const withPublisherLinkKeys = (
  screening: SignedInSanctionsScreening,
): PublisherLinkedScreening => ({
  ...screening,
  lists: screening.lists.map(withLinkedMatches),
});

export type SanctionsCheckResult = PublisherLinkedScreening & {
  kind: "sanctions";
  subject: SanctionsCheckedSubject;
  coverageNote?: string;
};

export type SanctionsCheckDependencies = {
  observer: RegistryRequestObservation;
  /** Resolving a company ID to its name asks the company's register. */
  permit: ThirdPartyOutboundPermit;
  scopedDb: ScopedDb;
  organizationId: SafeId<"organization">;
  executeLookup?: typeof executeRegistryLookup | undefined;
  screen?: typeof screenSanctionsSubject | undefined;
  loadPracticeJurisdictions?: typeof loadPracticeCountries | undefined;
};

const invalidSubject = (message: string, hint?: string) =>
  Result.err(
    new HandlerError({
      status: 400,
      code: "validation_error",
      message,
      ...(hint !== undefined && { hint }),
    }),
  );

/** The countries the firm practises in, as stored codes. */
const loadPracticeCountries = async (
  props: Parameters<typeof loadPracticeJurisdictions>[0],
): Promise<CountryCode[]> =>
  (await loadPracticeJurisdictions(props)).map(
    (jurisdiction) => jurisdiction.countryCode,
  );

/** A register lookup the register refused as malformed input, not one it failed to answer. */
const isInputRejection = (error: HandlerError): boolean =>
  error.status === 400 || error.status === 422;

type ResolvedName =
  | {
      type: "resolved";
      subject: SanctionsScreeningSubject;
      checked: SanctionsCheckedSubject;
    }
  | { type: "unresolved"; reason: SanctionsSignedInUnavailableReason };

const resolveCompanyName = async ({
  value,
  country,
  dependencies,
}: {
  value: string;
  country: SanctionsCompanyIdCountry;
  dependencies: SanctionsCheckDependencies;
}): Promise<Result<ResolvedName, HandlerError>> => {
  const registry = SANCTIONS_COMPANY_REGISTRY_BY_COUNTRY[country];
  const format = COMPANY_ID_FORMATS[country];
  const companyId = value.trim();
  // The adapter validates through a native checksum binding; a throw there is
  // a register fault like any adapter error, not a malformed ID.
  const canonical = Result.try(() =>
    BUSINESS_REGISTRY_DISPATCH[registry].isCanonicalId(companyId),
  );
  if (canonical.isErr()) {
    return Result.ok({ type: "unresolved", reason: "registry-unavailable" });
  }
  if (!canonical.value) {
    return invalidSubject(
      `Company ID must be a valid ${format}`,
      "Pass the company's name as an organization subject if its ID is not known.",
    );
  }
  const lookup = await lookupBusinessRegistryShared({
    observer: dependencies.observer,
    permit: dependencies.permit,
    scopedDb: dependencies.scopedDb,
    organizationId: dependencies.organizationId,
    registry,
    q: companyId,
    executeLookup: dependencies.executeLookup,
    loadWebSearch: NO_REGISTRY_WEB_SEARCH,
  });
  if (lookup.isErr()) {
    if (
      country === "GB" &&
      lookup.error.code === "registry_configuration_required"
    ) {
      return Result.ok({
        type: "unresolved",
        reason: "registry-not-configured",
      });
    }
    if (
      country === "GB" &&
      lookup.error.code === "registry_credentials_rejected"
    ) {
      return Result.ok({ type: "unresolved", reason: "registry-unavailable" });
    }
    // The register refusing the ID itself (a failed checksum) is the caller's
    // to correct; only a register that could not answer (down, timed out,
    // not configured) leaves the lists unscreened for want of a name.
    return isInputRejection(lookup.error)
      ? invalidSubject(
          `Company ID must be a valid ${format}`,
          "Check the ID against the register, or pass the company's name as an organization subject.",
        )
      : Result.ok({ type: "unresolved", reason: "registry-unavailable" });
  }
  const response = lookup.value;
  if (response.type !== "lookup") {
    return Result.ok({ type: "unresolved", reason: "registry-unavailable" });
  }
  if (response.hit === null) {
    return Result.ok({ type: "unresolved", reason: "company-not-found" });
  }
  if (
    country === "PL" &&
    (response.hit.registry !== "krs" ||
      !response.hit.name.trim() ||
      response.hit.name.trim() === response.hit.id)
  ) {
    return Result.ok({ type: "unresolved", reason: "registry-unavailable" });
  }
  // The KRS client binds the upstream extract to the requested and
  // normalized number before dispatch returns the hit.
  const resolvedId = country === "PL" ? response.hit.id : companyId;
  const identifiers = [country === "GB" ? response.hit.id : resolvedId];
  return Result.ok({
    type: "resolved",
    subject: { type: "organization", name: response.hit.name, identifiers },
    checked: {
      type: "organization",
      name: response.hit.name,
      identifiers,
      resolvedFrom: {
        type: "company-id",
        value: resolvedId,
        country,
        registry,
      },
    },
  });
};

/** Normalize a name subject identically for public and in-product screening. */
export const resolveSanctionsNameSubject = (
  subject: Exclude<SanctionsCheckSubject, { type: "company-id" }>,
): Extract<ResolvedName, { type: "resolved" }> => {
  switch (subject.type) {
    case "organization": {
      const name = subject.name.trim();
      const identifiers =
        subject.companyId === null || subject.companyId.trim() === ""
          ? []
          : [subject.companyId.trim()];
      return {
        type: "resolved",
        subject: { type: "organization", name, identifiers },
        checked: {
          type: "organization",
          name,
          identifiers,
          resolvedFrom: null,
        },
      };
    }
    case "person": {
      const name = `${subject.firstName.trim()} ${subject.lastName.trim()}`;
      const { dateOfBirth } = subject;
      const nationalityCodes = [...new Set(subject.nationalityCodes)];
      return {
        type: "resolved",
        subject: {
          type: "person",
          name,
          birthDate:
            dateOfBirth === null
              ? null
              : {
                  year: dateOfBirth.year,
                  ...(dateOfBirth.precision !== "year" && {
                    month: dateOfBirth.month,
                  }),
                  ...(dateOfBirth.precision === "day" && {
                    day: dateOfBirth.day,
                  }),
                },
          nationalityCodes,
        },
        checked: { type: "person", name, dateOfBirth, nationalityCodes },
      };
    }
    default: {
      subject satisfies never;
      return panic("Unhandled sanctions subject");
    }
  }
};

const resolveSubject = async (
  subject: SanctionsCheckSubject,
  dependencies: SanctionsCheckDependencies,
): Promise<Result<ResolvedName, HandlerError>> => {
  switch (subject.type) {
    case "company-id": {
      return await resolveCompanyName({
        value: subject.value,
        country: subject.country,
        dependencies,
      });
    }
    case "organization":
    case "person": {
      return Result.ok(resolveSanctionsNameSubject(subject));
    }
    default: {
      subject satisfies never;
      return panic("Unhandled sanctions subject");
    }
  }
};

/**
 * Screen a counterparty against every sanctions list. A company named only by
 * its ID is resolved through its register first; when that fails, every list
 * is `unavailable` with the reason, never `clear`.
 */
export const runSanctionsCheck = async ({
  subject,
  dependencies,
}: {
  subject: SanctionsCheckSubject;
  dependencies: SanctionsCheckDependencies;
}): Promise<Result<SanctionsCheckResult, HandlerError>> => {
  const {
    screen = screenSanctionsSubject,
    loadPracticeJurisdictions: loadJurisdictions = loadPracticeCountries,
  } = dependencies;
  const resolved = await resolveSubject(subject, dependencies);
  if (resolved.isErr()) {
    return Result.err(resolved.error);
  }
  const jurisdictions = await Result.tryPromise({
    try: async () =>
      await loadJurisdictions({
        scopedDb: dependencies.scopedDb,
        organizationId: dependencies.organizationId,
      }),
    catch: (cause) =>
      new HandlerError({
        status: 500,
        message: "Could not read the practice jurisdictions",
        cause,
      }),
  });
  if (jurisdictions.isErr()) {
    return Result.err(jurisdictions.error);
  }
  const practiceJurisdictions = jurisdictions.value;
  const hasPolishScope =
    practiceJurisdictions.includes("PL") ||
    (subject.type === "company-id" && subject.country === "PL") ||
    (subject.type === "person" && subject.nationalityCodes.includes("PL"));
  const hasHungarianScope =
    practiceJurisdictions.includes("HU") ||
    (subject.type === "person" && subject.nationalityCodes.includes("HU"));
  const coverageNote = [
    ...(hasPolishScope ? [POLISH_SANCTIONS_COVERAGE_NOTE] : []),
    ...(hasHungarianScope ? [HUNGARIAN_SANCTIONS_COVERAGE_NOTE] : []),
  ].join(" ");
  const coverage = coverageNote ? { coverageNote } : {};
  const outcome = resolved.value;
  if (outcome.type === "unresolved") {
    if (subject.type !== "company-id") {
      return panic("Only a company ID resolves through a register");
    }
    return Result.ok({
      kind: "sanctions",
      ...coverage,
      subject: {
        type: "company-id",
        value: subject.value.trim(),
        country: subject.country,
      },
      ...withPublisherLinkKeys(
        signedInScreening(
          unavailableSanctionsScreening({
            reason: outcome.reason,
            practiceJurisdictions,
          }),
        ),
      ),
    });
  }
  const screened = await screen({
    db: dependencies.scopedDb,
    subject: outcome.subject,
    nameSource: subject.type === "company-id" ? "register" : "free-text",
    practiceJurisdictions,
  });
  if (screened.isErr()) {
    if (subject.type === "company-id") {
      return Result.ok({
        kind: "sanctions",
        ...coverage,
        subject: outcome.checked,
        ...withPublisherLinkKeys(
          signedInScreening(
            unavailableSanctionsScreening({
              reason: "load-failed",
              practiceJurisdictions,
            }),
          ),
        ),
      });
    }
    return invalidSubject(
      SANCTIONS_SUBJECT_ERROR_MESSAGES[screened.error.code],
    );
  }
  return Result.ok({
    kind: "sanctions",
    ...coverage,
    subject: outcome.checked,
    ...withPublisherLinkKeys(signedInScreening(screened.value)),
  });
};
