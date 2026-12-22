import { panic } from "better-result";

import { isEligibleLegislationExpression } from "@stll/api-contract/legislation-expression";
import { Temporal } from "@stll/time";

import {
  type VALID_FROM_FIELD,
  type VALID_UNTIL_FIELD,
  type WINDOW_ERA_FIELD,
  WINDOW_ERAS,
  type WindowEra,
} from "@/api/lib/legal-search/corpus-index-config";
import type { LegislationIndexWindowContract } from "@/api/lib/legal-search/corpus-index-manifest";
import type { LegislationV2ProjectionInput } from "@/api/lib/legal-search/corpus-index-projection-descriptor";

/**
 * A version's validity window as the index holds it, and the clause that asks
 * the index for a date.
 *
 * PostgreSQL decides which version applies (`legislation-validity-window.ts`).
 * The index only has to return every version PostgreSQL would accept, so both
 * halves here may admit more than `windowAppliesOn` and never less. The fields are
 * always written, because the engine refuses a document without its timestamp
 * field, so "no start" and "no end" are days of their own.
 */

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/u;

const isoDate = (value: string): string =>
  ISO_DATE.test(value)
    ? value
    : panic(`Legislation index date is not canonical: ${value}`);

const shifted = (date: string, days: number): string =>
  Temporal.PlainDate.from(date).add({ days }).toString();

type ClampOptions = { value: string; min: string; max: string };

/** ISO dates of four-digit years order as text. */
const clamped = ({ value, min, max }: ClampOptions): string => {
  if (value < min) {
    return min;
  }
  return value > max ? max : value;
};

type LegislationIndexDateRange = Pick<
  LegislationIndexWindowContract,
  "floor" | "ceiling"
>;

/**
 * A stated date as the index holds it and as a query bounds it: the nearest
 * day of the contract's range. Documents and bounds move by the same rule, so
 * a range still reaches every document whose stated date lies in it.
 */
const indexedDate = (
  { floor, ceiling }: LegislationIndexDateRange,
  value: string,
): string =>
  clamped({ value: isoDate(value), min: floor, max: shifted(ceiling, -1) });

/** `effective_date` as the index holds it. */
export const legislationIndexEffectiveDate = (
  contract: LegislationIndexDateRange,
  effectiveDate: string | null,
): string | undefined =>
  effectiveDate === null ? undefined : indexedDate(contract, effectiveDate);

type LegislationEffectiveDateBounds = {
  from: string | undefined;
  to: string | undefined;
};

/** The versions whose `effective_date` lies between two stated days. */
export const legislationEffectiveDateClause = (
  contract: LegislationIndexDateRange | null,
  { from, to }: LegislationEffectiveDateBounds,
): string => {
  const bound = (value: string | undefined): string => {
    if (value === undefined) {
      return "*";
    }
    // A generation without the range holds the dates as stated.
    return contract === null ? value : indexedDate(contract, value);
  };
  return `effective_date:[${bound(from)} TO ${bound(to)}]`;
};

type LegislationWindowInput = Pick<
  LegislationV2ProjectionInput,
  "versionValidFrom" | "versionValidTo" | "expressionKind" | "windowDisposition"
>;

type LegislationIndexWindow = {
  [VALID_FROM_FIELD]: string;
  [VALID_UNTIL_FIELD]: string;
  [WINDOW_ERA_FIELD]: WindowEra;
};

/** The first day `input` no longer answers for. */
const validUntil = (
  { floor, ceiling }: LegislationIndexWindowContract,
  input: LegislationWindowInput,
): string => {
  // A version with no stated start has no window to leave: its stored status
  // is what every read shows, so no date may skip it.
  if (input.versionValidFrom === null) {
    return ceiling;
  }
  if (!isEligibleLegislationExpression(input)) {
    return floor;
  }
  return input.versionValidTo === null
    ? ceiling
    : clamped({
        value: isoDate(input.versionValidTo),
        min: shifted(floor, 1),
        max: ceiling,
      });
};

export const legislationIndexWindow = (
  contract: LegislationIndexWindowContract,
  input: LegislationWindowInput,
): LegislationIndexWindow => {
  const until = validUntil(contract, input);
  return {
    valid_from:
      input.versionValidFrom === null
        ? contract.floor
        : indexedDate(contract, input.versionValidFrom),
    valid_until: until,
    window_era:
      until <= contract.horizon ? WINDOW_ERAS.past : WINDOW_ERAS.recent,
  };
};

type LegislationWindowDays = {
  /** The versions wanted had opened by this day. */
  openedBy: string;
  /** And had not ended by this one. */
  openOn: string;
};

/**
 * The versions whose window covers the days between `openOn` and `openedBy`.
 * The end is a range over the engine's timestamp field, so the engine skips
 * every split of versions that ended earlier without opening it.
 */
export const legislationWindowClause = (
  contract: LegislationIndexWindowContract,
  { openedBy, openOn }: LegislationWindowDays,
): string =>
  `${contract.fromField}:[* TO ${indexedDate(contract, openedBy)}] AND ${contract.untilField}:{${indexedDate(contract, openOn)} TO *}`;

/**
 * The days "today" can name while PostgreSQL's and this process's clocks and
 * time zones disagree about the date.
 */
export const legislationTodayWindow = (
  now: Temporal.Instant,
): LegislationWindowDays => {
  const today = now.toZonedDateTimeISO("UTC").toPlainDate();
  return {
    openedBy: today.add({ days: 1 }).toString(),
    openOn: today.subtract({ days: 1 }).toString(),
  };
};
