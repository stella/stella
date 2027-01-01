import { panic } from "better-result";
import type { createFormatter } from "use-intl/core";

import type {
  LegislationExpressionEligibility,
  LegislationWindowEnd,
} from "@stll/api-contract/legislation-expression";
import {
  closingDayOf,
  lastCoveredDay,
} from "@stll/api-contract/statute-version";

import { parseDeterministicDate } from "@/lib/deterministic-date";
import { EM_DASH, formatValidityDate } from "@/lib/statutes/statute-format";

type IntlFormatter = ReturnType<typeof createFormatter>;

type FormatWindowOptions = {
  format: IntlFormatter;
  endLabels: {
    open: string;
    "not-stated": string;
    "stated-until": (date: string, from: string | null) => string;
    /** A stated limit on or before the start, which leaves no day to name. */
    "force-unknown": (from: string) => string;
  };
  expression: LegislationExpressionEligibility;
  validFrom: string | null;
  end: LegislationWindowEnd;
};

/**
 * A version's window for every label and notice. A stored window is half-open,
 * its end being the first day outside it; a reader expects the closing day
 * instead ("1. 1. 2026 – 31. 12. 2026"), the way official gazettes date a
 * consolidation. `closingDayOf` says what an empty or reversed window shows.
 */
export const formatValidityRange = ({
  format,
  endLabels,
  expression,
  validFrom,
  end,
}: FormatWindowOptions): string => {
  const from = formatValidityDate(validFrom, format) ?? EM_DASH;
  switch (end.type) {
    case "ended": {
      if (parseDeterministicDate(end.on) === null) {
        return `${from} – ${EM_DASH}`;
      }
      const day = closingDayOf({
        ...expression,
        versionValidFrom: validFrom,
        on: end.on,
      });
      return `${from} – ${formatValidityDate(day, format) ?? endLabels["not-stated"]}`;
    }
    case "stated-until": {
      const isDay = parseDeterministicDate(end.on) !== null;
      const lastDay = isDay
        ? lastCoveredDay({ versionValidFrom: validFrom, on: end.on })
        : null;
      return isDay && lastDay === null
        ? endLabels["force-unknown"](from)
        : endLabels[end.type](
            formatValidityDate(lastDay, format) ?? EM_DASH,
            validFrom === null ? null : from,
          );
    }
    case "open":
    case "not-stated":
      return `${from} – ${endLabels[end.type]}`;
    default:
      end satisfies never;
      return panic("Unhandled statute window end");
  }
};
