import { panic, Result } from "better-result";
import * as v from "valibot";

import { contactBirthDateSchema } from "@stll/api-contract/contact-date";
import { readPrintedCourt } from "@stll/api-contract/court-identity";
import {
  ENTITY_CHECK_KINDS,
  lookupCzInsolvencyProceeding,
  observeRegistryRequest,
  parseCzInsolvencyFileNumber,
  runEntityCheck,
} from "@stll/business-registries/entity-checks";
import type {
  CzInsolvencyFileNumber,
  EntityCheckInput,
  EntityCheckKind,
  EntityCheckResult,
  EntityCheckSubject,
} from "@stll/business-registries/entity-checks";
import type { RegistryRequestObservation } from "@stll/business-registries/shared/request-observer";
import type { CountryCode } from "@stll/country-codes";

import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { DateOfBirth } from "@/api/lib/business-registries/date-of-birth";
import { reserveIsirLookup } from "@/api/lib/business-registries/isir-lookup-budget";
import { reservePlVatRequest } from "@/api/lib/business-registries/pl-request-budget";
import { runSanctionsCheck } from "@/api/lib/business-registries/sanctions-check";
import type {
  SanctionsCheckDependencies,
  SanctionsCheckResult,
} from "@/api/lib/business-registries/sanctions-check";
import type { SanctionsCompanyIdCountry } from "@/api/lib/business-registries/sanctions-check-vocabulary";
import {
  isSkTaxCheck,
  runSkTaxCheck,
  SK_TAX_CHECK_KINDS,
  type SkTaxCheckResult,
} from "@/api/lib/business-registries/sk-tax-check";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

export { CZ_INSOLVENCY_PHASES } from "@stll/business-registries/entity-checks";

// Shared by the HTTP route, the check_counterparty MCP tool and the
// counterparty_check chat tool.

/** The register checks, plus screening against every sanctions list. */
export const COUNTERPARTY_CHECK_KINDS = [
  ...ENTITY_CHECK_KINDS,
  ...SK_TAX_CHECK_KINDS,
  "sanctions",
] as const;

type CounterpartyCheckKind = (typeof COUNTERPARTY_CHECK_KINDS)[number];

export const COUNTERPARTY_CHECK_SUBJECT_TYPES = [
  "company-id",
  "tax-id",
  "person",
  "organization",
] as const satisfies readonly CounterpartyCheckSubject["type"][];

/** Who to check, as every surface reads it before the check runs. */
export type CounterpartyCheckSubject =
  | {
      type: "company-id";
      value: string;
      country: SanctionsCompanyIdCountry;
    }
  | { type: "tax-id"; value: string }
  | {
      type: "person";
      firstName: string;
      lastName: string;
      dateOfBirth: DateOfBirth | null;
      nationalityCodes: readonly CountryCode[];
    }
  | {
      type: "organization";
      name: string;
      companyId: string | null;
    };

export type CounterpartyCheckResult =
  EntityCheckResult | SkTaxCheckResult | SanctionsCheckResult;

export type RunEntityCheckSharedProps = {
  observer: RegistryRequestObservation;
  /** Every check asks a third-party source: an official register or list. */
  permit: ThirdPartyOutboundPermit;
  check: CounterpartyCheckKind;
  subject: CounterpartyCheckSubject;
  signal?: AbortSignal | undefined;
  runCheck?: typeof runEntityCheck | undefined;
  asOf?: string | undefined;
  /** Pays for an insolvency register lookup before it is sent. */
  reserveLookup?: typeof reserveIsirLookup | undefined;
  /** What the sanctions check reads: the lists, the register, the firm's jurisdictions. */
  sanctions: Omit<SanctionsCheckDependencies, "observer" | "permit"> & {
    runSanctionsCheck?: typeof runSanctionsCheck | undefined;
  };
};

const invalidSubject = (message: string, hint: string) =>
  Result.err(
    new HandlerError({
      status: 400,
      code: "validation_error",
      message,
      hint,
    }),
  );

const ISO_BIRTH_DATE = /^(\d{4})-(\d{2})-(\d{2})$/u;

type DayDateOfBirth = Extract<DateOfBirth, { precision: "day" }>;

