import { panic, Result } from "better-result";

import type {
  MatterDeadlineComputation,
  MatterDeadlineHolidayCoverage,
  MatterDeadlineJurisdiction,
  MatterDeadlinePeriodUnit,
  MatterDeadlineShift,
} from "@stll/api-contract/matter-deadlines";
import {
  computeDeadline,
  type DeadlinePeriod,
  type DeadlineShift,
  getHolidayCoverageTier,
  HOLIDAY_COVERAGE,
} from "@stll/deadlines";
import { parsePlainDate } from "@stll/time";

/** Why the engine could not compute a deadline, with the next step to take. */
type MatterDeadlineComputeFailure = {
  code:
    "invalid_trigger_date" | "date_outside_calendar" | "period_out_of_range";
  message: string;
  hint: string;
};

type MatterDeadlineComputeInput = {
  jurisdiction: MatterDeadlineJurisdiction;
  triggerDate: string;
  period: { amount: number; unit: MatterDeadlinePeriodUnit };
};

const UNIT_TO_ENGINE = {
  day: "day",
  week: "week",
  month: "month",
  year: "year",
} as const satisfies Record<MatterDeadlinePeriodUnit, DeadlinePeriod["unit"]>;

const calendarYears = (jurisdiction: MatterDeadlineJurisdiction) => {
  const coverage = HOLIDAY_COVERAGE[jurisdiction];
  return `${coverage.firstYear} to ${coverage.lastYear}`;
};

const toShift = ({ date, reason }: DeadlineShift): MatterDeadlineShift => {
  switch (reason.type) {
    case "weekend":
      return { date: date.toString(), reason: { type: "weekend" } };
    case "public-holiday":
      return {
        date: date.toString(),
        reason: { type: "public_holiday", names: [...reason.names] },
      };
    case "court-holiday":
      return {
        date: date.toString(),
        reason: { type: "court_holiday", names: [...reason.names] },
      };
    default:
      reason satisfies never;
      return panic("Unhandled non-working day reason");
  }
};

/**
 * `verified` only when every year the period touches is checked day by day
 * against the statute; otherwise the weaker tier of the pinned export.
 */
const holidayCoverage = (
  jurisdiction: MatterDeadlineJurisdiction,
  fromYear: number,
  toYear: number,
): MatterDeadlineHolidayCoverage => {
  for (let year = fromYear; year <= toYear; year++) {
    const tier = getHolidayCoverageTier(jurisdiction, year);
    if (tier !== "verified") {
      return "upstream";
    }
  }
  return "verified";
};

/**
 * Count a statutory period with the deadline engine: the trigger day is
 * excluded and an end on a weekend or public holiday moves to the next
 * working day, as the jurisdiction's rule states. Pure: no clock, database
 * or network.
 */
export const computeMatterDeadline = ({
  jurisdiction,
  triggerDate,
  period,
}: MatterDeadlineComputeInput): Result<
  MatterDeadlineComputation,
  MatterDeadlineComputeFailure
> => {
  const trigger = parsePlainDate(triggerDate);
  if (trigger === null) {
    return Result.err({
      code: "invalid_trigger_date",
      message: `"${triggerDate}" is not a calendar date.`,
      hint: "Pass the trigger date as YYYY-MM-DD, for example the day the decision was delivered.",
    });
  }
  const computed = computeDeadline({
    jurisdiction,
    trigger,
    period: { amount: period.amount, unit: UNIT_TO_ENGINE[period.unit] },
  });
  if (computed.isErr()) {
    const { error } = computed;
    switch (error.reason) {
      case "unsupported_date":
      case "calendar_failure":
        return Result.err({
          code: "date_outside_calendar",
          message: `The ${jurisdiction} holiday calendar does not cover the days this period needs.`,
          hint: `Holidays are known for ${calendarYears(jurisdiction)}; check the trigger date and period, or compute this deadline by hand.`,
        });
      case "counting_limit":
      case "adjustment_limit":
      case "date_out_of_range":
      case "invalid_period_amount":
      case "missing_target_day":
        return Result.err({
          code: "period_out_of_range",
          message: "The period cannot be counted from this trigger date.",
          hint: "Pass a positive whole number of days, weeks, months or years as the statute states it.",
        });
      case "unsupported_jurisdiction":
      case "unsupported_subdivision":
      case "invalid_rule":
      case "unsupported_calendar_capability":
      case "unsupported_calendar":
        return panic(
          `The ${jurisdiction} deadline rule cannot run: ${error.reason}`,
          error,
        );
      default:
        error satisfies never;
        return panic("Unhandled deadline engine failure", error);
    }
  }
  const { end, nominalEnd, shifts, rule } = computed.value;
  return Result.ok({
    jurisdiction,
    triggerDate: trigger.toString(),
    period: { amount: period.amount, unit: period.unit },
    nominalEndDate: nominalEnd.toString(),
    computedDate: end.toString(),
    shifts: shifts.map(toShift),
    ruleSource: rule.source,
    holidayCoverage: holidayCoverage(jurisdiction, trigger.year, end.year),
  });
};
