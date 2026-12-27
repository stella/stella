/**
 * Reads a duration the way people write one: `1:30`, `1,5`, `1h30`,
 * `1 h 30 min`, `90 min`. The answer is whole minutes or the reason there is
 * none; a duration is never rounded to fit.
 */

const MINUTES_PER_HOUR = 60;

/** A bare number up to here counts hours, above it minutes. */
export const MAX_BARE_HOURS = 12;

/** The most one entry of one day can hold. */
export const MAX_DAY_MINUTES = 24 * MINUTES_PER_HOUR;

export type DurationProblem =
  /** Not a duration, or one that could mean two things. */
  | "unclear"
  /** Part of a minute is left over. */
  | "notWhole"
  | "tooLong"
  | "zero";

export type DurationReading =
  | { type: "empty" }
  | { type: "minutes"; minutes: number }
  | { type: "problem"; problem: DurationProblem };

type DurationUnit = "hour" | "minute";

/** A unit word, or a word that is also its count, as the Arabic dual is. */
type UnitWord = { unit: DurationUnit; count: number | null };

/** What people type beside the words `Intl` writes, in the languages the
 *  product ships. No word may stand for both units. */
const TYPED_UNIT_WORDS = {
  hour: [
    ...["h", "hr", "hrs", "hour", "hours"],
    ...["hod", "hodina", "hodiny", "hodin", "hodín"],
    ...["std", "stunde", "stunden"],
    ...["hora", "horas", "ora", "ore", "heure", "heures"],
    ...["t", "tund", "tundi", "ó", "óra"],
    ...["val", "valanda", "valandos", "valandų"],
    ...["st", "stunda", "stundas", "stundu"],
    ...["g", "godz", "godzina", "godziny", "godzin"],
    ...["س", "ساعة", "ساعات"],
  ],
  minute: [
    ...["m", "min", "mins", "minute", "minutes"],
    ...["minuta", "minuty", "minut", "minúta", "minúty", "minút"],
    ...["minuten", "minuto", "minutos", "minuti", "minutit"],
    ...["p", "perc", "minutė", "minutės", "minučių"],
    ...["minūte", "minūtes", "minūšu"],
    ...["د", "دقيقة", "دقائق"],
  ],
} as const satisfies Record<DurationUnit, readonly string[]>;

const UNIT_DISPLAYS = ["narrow", "short", "long"] as const;

/** One count of every plural form a product language has. */
const PLURAL_SAMPLES = [0, 1, 1.5, 2, 3, 5, 11, 21, 100] as const;

const wordKey = (word: string) => word.toLowerCase().replaceAll(".", "").trim();

const unitFormat = (
  locale: string,
  unit: DurationUnit,
  unitDisplay: (typeof UNIT_DISPLAYS)[number],
) => new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay });

const createUnitWords = (locale: string): ReadonlyMap<string, UnitWord> => {
  const words = new Map<string, UnitWord>();
  for (const unit of ["hour", "minute"] as const) {
    for (const word of TYPED_UNIT_WORDS[unit]) {
      words.set(wordKey(word), { unit, count: null });
    }
    for (const unitDisplay of UNIT_DISPLAYS) {
      const format = unitFormat(locale, unit, unitDisplay);
      for (const sample of PLURAL_SAMPLES) {
        const parts = format.formatToParts(sample);
        const word = wordKey(
          parts
            .filter(({ type }) => type === "unit")
            .map(({ value }) => value)
            .join(""),
        );
        const isCount = !parts.some(({ type }) => type === "integer");
        // One hour in Arabic is the bare unit word, which also follows a
        // number; it keeps its count for when it stands alone.
        if (word !== "" && (isCount || !words.has(word))) {
          words.set(word, { unit, count: isCount ? sample : null });
        }
      }
    }
  }
  return words;
};

/** Arabic keyboards type either set, whatever the interface writes. */
const ARABIC_NUMERALS = ["٠١٢٣٤٥٦٧٨٩", "۰۱۲۳۴۵۶۷۸۹"] as const;

const createDigits = (locale: string): ReadonlyMap<string, string> => {
  const own = new Intl.NumberFormat(locale, { useGrouping: false });
  const digits = new Map<string, string>();
  for (let digit = 0; digit <= 9; digit += 1) {
    digits.set(own.format(digit), String(digit));
    for (const numerals of ARABIC_NUMERALS) {
      digits.set(numerals.charAt(digit), String(digit));
    }
  }
  return digits;
};

