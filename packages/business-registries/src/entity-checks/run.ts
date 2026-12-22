import { panic, Result } from "better-result";
import { Temporal } from "temporal-polyfill/full";

import { AGENT_INPUT_REFUSAL_REASON } from "@stll/agent-input";
import type { AgentInputRefusalReason } from "@stll/agent-input";
import { validate as validateCzDic } from "@stll/stdnum/cz/dic";
import { validate as validateCzIco } from "@stll/stdnum/cz/ico";
import { validate as validatePlNip } from "@stll/stdnum/pl/nip";

import type { RegistryRequestObservation } from "../shared/request-observer.js";
import { checkCzInsolvency, CZ_INSOLVENCY_SOURCE } from "./cz-insolvency.js";
import type { CzInsolvencyFinding } from "./cz-insolvency.js";
import {
  checkCzVatReliability,
  CZ_VAT_RELIABILITY_SOURCE,
} from "./cz-vat-reliability.js";
import type {
  CzVatPayerRecord,
  CzVatReliabilityFinding,
} from "./cz-vat-reliability.js";
import { checkPlVatStatus, PL_VAT_STATUS_SOURCE } from "./pl-vat-status.js";
import { EntityCheckInputError, nowInstant } from "./result.js";
import type {
  CheckedEntityCheckSubject,
  EntityCheckCancelledError,
  EntityCheckInput,
  EntityCheckOutcome,
  EntityCheckSource,
  EntityCheckSourceError,
  EntityCheckSubject,
  EntityCheckSubjectType,
  SourceAnswer,
} from "./result.js";

export const ENTITY_CHECK_KINDS = [
  "cz-insolvency",
  "cz-vat-reliability",
  "pl-vat-status",
] as const;

export type EntityCheckKind = (typeof ENTITY_CHECK_KINDS)[number];

type EntityCheckFindings = {
  "cz-insolvency": CzInsolvencyFinding;
  "cz-vat-reliability": CzVatReliabilityFinding;
  "pl-vat-status": never;
};

type EntityCheckRecords = {
  "cz-insolvency": null;
  "cz-vat-reliability": CzVatPayerRecord;
  "pl-vat-status": null;
};

type EntityCheckResultOf<TKind extends EntityCheckKind> = EntityCheckOutcome<
  TKind,
  EntityCheckFindings[TKind],
  EntityCheckRecords[TKind]
>;

export type EntityCheckResult = {
  [TKind in EntityCheckKind]: EntityCheckResultOf<TKind>;
}[EntityCheckKind];

type EntityCheckDescriptor = {
  country: "CZ" | "PL";
  source: EntityCheckSource;
  subjectTypes: readonly [EntityCheckSubjectType, ...EntityCheckSubjectType[]];
  /**
   * `derive-tax-id`: a company ID is sent as the tax ID a legal person is
   * assigned from it (CZ + IČO), and the outcome marks it derived.
   */
  companyId: "as-is" | "derive-tax-id";
};

const ENTITY_CHECKS = {
  "cz-insolvency": {
    country: "CZ",
    source: CZ_INSOLVENCY_SOURCE,
    subjectTypes: ["company-id", "person"],
    companyId: "as-is",
  },
  "cz-vat-reliability": {
    country: "CZ",
    source: CZ_VAT_RELIABILITY_SOURCE,
    subjectTypes: ["tax-id", "company-id"],
    companyId: "derive-tax-id",
  },
  "pl-vat-status": {
    country: "PL",
    source: PL_VAT_STATUS_SOURCE,
    subjectTypes: ["tax-id"],
    companyId: "as-is",
  },
} as const satisfies Record<EntityCheckKind, EntityCheckDescriptor>;

type InputResult<T> = Result<T, EntityCheckInputError>;

const invalidInput = (
  message: string,
  input: EntityCheckInput,
  reason: AgentInputRefusalReason,
) => Result.err(new EntityCheckInputError({ message, input, reason }));

// The insolvency service rejects name fragments shorter than two characters.
const MIN_NAME_LENGTH = 2;
const MAX_NAME_LENGTH = 100;

const NAME_LABELS = {
  firstName: "First name",
  lastName: "Last name",
} as const;

