import type { AresCompany } from "@stll/business-registries/ares";
import { parseIsoDateLocal } from "@stll/time";

// Registry date fields represent calendar dates, even when serialized at midnight.
// Preserve the source day instead of shifting it through the viewer's time zone.
const REGISTRY_CALENDAR_DATE =
  /^(\d{4}-\d{2}-\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?)?$/u;

export const parseRegistryCalendarDate = (value: string): Date | null => {
  const day = REGISTRY_CALENDAR_DATE.exec(value)?.at(1);
  return day ? parseIsoDateLocal(day) : null;
};

const ADDRESS_LINE_KEY = "textAddress";

/** An address as one line and the parts the register splits it into. */
export type RegistryAddress = { line: string; parts: Record<string, unknown> };

const isBlank = (value: unknown): boolean =>
  value === null ||
  value === undefined ||
  value === "" ||
  (Array.isArray(value) && value.length === 0);

/** The address a register's field holds, or `null` for any other field and
 *  for an address the register gives no line for. */
export const registryAddressOf = (value: unknown): RegistryAddress | null => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const { [ADDRESS_LINE_KEY]: line, ...parts }: Record<string, unknown> = {
    ...value,
  };
  if (typeof line !== "string" || line === "") {
    return null;
  }
  return {
    line,
    parts: Object.fromEntries(
      Object.entries(parts).filter(([, part]) => !isBlank(part)),
    ),
  };
};

const states = (value: unknown, text: string): boolean =>
  value === text ||
  (typeof value === "object" &&
    value !== null &&
    Object.values(value).some((child: unknown) => states(child, text)));

type RegistryFactsOptions = {
  /** The register's own fields, without the ones the page shows elsewhere. */
  entries: readonly (readonly [string, unknown])[];
  /** The number the record is found under, which leads the list. */
  id: string;
  /** The register's field for that number. */
  idField: string;
  /** The address every register's answer carries beside its own fields. */
  textAddress: string | null;
};

/**
 * What the record's one list says, each fact once: the fields that hold
 * something and are not the number again, the fields the register keeps
 * empty, and the address where no field states it.
 */
export const registryFacts = ({
  entries,
  id,
  idField,
  textAddress,
}: RegistryFactsOptions) => {
  const facts = entries.filter(
    ([key, value]) => !isBlank(value) && !(key === idField && value === id),
  );
  return {
    facts,
    emptyKeys: entries.flatMap(([key, value]) =>
      Array.isArray(value) && value.length === 0 ? [key] : [],
    ),
    address:
      textAddress === null ||
      textAddress === "" ||
      facts.some(([, value]) => states(value, textAddress))
        ? null
        : textAddress,
  };
};

/** The registers ARES was asked and that hold nothing about the company, by
 *  their fields. One that did not answer, or was not asked, is not empty. */
export const emptyAresRegisters = ({
  rzp,
  statutoryBodies,
  vrEnrichmentStatus,
}: Pick<
  AresCompany,
  "rzp" | "statutoryBodies" | "vrEnrichmentStatus"
>): string[] => {
  const commercialAnswered =
    vrEnrichmentStatus === "complete" || vrEnrichmentStatus === "not_found";
  const noLicences =
    rzp.status === "not_found" ||
    (rzp.status === "complete" && rzp.licences.length === 0);
  return [
    ...(commercialAnswered && statutoryBodies.length === 0
      ? ["statutoryBodies"]
      : []),
    ...(noLicences ? ["rzp"] : []),
  ];
};