const DIGITS = "0123456789";

/** What a run of plain digits counts. The patterns below let nothing else in. */
const valueOf = (digits = ""): number =>
  Array.from(digits).reduce(
    (value, digit) => value * 10 + DIGITS.indexOf(digit),
    0,
  );

type DurationLanguage = {
  digits: ReadonlyMap<string, string>;
  words: ReadonlyMap<string, UnitWord>;
};

const languages = new Map<string, DurationLanguage>();

const languageOf = (locale: string): DurationLanguage => {
  const known = languages.get(locale);
  if (known !== undefined) {
    return known;
  }
  const language = {
    digits: createDigits(locale),
    words: createUnitWords(locale),
  };
  languages.set(locale, language);
  return language;
};

const refused = (problem: DurationProblem): DurationReading => ({
  type: "problem",
  problem,
});

/** A number and what it counts, before both are put together. */
type Amount = { whole: number; hundredths: number };

/** Two digits after the mark say every whole minute of an hour that a decimal
 *  can say. More is refused: `1.500` is one thousand five hundred to some. */
const AMOUNT = /^(?<whole>\d{1,6})(?:[.,٫](?<fraction>\d{1,2}))?$/u;

const amountOf = (text: string): Amount | null => {
  const groups = AMOUNT.exec(text)?.groups;
  if (groups === undefined) {
    return null;
  }
  return {
    whole: valueOf(groups["whole"]),
    hundredths: valueOf((groups["fraction"] ?? "").padEnd(2, "0")),
  };
};

/** Durations are added up in hundredths of a minute, so no part is lost. */
const HUNDREDTHS = 100;

const inHundredths = (
  { whole, hundredths }: Amount,
  unit: DurationUnit,
): number =>
  (whole * HUNDREDTHS + hundredths) * (unit === "hour" ? MINUTES_PER_HOUR : 1);

const CLOCK = /^(?<hours>\d{1,4}) ?: ?(?<minutes>\d{2})$/u;

/** Numbers with their marks, words with the full stop that ends them, anything
 *  else. The stop of `1h.5` ends nothing: it may be a decimal mark. */
const TOKENS = /\d+(?:[.,٫]\d+)*|[\p{L}\p{M}]+(?:\.(?!\d))?|\S/gu;

/** `1 h 30 min`, `1h30`, `90 min`, `ساعتان`: hours, minutes or both. */
const readUnits = (
  text: string,
  words: DurationLanguage["words"],
): number | null => {
  const counted: { unit: DurationUnit; amount: Amount }[] = [];
  let pending: Amount | null = null;
  let separated = false;
  for (const token of text.match(TOKENS) ?? []) {
    const word = words.get(wordKey(token));
    if (word !== undefined) {
      const amount: Amount | null =
        pending ??
        (word.count === null ? null : { whole: word.count, hundredths: 0 });
      if (amount === null) {
        return null;
      }
      counted.push({ unit: word.unit, amount });
      pending = null;
      continue;
    }
    if (pending !== null) {
      return null;
    }
    // One comma may stand between the hours and the minutes.
    if (token === "," && counted.length === 1 && !separated) {
      separated = true;
      continue;
    }
    pending = amountOf(token);
    if (pending === null) {
      return null;
    }
  }
  if (pending !== null) {
    // The minutes of `1h30` go without their unit.
    counted.push({ unit: "minute", amount: pending });
  }
  const [first, second] = counted;
  if (first === undefined || counted.length > 2) {
    return null;
  }
  if (second === undefined) {
    return separated ? null : inHundredths(first.amount, first.unit);
  }
  // Hours, then the minutes of a started hour: `1h90` or `1,5 h 30 min` is
  // more likely a slip than a sum.
  if (
    first.unit !== "hour" ||
    second.unit !== "minute" ||
    first.amount.hundredths !== 0 ||
    second.amount.whole >= MINUTES_PER_HOUR
  ) {
    return null;
  }
  return (
    inHundredths(first.amount, "hour") + inHundredths(second.amount, "minute")
  );
};