/** Whether a date at any precision says nothing the full date denies. */
const agreesWith = (full: DayDateOfBirth, partial: DateOfBirth): boolean => {
  if (partial.year !== full.year) {
    return false;
  }
  switch (partial.precision) {
    case "year": {
      return true;
    }
    case "month": {
      return partial.month === full.month;
    }
    case "day": {
      return partial.month === full.month && partial.day === full.day;
    }
    default: {
      partial satisfies never;
      return panic("Unhandled date of birth precision");
    }
  }
};

/**
 * A person's birth date from the two ways a caller may give it: a full ISO
 * date, or a date at the precision known. Both at once must not contradict
 * each other: a full date beside a year-only date of the same year is the
 * full date. A day-precision date must exist in the calendar.
 */
export const personDateOfBirth = ({
  birthDate,
  dateOfBirth,
}: {
  birthDate: string | undefined;
  dateOfBirth: DateOfBirth | undefined;
}): Result<DateOfBirth | null, HandlerError> => {
  const parts = birthDate === undefined ? null : ISO_BIRTH_DATE.exec(birthDate);
  if (birthDate !== undefined && parts === null) {
    return invalidSubject(
      "The birth date must be an ISO date (YYYY-MM-DD)",
      "Send the full date as YYYY-MM-DD, or the date of birth at the precision known.",
    );
  }
  const fromBirthDate: DayDateOfBirth | null =
    parts === null
      ? null
      : {
          precision: "day",
          year: Number(parts[1]),
          month: Number(parts[2]),
          day: Number(parts[3]),
        };
  if (
    fromBirthDate !== null &&
    dateOfBirth !== undefined &&
    !agreesWith(fromBirthDate, dateOfBirth)
  ) {
    return invalidSubject(
      "The full birth date and the date of birth name different dates",
      "Send one of them: the full birth date, or the date of birth when only the year or month is known.",
    );
  }
  const reconciledDate = fromBirthDate ?? dateOfBirth ?? null;
  if (
    reconciledDate !== null &&
    !v.safeParse(contactBirthDateSchema, reconciledDate).success
  ) {
    return invalidSubject(
      "The birth date must be from 1900 through today",
      "Send a date from 1900 through today at the precision known.",
    );
  }
  return Result.ok(reconciledDate);
};

const pad = (value: number) => String(value).padStart(2, "0");

/**
 * Whether a register check screens a natural person. The one that does needs
 * the full birth date; the other answers only for a tax or company ID.
 */
const REGISTER_CHECKS_SCREEN_PERSONS = {
  "cz-insolvency": true,
  "cz-vat-reliability": false,
  "pl-vat-status": false,
} as const satisfies Record<EntityCheckKind, boolean>;

// The register checks cover Czech subjects and a person by full birth date.
const toEntityCheckSubject = (
  check: EntityCheckKind,
  subject: CounterpartyCheckSubject,
): Result<EntityCheckSubject, HandlerError> => {
  if (check === "pl-vat-status" && subject.type !== "tax-id") {
    return invalidSubject(
      "The Polish VAT status check requires a NIP",
      'Send the Polish NIP as subject type "tax-id".',
    );
  }
  switch (subject.type) {
    case "company-id": {
      return subject.country === "CZ"
        ? Result.ok({ type: "company-id", value: subject.value })
        : invalidSubject(
            `The ${check} check covers Czech companies only`,
            `Use check "sanctions" for a company registered in ${subject.country}.`,
          );
    }
    case "tax-id": {
      return Result.ok(subject);
    }
    case "person": {
      const { dateOfBirth } = subject;
      if (dateOfBirth?.precision === "day") {
        return Result.ok({
          type: "person",
          firstName: subject.firstName,
          lastName: subject.lastName,
          birthDate: `${dateOfBirth.year}-${pad(dateOfBirth.month)}-${pad(dateOfBirth.day)}`,
        });
      }
      // Asking for a birth date the check would not use sends the caller
      // after the wrong fix.
      return REGISTER_CHECKS_SCREEN_PERSONS[check]
        ? invalidSubject(
            `The ${check} check needs the person's full birth date`,
            "Pass the birth date with year, month and day, or ask the user for it.",
          )
        : invalidSubject(
            `The ${check} check does not screen persons`,
            'It takes a tax ID or a company ID. Use check "sanctions" to screen a person by name.',
          );
    }
    case "organization": {
      // An organization by name is the sanctions check's subject. Reading its
      // registration number as a company ID would lose which country issued
      // it and could send a foreign ID to a Czech register.
      return invalidSubject(
        `The ${check} check does not take an organization by name`,
        'Pass subject type company-id with the company\'s IČO, or use check "sanctions" to screen the name.',
      );
    }
    default: {
      subject satisfies never;
      return panic("Unhandled subject");
    }
  }
};