const normalizeName = (
  value: string,
  input: "firstName" | "lastName",
): InputResult<string> => {
  const collapsed = value.trim().replaceAll(/\s+/gu, " ");
  if (
    collapsed.length >= MIN_NAME_LENGTH &&
    collapsed.length <= MAX_NAME_LENGTH
  ) {
    return Result.ok(collapsed);
  }
  return invalidInput(
    `${NAME_LABELS[input]} must be ${MIN_NAME_LENGTH} to ${MAX_NAME_LENGTH} characters`,
    input,
    collapsed.length > MAX_NAME_LENGTH
      ? AGENT_INPUT_REFUSAL_REASON.tooLong
      : AGENT_INPUT_REFUSAL_REASON.outOfRange,
  );
};

const normalizeBirthDate = (value: string): InputResult<string> => {
  const parsed = /^\d{4}-\d{2}-\d{2}$/u.test(value)
    ? Result.try(() =>
        Temporal.PlainDate.from(value, { overflow: "reject" }),
      ).unwrapOr(null)
    : null;
  if (parsed === null) {
    return invalidInput(
      "Birth date must be an ISO date (YYYY-MM-DD)",
      "birthDate",
      AGENT_INPUT_REFUSAL_REASON.unrecognized,
    );
  }
  if (Temporal.PlainDate.compare(parsed, Temporal.Now.plainDateISO()) > 0) {
    return invalidInput(
      "Birth date cannot be in the future",
      "birthDate",
      AGENT_INPUT_REFUSAL_REASON.outOfRange,
    );
  }
  return Result.ok(parsed.toString());
};

// One entry per country a check covers; a new country fails to compile until
// it says how its business IDs are validated.
const COMPANY_ID_NORMALIZERS = {
  CZ: (value) => {
    const result = validateCzIco(value);
    return result.valid
      ? Result.ok(result.compact)
      : invalidInput(
          "Company ID must be a valid Czech IČO (8 digits)",
          "value",
          AGENT_INPUT_REFUSAL_REASON.unrecognized,
        );
  },
} as const satisfies Record<"CZ", (value: string) => InputResult<string>>;

const normalizeCompanyId = (
  country: EntityCheckDescriptor["country"],
  value: string,
): InputResult<string> =>
  country === "CZ"
    ? COMPANY_ID_NORMALIZERS[country](value)
    : invalidInput(
        "The Polish VAT status check requires a NIP",
        "value",
        AGENT_INPUT_REFUSAL_REASON.notAdmitted,
      );

// A tax ID in its prefixed form, e.g. CZ89644255. One entry per country, as
// for company IDs.
const TAX_ID_NORMALIZERS = {
  CZ: (value) => {
    const result = validateCzDic(value);
    return result.valid
      ? Result.ok(`CZ${result.compact}`)
      : invalidInput(
          "Tax ID must be a valid Czech DIČ (CZ followed by 8 to 10 digits)",
          "value",
          AGENT_INPUT_REFUSAL_REASON.unrecognized,
        );
  },
  PL: (value) => {
    const result = validatePlNip(value.trim().replace(/^PL/iu, ""));
    return result.valid
      ? Result.ok(result.compact)
      : invalidInput(
          "Tax ID must be a valid Polish NIP (10 digits)",
          "value",
          AGENT_INPUT_REFUSAL_REASON.unrecognized,
        );
  },
} as const satisfies Record<
  EntityCheckDescriptor["country"],
  (value: string) => InputResult<string>
>;

const normalizeTaxId = (
  country: EntityCheckDescriptor["country"],
  value: string,
): InputResult<string> => TAX_ID_NORMALIZERS[country](value);

