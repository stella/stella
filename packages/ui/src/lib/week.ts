/**
 * Locale week data (first weekday, weekend) derived from CLDR via Intl.
 * Shared so the app shell and the date picker resolve week starts identically.
 */

/**
 * CLDR week data as `Intl.Locale#getWeekInfo()` reports it (1 = Monday …
 * 7 = Sunday). Typed here: not every supported browser has the API, so the
 * web program's built-in types leave it out and it is only read detected.
 */
export type LocaleWeekInfo = {
  readonly firstDay: number;
  readonly weekend: readonly number[];
};

const isWeekInfo = (value: unknown): value is LocaleWeekInfo =>
  typeof value === "object" &&
  value !== null &&
  "firstDay" in value &&
  typeof value.firstDay === "number" &&
  "weekend" in value &&
  Array.isArray(value.weekend) &&
  value.weekend.every((day: unknown) => typeof day === "number");

/**
 * Read CLDR week info for a locale, tolerating the legacy `weekInfo` accessor
 * on engines that predate `getWeekInfo()`. Returns undefined when unavailable
 * so callers can apply their own fallback.
 */
export const getLocaleWeekInfo = (
  locale: string,
): LocaleWeekInfo | undefined => {
  try {
    const loc = new Intl.Locale(locale);
    const getWeekInfo: unknown = Reflect.get(loc, "getWeekInfo");
    const info: unknown =
      typeof getWeekInfo === "function"
        ? Reflect.apply(getWeekInfo, loc, [])
        : Reflect.get(loc, "weekInfo");
    return isWeekInfo(info) ? info : undefined;
  } catch {
    return undefined;
  }
};

/**
 * First weekday as a day-of-week value (0 = Sunday … 6 = Saturday): Monday
 * across most of Europe, Sunday in the US, Saturday across much of the Gulf.
 * Falls back to Monday when the runtime lacks week info.
 */
export const getFirstWeekday = (locale: string): number => {
  const firstDay = getLocaleWeekInfo(locale)?.firstDay;
  // Intl reports firstDay as 1 = Monday … 7 = Sunday; map to Sunday-based days.
  return typeof firstDay === "number" ? firstDay % 7 : 1;
};

/**
 * Weekend weekdays as day-of-week values (0 = Sunday … 6 = Saturday):
 * Saturday/Sunday across the West, Friday/Saturday across much of the Gulf.
 * Falls back to Saturday/Sunday when the runtime lacks week info.
 */
export const getWeekendDays = (locale: string): ReadonlySet<number> => {
  const weekend = getLocaleWeekInfo(locale)?.weekend;
  if (weekend && weekend.length > 0) {
    // Intl reports 1 = Monday … 7 = Sunday; map to Sunday-based days.
    return new Set(weekend.map((day) => day % 7));
  }
  return new Set([0, 6]);
};