/** The tool input an entity check refused, as the tool's input names it. */
const refusedInputPath = (
  input: EntityCheckInput,
  subject: EntityCheckSubject,
): string => {
  switch (input) {
    case "value":
      return subject.type === "tax-id"
        ? "subject.tax_id"
        : "subject.company_id";
    case "firstName":
      return "subject.first_name";
    case "lastName":
      return "subject.last_name";
    case "birthDate":
      return "subject.birth_date";
    case "asOf":
      return "as_of";
    case "fileNumber":
    case "courtCode":
      return panic(`An entity check refused ${input}`);
    default:
      input satisfies never;
      return panic("Unhandled entity check input");
  }
};

const runRegisterCheck = async ({
  check,
  observer,
  subject,
  signal,
  runCheck,
  asOf,
  reserveLookup = reserveIsirLookup,
}: {
  check: EntityCheckKind;
  observer: RegistryRequestObservation;
  subject: CounterpartyCheckSubject;
  signal: AbortSignal | undefined;
  runCheck: typeof runEntityCheck;
  asOf?: string | undefined;
  /** Pays for an insolvency register lookup before it is sent. */
  reserveLookup?: typeof reserveIsirLookup;
}): Promise<Result<EntityCheckResult, HandlerError>> => {
  const entitySubject = toEntityCheckSubject(check, subject);
  if (entitySubject.isErr()) {
    return Result.err(entitySubject.error);
  }
  if (check === "cz-insolvency") {
    // The register's request limits are shared with the corpus walk.
    const paid = await reserveLookup(signal);
    if (paid.isErr()) {
      return Result.err(
        new HandlerError({
          status: 503,
          code: "upstream_unavailable",
          message: paid.error.message,
          retryable: true,
        }),
      );
    }
  }
  const result = await runCheck({
    observer,
    kind: check,
    subject: entitySubject.value,
    signal,
    ...(check === "pl-vat-status"
      ? { asOf, reserveRequest: reservePlVatRequest }
      : {}),
  });
  if (result.isOk()) {
    return Result.ok(result.value);
  }
  const error = result.error;
  switch (error._tag) {
    case "EntityCheckInputError": {
      return Result.err(
        new HandlerError({
          status: 400,
          code: "validation_error",
          message: error.message,
          issues: [
            {
              path: refusedInputPath(error.input, entitySubject.value),
              message: error.message,
              reason: error.reason,
            },
          ],
        }),
      );
    }
    case "EntityCheckCancelledError": {
      return Result.err(
        new HandlerError({
          status: 503,
          code: "entity_check_cancelled",
          message: "The check was cancelled before the source answered",
        }),
      );
    }
    default: {
      error satisfies never;
      return panic("Unhandled error");
    }
  }
};

type RunRegisterEntityCheckProps = {
  observer: RegistryRequestObservation;
  /** A register check asks a third-party source. */
  permit: ThirdPartyOutboundPermit;
  check: EntityCheckKind;
  subject: CounterpartyCheckSubject;
  signal: AbortSignal | undefined;
};

/** One register check, for callers that never screen sanctions lists. */
export const runRegisterEntityCheck = async ({
  permit: _permit,
  ...props
}: RunRegisterEntityCheckProps): Promise<
  Result<EntityCheckResult, HandlerError>
> => await runRegisterCheck({ ...props, runCheck: runEntityCheck });

/**
 * Screen a subject against one official source, or against every sanctions
 * list. A source that could not answer is an `unavailable` outcome, not an
 * error: the caller must see that the check did not run rather than a
 * missing result.
 */
export const runEntityCheckShared = async ({
  observer,
  permit,
  check,
  subject,
  signal,
  runCheck = runEntityCheck,
  asOf,
  reserveLookup,
  sanctions,
}: RunEntityCheckSharedProps): Promise<
  Result<CounterpartyCheckResult, HandlerError>