const checkedSubject = (
  descriptor: EntityCheckDescriptor,
  subject: EntityCheckSubject,
): InputResult<CheckedEntityCheckSubject> =>
  Result.gen(function* () {
    switch (subject.type) {
      case "company-id": {
        const companyId = yield* normalizeCompanyId(
          descriptor.country,
          subject.value,
        );
        switch (descriptor.companyId) {
          case "as-is": {
            return Result.ok({
              type: "company-id",
              value: companyId,
            } satisfies CheckedEntityCheckSubject);
          }
          case "derive-tax-id": {
            return Result.ok({
              type: "tax-id",
              value: `${descriptor.country}${companyId}`,
              derivedFrom: { type: "company-id", value: companyId },
            } satisfies CheckedEntityCheckSubject);
          }
          default: {
            descriptor.companyId satisfies never;
            return panic("Unhandled company ID disposition");
          }
        }
      }
      case "tax-id": {
        return Result.ok({
          type: "tax-id",
          value: yield* normalizeTaxId(descriptor.country, subject.value),
          derivedFrom: null,
        } satisfies CheckedEntityCheckSubject);
      }
      case "person": {
        return Result.ok({
          type: "person",
          firstName: yield* normalizeName(subject.firstName, "firstName"),
          lastName: yield* normalizeName(subject.lastName, "lastName"),
          birthDate: yield* normalizeBirthDate(subject.birthDate),
        } satisfies CheckedEntityCheckSubject);
      }
      default: {
        subject satisfies never;
        return panic("Unhandled subject");
      }
    }
  });

/** The subject as given, for an outcome that sent nothing to the source. */
const unsentSubject = (
  subject: EntityCheckSubject,
): CheckedEntityCheckSubject =>
  subject.type === "tax-id"
    ? { type: "tax-id", value: subject.value, derivedFrom: null }
    : subject;

type EntityCheckError = EntityCheckInputError | EntityCheckCancelledError;

type SettleOptions<TKind extends EntityCheckKind, TFinding, TRecord> = {
  kind: TKind;
  subject: EntityCheckSubject;
  signal: AbortSignal | undefined;
  observer: RegistryRequestObservation;
  readPublisher: (
    subject: CheckedEntityCheckSubject,
    signal: AbortSignal | undefined,
    observer: RegistryRequestObservation,
  ) => Promise<Result<SourceAnswer<TFinding, TRecord>, EntityCheckSourceError>>;
};

// The single place a source answer becomes an outcome. `clear` is reachable
// only from a source client's explicit clear answer; every source error is
// `unavailable`.
const settle = async <TKind extends EntityCheckKind, TFinding, TRecord>({
  kind,
  subject,
  signal,
  observer,
  readPublisher,
}: SettleOptions<TKind, TFinding, TRecord>): Promise<
  Result<EntityCheckOutcome<TKind, TFinding, TRecord>, EntityCheckError>
> => {
  const descriptor: EntityCheckDescriptor = ENTITY_CHECKS[kind];
  const { source, subjectTypes } = descriptor;
  if (!subjectTypes.some((type) => type === subject.type)) {
    return Result.ok({
      status: "not-covered",
      kind,
      source,
      subject: unsentSubject(subject),
      reason: "subject-type-not-supported",
      supportedSubjectTypes: [...subjectTypes],
    } satisfies EntityCheckOutcome<TKind, TFinding, TRecord>);
  }
  const normalized = checkedSubject(descriptor, subject);
  if (normalized.isErr()) {
    return Result.err(normalized.error);
  }
  const checked = normalized.value;
  const checkedAt = nowInstant();
  const answer = await readPublisher(checked, signal, observer);
  if (answer.isErr()) {
    const error = answer.error;
    switch (error._tag) {
      case "EntityCheckCancelledError": {
        return Result.err(error);
      }
      case "EntityCheckUnavailableError": {
        return Result.ok({
          status: "unavailable",
          kind,
          source,
          subject: checked,
          checkedAt,
          reason: error.reason,
          detail: error.detail,
        } satisfies EntityCheckOutcome<TKind, TFinding, TRecord>);
      }
      default: {
        error satisfies never;
        return panic("Unhandled source error");
      }
    }
  }
  const value = answer.value;
  switch (value.type) {
    case "clear": {
      return Result.ok({
        status: "clear",
        kind,
        source,
        subject: checked,
        checkedAt,
        sourceDataAsOf: value.sourceDataAsOf,
        record: value.record,
        ...(value.vatRegistration === undefined
          ? {}
          : { vatRegistration: value.vatRegistration }),
      } satisfies EntityCheckOutcome<TKind, TFinding, TRecord>);
    }
    case "found": {
      return Result.ok({
        status: "found",
        kind,
        source,
        subject: checked,
        checkedAt,
        sourceDataAsOf: value.sourceDataAsOf,
        totalMatches: value.totalMatches,
        findings: value.findings,
        record: value.record,
      } satisfies EntityCheckOutcome<TKind, TFinding, TRecord>);
    }
    case "not-registered": {
      if (checked.type === "tax-id" && checked.derivedFrom !== null) {
        return Result.ok({
          status: "not-covered",
          kind,
          source,
          subject: checked,
          reason: "tax-id-required",
          supportedSubjectTypes: ["tax-id"],
        } satisfies EntityCheckOutcome<TKind, TFinding, TRecord>);
      }
      return Result.ok({
        status: "not-registered",
        kind,
        source,
        subject: checked,
        checkedAt,
        sourceDataAsOf: value.sourceDataAsOf,
        ...(value.vatRegistration === undefined
          ? {}
          : { vatRegistration: value.vatRegistration }),
      } satisfies EntityCheckOutcome<TKind, TFinding, TRecord>);
    }
    default: {
      value satisfies never;
      return panic("Unhandled source answer");
    }
  }
};

