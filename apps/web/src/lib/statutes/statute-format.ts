import type { createFormatter } from "use-intl/core";

import type { LegislationWindowEnd } from "@stll/api-contract/legislation-expression";
import { DAY_IN_MS } from "@stll/time";

import { parseDeterministicDate } from "@/lib/deterministic-date";

type IntlFormatter = ReturnType<typeof createFormatter>;

export const EM_DASH = "—";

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
  /** What stands in place of an end that is no day. */
  endLabels: Record<Exclude<LegislationWindowEnd["type"], "ended">, string>;
  validFrom: string | null;
  end: LegislationWindowEnd;
};

/**
 * The last day a version is in force. A stored window is half-open, its end
 * being the day the next version takes effect; a reader expects the closing
 * day instead ("1. 1. 2026 – 31. 12. 2026"), the way official gazettes date
 * a consolidation. The instant is UTC midnight, and UTC has no DST, so a
 * 24-hour step lands on the previous calendar day.
 */
const lastDayInForce = (validTo: string): Date | null => {
  const end = parseDeterministicDate(validTo);
  return end === null ? null : new Date(end.getTime() - DAY_IN_MS);
};

/**
 * The dates a publisher stated for a version, each stored boundary formatted
 * as it is. Unlike `formatValidityRange`, the end is never stepped back to a
 * last day in force: a stated window is shown as stated, even one that closes
 * on the day it opens.
 */
export const formatStatedWindow = ({
  format,
  endLabels,
  validFrom,
  end,
}: FormatWindowOptions): string =>
  `${formatValidityDate(validFrom, format) ?? EM_DASH} – ${
    end.type === "ended"
      ? (formatValidityDate(end.on, format) ?? EM_DASH)
      : endLabels[end.type]
  }`;

/** Compact temporal-version label for chrome and version pickers. */
export const formatValidityRange = ({
  format,
  endLabels,
  validFrom,
  end,
}: FormatWindowOptions): string =>
  `${formatValidityDate(validFrom, format) ?? EM_DASH} – ${
    end.type === "ended"
      ? (formatValidityDate(lastDayInForce(end.on), format) ?? EM_DASH)
      : endLabels[end.type]
  }`;