const readHundredths = (
  text: string,
  words: DurationLanguage["words"],
): number | null => {
  const clock = CLOCK.exec(text)?.groups;
  if (clock !== undefined) {
    const minutes = valueOf(clock["minutes"]);
    return minutes < MINUTES_PER_HOUR
      ? (valueOf(clock["hours"]) * MINUTES_PER_HOUR + minutes) * HUNDREDTHS
      : null;
  }
  const bare = amountOf(text);
  if (bare !== null) {
    const isHours =
      bare.whole * HUNDREDTHS + bare.hundredths <= MAX_BARE_HOURS * HUNDREDTHS;
    return inHundredths(bare, isHours ? "hour" : "minute");
  }
  return readUnits(text, words);
};

/** Marks that only steer the writing direction, as `Intl` puts into Arabic. */
const DIRECTION_MARKS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

type ReadDurationOptions = {
  locale: string;
  maxMinutes?: number | undefined;
  /** A longer duration that is stored already, and may stay as it is. */
  storedMinutes?: number | undefined;
};

/** The text with the locale's own numerals as 0 to 9. */
const withPlainDigits = (
  text: string,
  digits: DurationLanguage["digits"],
): string =>
  Array.from(text, (character) => digits.get(character) ?? character).join("");

export const readDuration = (
  text: string,
  { locale, maxMinutes = MAX_DAY_MINUTES, storedMinutes }: ReadDurationOptions,
): DurationReading => {
  const { digits, words } = languageOf(locale);
  const plain = withPlainDigits(text.replaceAll(DIRECTION_MARKS, ""), digits)
    .replaceAll(/\s+/gu, " ")
    .trim();
  if (plain === "") {
    return { type: "empty" };
  }
  const total = readHundredths(plain, words);
  if (total === null) {
    return refused("unclear");
  }
  if (total === 0) {
    return refused("zero");
  }
  if (total % HUNDREDTHS !== 0) {
    return refused("notWhole");
  }
  const minutes = total / HUNDREDTHS;
  return minutes > maxMinutes && minutes !== storedMinutes
    ? refused("tooLong")
    : { type: "minutes", minutes };
};

/** Hours and minutes as they stand in their own two boxes. */
export type DurationParts = { hours: string; minutes: string };

const PART = /^\d{0,4}$/u;

const plainPart = (part: string, locale: string) =>
  withPlainDigits(part, languageOf(locale).digits);

/** Whether a box holds only digits, or nothing. */
export const isDurationPart = (part: string, locale: string) =>
  PART.test(plainPart(part, locale));

/** What both boxes come to, or null while one holds more than digits. An empty
 *  box counts nothing, and minutes past the hour carry over. */
export const partsMinutes = (
  { hours, minutes }: DurationParts,
  locale: string,
): number | null => {
  const wholeHours = plainPart(hours, locale);
  const rest = plainPart(minutes, locale);
  return PART.test(wholeHours) && PART.test(rest)
    ? valueOf(wholeHours) * MINUTES_PER_HOUR + valueOf(rest)
    : null;
};

/** The two boxes for a duration; empty where there is nothing to count. */
export const durationParts = (
  duration: number,
  locale: string,
): DurationParts => {
  const count = new Intl.NumberFormat(locale, { useGrouping: false });
  const hours = Math.floor(duration / MINUTES_PER_HOUR);
  const minutes = duration % MINUTES_PER_HOUR;
  return {
    hours: hours === 0 ? "" : count.format(hours),
    minutes: minutes === 0 ? "" : count.format(minutes),
  };
};

/** What the field holds for a stored duration: `1:30`, in the locale's own
 *  numerals; nothing for none. */
export const durationText = (minutes: number, locale: string): string => {
  if (minutes <= 0) {
    return "";
  }
  const hours = new Intl.NumberFormat(locale, { useGrouping: false }).format(
    Math.floor(minutes / MINUTES_PER_HOUR),
  );
  const rest = new Intl.NumberFormat(locale, {
    minimumIntegerDigits: 2,
  }).format(minutes % MINUTES_PER_HOUR);
  return `${hours}:${rest}`;
};

/** What was understood, in words: `1 hr 30 min`. */
export const durationWords = (minutes: number, locale: string): string => {
  const hours = Math.floor(minutes / MINUTES_PER_HOUR);
  const rest = minutes % MINUTES_PER_HOUR;
  const parts: string[] = [];
  if (hours > 0) {
    parts.push(unitFormat(locale, "hour", "short").format(hours));
  }
  if (rest > 0 || hours === 0) {
    parts.push(unitFormat(locale, "minute", "short").format(rest));
  }
  return parts.join(" ");
};