> => {
  if (check !== "pl-vat-status" && asOf !== undefined) {
    return invalidSubject(
      "An as-of date is supported only by pl-vat-status",
      "Omit the as-of date for other checks.",
    );
  }
  if (isSkTaxCheck(check)) {
    return await runSkTaxCheck({
      check,
      observer,
      observeSnapshotRequest: () => observeRegistryRequest(observer),
      permit,
      subject,
      signal,
    });
  }
  if (check !== "sanctions") {
    return await runRegisterCheck({
      check,
      observer,
      subject,
      signal,
      runCheck,
      asOf,
      ...(reserveLookup === undefined ? {} : { reserveLookup }),
    });
  }
  if (subject.type === "tax-id") {
    return invalidSubject(
      "The sanctions check screens a name, and a tax ID alone has none",
      "Pass subject type company-id (resolved to the company's name through its register), organization with the name, or person.",
    );
  }
  const { runSanctionsCheck: run = runSanctionsCheck, ...dependencies } =
    sanctions;
  return await run({
    subject,
    dependencies: { ...dependencies, observer, permit },
  });
};

const ISIR_PROCEEDING_LOOKUP_TIMEOUT_MS = 30_000;

const isirProceedingUnavailable = () =>
  Result.err({
    code: "upstream_unavailable",
    message: "The insolvency register could not complete the lookup",
    hint: "Retry the same lookup later.",
    retryable: true,
  } as const);

/**
 * A court input as the register names it: a printed name the court directory
 * reads (any case, diacritics, punctuation or alias) becomes the court's
 * official name, which is the register's; anything else goes on as given.
 */
const registerCourtName = (court: string) => {
  const named = readPrintedCourt("CZE", court);
  return named.type === "court" ? named.court.name : court;
};

/** The proceeding a printed file number names, or why it names none. */
export const parseIsirFileNumber = ({
  fileNumber,
  courtCode,
}: Parameters<typeof parseCzInsolvencyFileNumber>[0]) =>
  parseCzInsolvencyFileNumber({
    fileNumber,
    courtCode:
      courtCode === undefined ? undefined : registerCourtName(courtCode),
  }).mapError(
    ({ message, input, reason }) =>
      ({
        code: "validation_error",
        message,
        hint: "Use KSPH 38 INS 1234/2024, or provide 38 INS 1234/2024 with the court's code (KSPH) or name (Krajský soud v Praze).",
        input,
        reason,
      }) as const,
  );

type IsirLookupInput = {
  fileNumber: CzInsolvencyFileNumber;
  observer: RegistryRequestObservation;
  signal?: AbortSignal | undefined;
};

export const lookupIsirProceeding = async ({
  fileNumber: { courtCode, senate, serial, year },
  observer,
  signal,
}: IsirLookupInput) => {
  const timeout = AbortSignal.timeout(ISIR_PROCEEDING_LOOKUP_TIMEOUT_MS);
  const lookupSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const reservation = await reserveIsirLookup(lookupSignal);
  if (reservation.isErr()) {
    return isirProceedingUnavailable();
  }
  const answer = await lookupCzInsolvencyProceeding({
    fileNumber: `${senate} INS ${serial}/${year}`,
    courtCode,
    signal: lookupSignal,
    observer,
  });
  if (answer.isErr()) {
    return isirProceedingUnavailable();
  }

  const result = answer.value;
  switch (result.type) {
    case "clear":
      return Result.err({
        code: "not_found",
        message:
          "The insolvency register found no proceeding for this file number",
        hint: "Verify the court prefix and file number on the court document, then repeat the lookup.",
      } as const);
    case "found": {
      const [finding, ...otherFindings] = result.findings;
      if (
        otherFindings.some(
          (other) =>
            other.phase !== finding.phase ||
            other.stateCode !== finding.stateCode ||
            other.insolvencyDeclaredOn !== finding.insolvencyDeclaredOn ||
            other.insolvencyEndedOn !== finding.insolvencyEndedOn,
        )
      ) {
        return isirProceedingUnavailable();
      }
      return Result.ok({
        fileNumber: finding.fileNumber,
        court: finding.court ?? result.docket.courtCode,
        courtCode: result.docket.courtCode,
        phase: finding.phase,
        stateCode: finding.stateCode,
        insolvencyDeclaredOn: finding.insolvencyDeclaredOn,
        insolvencyEndedOn: finding.insolvencyEndedOn,
        sourceDataAsOf: result.sourceDataAsOf,
        source_url: finding.url,
      });
    }
    default:
      result satisfies never;
      return panic("Unknown insolvency proceeding result");
  }
};
