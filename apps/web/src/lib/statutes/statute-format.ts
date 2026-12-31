import { panic } from "better-result";
import type { createFormatter } from "use-intl/core";

import type { LegislationWindowEnd } from "@stll/api-contract/legislation-expression";
import { lastCoveredDay } from "@stll/api-contract/statute-version";

import { parseDeterministicDate } from "@/lib/deterministic-date";

type IntlFormatter = ReturnType<typeof createFormatter>;

export const EM_DASH = "—";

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
  validFrom: string | null;
  end: LegislationWindowEnd;
};

/**
 * The last day a version is in force. A stored window is half-open, its end
 * being the day the next version takes effect; a reader expects the closing
 * day instead ("1. 1. 2026 – 31. 12. 2026"), the way official gazettes date
 * a consolidation. Null for a window that holds no day.
 */
const lastDayInForce = (
  on: string,
  versionValidFrom: string | null,
): string | null =>
  parseDeterministicDate(on) === null
    ? on
    : lastCoveredDay({ versionValidFrom, on });

/**
 * The dates a publisher stated for a version, each stored boundary formatted
 * as it is. Unlike `formatValidityRange`, the end is never stepped back to a
 * last day in force: a stated window is shown as stated, even one that closes
 * on the day it opens.
 */
export const formatStatedWindow = (window: FormatWindowOptions): string =>
  formatWindow(window, (day) => day);

/** Compact temporal-version label for chrome and version pickers. */
export const formatValidityRange = (window: FormatWindowOptions): string =>
  formatWindow(window, lastDayInForce);

const formatWindow = (
  { format, endLabels, validFrom, end }: FormatWindowOptions,
  closingDay: (on: string, validFrom: string | null) => string | null,
): string => {
  const from = formatValidityDate(validFrom, format) ?? EM_DASH;
  switch (end.type) {
    case "ended": {
      const day = closingDay(end.on, validFrom);
      return `${from} – ${day === null ? endLabels["not-stated"] : (formatValidityDate(day, format) ?? EM_DASH)}`;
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