type EntityCheckRunner = (
  subject: EntityCheckSubject,
  signal: AbortSignal | undefined,
  observer: RegistryRequestObservation,
  options: Pick<RunEntityCheckOptions, "asOf" | "reserveRequest">,
) => Promise<Result<EntityCheckResult, EntityCheckError>>;

// One runner per kind; a new kind fails to compile until it names its source.
const ENTITY_CHECK_RUNNERS = {
  "cz-insolvency": async (subject, signal, observer) =>
    await settle({
      kind: "cz-insolvency",
      subject,
      signal,
      observer,
      readPublisher: checkCzInsolvency,
    }),
  "cz-vat-reliability": async (subject, signal, observer) =>
    await settle({
      kind: "cz-vat-reliability",
      subject,
      signal,
      observer,
      readPublisher: checkCzVatReliability,
    }),
  "pl-vat-status": async (
    subject,
    signal,
    observer,
    { asOf, reserveRequest },
  ) =>
    await settle({
      kind: "pl-vat-status",
      subject,
      signal,
      observer,
      readPublisher: async (checked, requestSignal, requestObserver) => {
        if (checked.type !== "tax-id") {
          return panic("The Polish VAT status check requires a tax ID");
        }
        return await checkPlVatStatus({
          nip: checked.value,
          asOf,
          signal: requestSignal,
          observer: requestObserver,
          reserveRequest,
        });
      },
    }),
} as const satisfies Record<EntityCheckKind, EntityCheckRunner>;

type RunEntityCheckOptions = {
  observer: RegistryRequestObservation;
  kind: EntityCheckKind;
  subject: EntityCheckSubject;
  signal?: AbortSignal | undefined;
  asOf?: string | undefined;
  reserveRequest?: ((signal?: AbortSignal) => Promise<boolean>) | undefined;
};

/**
 * Run one entity check against its official source. Source failures are
 * `unavailable` outcomes; only a malformed subject or caller cancellation is
 * an error.
 */
export const runEntityCheck = async ({
  kind,
  subject,
  signal,
  observer,
  asOf,
  reserveRequest,
}: RunEntityCheckOptions): Promise<
  Result<EntityCheckResult, EntityCheckError>
> => {
  if (asOf !== undefined) {
    if (kind !== "pl-vat-status") {
      return invalidInput(
        "An as-of date is supported only by pl-vat-status",
        "asOf",
        AGENT_INPUT_REFUSAL_REASON.conflict,
      );
    }
    const date = /^\d{4}-\d{2}-\d{2}$/u.test(asOf)
      ? Result.try(() => Temporal.PlainDate.from(asOf)).unwrapOr(null)
      : null;
    if (
      date === null ||
      Temporal.PlainDate.compare(
        date,
        Temporal.Now.plainDateISO("Europe/Warsaw"),
      ) > 0
    ) {
      return invalidInput(
        "Use a valid as-of date (YYYY-MM-DD) through today in Poland",
        "asOf",
        date === null
          ? AGENT_INPUT_REFUSAL_REASON.unrecognized
          : AGENT_INPUT_REFUSAL_REASON.outOfRange,
      );
    }
  }
  return await ENTITY_CHECK_RUNNERS[kind](subject, signal, observer, {
    asOf,
    reserveRequest,
  });
};
