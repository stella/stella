import { panic } from "better-result";
import type { createFormatter } from "use-intl/core";

import type {
  LegislationExpressionEligibility,
  LegislationWindowEnd,
} from "@stll/api-contract/legislation-expression";
import { closingDayOf } from "@stll/api-contract/statute-version";

import { parseDeterministicDate } from "@/lib/deterministic-date";

type IntlFormatter = ReturnType<typeof createFormatter>;

export const EM_DASH = "\u2014";

/** Missing on ordinary versions and on responses from earlier servers. */
export const normalizeClaimCutoff = <
  T extends { claimCutoff?: string | undefined },
>({
  claimCutoff,
  ...version
}: T) => ({ ...version, claimCutoff: claimCutoff ?? null });

/** Date-only validity boundary, rendered in the reader's locale. */
export const formatValidityDate = (
  value: Date | string | null,
  format: IntlFormatter,
): string | null => {
  if (value === null) {
    return null;
  }

  const date = parseDeterministicDate(value);

  return date === null
    ? null
    : format.dateTime(date, { dateStyle: "medium", timeZone: "UTC" });
};

type FormatWindowOptions = {
  format: IntlFormatter;
  endLabels: {
    open: string;
    "not-stated": string;
    "stated-until": (date: string, from: string | null) => string;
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
      const date = formatValidityDate(end.on, format) ?? EM_DASH;
      return endLabels[end.type](date, validFrom === null ? null : from);
    }
    case "open":
    case "not-stated":
      return `${from} – ${endLabels[end.type]}`;
    default:
      end satisfies never;
      return panic("Unhandled statute window end");
  }
};
