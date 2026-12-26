import { getFormatter } from "@/i18n/i18n-store";

/** Hours and minutes as `1:30`, where a phone's column has no room for the
 *  units. Never the only wording: a reader needs `formatMinutes` beside it. */
export const formatMinutesCompact = (minutes: number): string => {
  const formatter = getFormatter();
  const hours = formatter.number(Math.floor(minutes / 60));
  const rest = formatter.number(minutes % 60, { minimumIntegerDigits: 2 });
  return `${hours}:${rest}`;
};

/**
 * Decimal hours (`2.5 hr`). A summary rounds to hundredths; a billed quantity
 * passes the scale it is stored with, or a small one would read as nothing.
 */
export const formatHours = (hours: number, maximumFractionDigits = 2): string =>
  getFormatter().number(hours, {
    style: "unit",
    unit: "hour",
    unitDisplay: "short",
    maximumFractionDigits,
  });

export const formatMinutes = (minutes: number): string => {
  const formatter = getFormatter();
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  const parts: string[] = [];
  if (hours > 0) {
    parts.push(
      formatter.number(hours, {
        style: "unit",
        unit: "hour",
        unitDisplay: "short",
      }),
    );
  }
  if (remainingMinutes > 0 || parts.length === 0) {
    parts.push(
      formatter.number(remainingMinutes, {
        style: "unit",
        unit: "minute",
        unitDisplay: "short",
      }),
    );
  }
  return parts.join(" ");
};
