/**
 * Where the paths of a printed list belong: `(b)(2)` in `§ 1983(a)(1), (b)(2)`.
 *
 * A listed path replaces the one before it from the level its first marker
 * belongs to. The codes number their levels in a fixed order, so a marker's
 * form names its level, except where one form serves two: `(v)` is a
 * subsection or a clause. No entry is decided on its own: every reading the
 * printed markers allow is carried to the end of the list, the whole list is
 * read the ways that keep best to the order of the levels, and an entry that
 * two of them place differently is undecided, unless it continues the marker
 * printed right before it: `(iv) and (v)`.
 */

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { minOf, pushEach } from "@stll/collections";

import type { UsCode } from "./us-code-citations";

type Series =
  | "digit"
  | "lower"
  | "upper"
  | "numeral"
  | "NUMERAL"
  | "lower-pair"
  | "upper-pair";

/** Each code's levels, outermost first. The CFR sets its last two in italics. */
const LEVELS = {
  usc: [
    "lower",
    "digit",
    "upper",
    "numeral",
    "NUMERAL",
    "lower-pair",
    "upper-pair",
  ],
  cfr: [
    "lower",
    "digit",
    "numeral",
    "upper",
    "digit",
    "numeral",
    "NUMERAL",
    "lower-pair",
    "upper-pair",
  ],
} as const satisfies Record<UsCode, readonly Series[]>;

/**
 * The deepest path a list may build: neither code nests deeper. Without a
 * bound each entry of a list could be longer than the last.
 */
const LISTED_PATH_MAX_DEPTH = 8;

/**
 * The most paths a list is followed over. Court decisions list up to 14; a
 * longer run is damaged text, and reading it would cost more than it tells.
 */
export const LISTED_PATHS_MAX = 64;

/**
 * The most listed paths of one text that are followed, over all its lists.
 * Court decisions list up to 20.
 */
export const TEXT_LISTED_PATHS_MAX = 1024;

/** The most readings of one entry that are followed, the best ones first. */
const READINGS_MAX = 16;

/** What a marker may be: its series and its place in it. */
type MarkerReading = {
  series: Series;
  ordinal: number;
  /**
   * The form's usual reading; the digit a scan prints as a letter, `(a)(l)`
   * for `(a)(1)`; or one only its own predecessor suggests: `(l)` as fifty,
   * `(ii)` as the subsection after `(hh)`.
   */
  form: "usual" | "scanned" | "rare";
};

const NUMERAL = /^(?:xl|l?x{0,3})(?:ix|iv|v?i{0,3})$/u;
const NUMERAL_VALUES = { i: 1, v: 5, x: 10, l: 50 } as const;

/** The value of a numeral of `i`, `v`, `x` and `l`. */
const numeralValue = (numeral: string): number => {
  let value = 0;
  let next = 0;
  for (const letter of numeral.split("").toReversed()) {
    const digit =
      letter === "i" || letter === "v" || letter === "x" || letter === "l"
        ? NUMERAL_VALUES[letter]
        : 0;
    value += digit < next ? -digit : digit;
    next = digit;
  }
  return value;
};

const ALPHABET = "abcdefghijklmnopqrstuvwxyz";

/** The letter a scan prints for `1`. */
const SCANNED_ONE = "l";

const readingsOf = (marker: string): MarkerReading[] => {
  const digits = /^\d+/u.exec(marker)?.[0];
  if (digits !== undefined) {
    return parseIntegerToken(digits, { sign: "unsigned" }).match({
      ok: (ordinal) => [{ series: "digit", ordinal, form: "usual" }],
      err: () => [],
    });
  }
  const lower = marker.toLowerCase();
  const isLower = marker === lower;
  if (!isLower && marker !== marker.toUpperCase()) {
    return [];
  }
  const readings: MarkerReading[] = [];
  const isNumeral = NUMERAL.test(lower);
  if (/^([a-z])\1*$/u.test(lower)) {
    const place = ALPHABET.indexOf(lower.charAt(0)) + 1;
    readings.push({
      series: isLower ? "lower" : "upper",
      ordinal: (lower.length - 1) * ALPHABET.length + place,
      form: isNumeral && lower.length > 1 ? "rare" : "usual",
    });
    if (lower.length === 2) {
      readings.push({
        series: isLower ? "lower-pair" : "upper-pair",
        ordinal: place,
        form: isNumeral ? "rare" : "usual",
      });
    }
  }
  if (isNumeral) {
    readings.push({
      series: isLower ? "numeral" : "NUMERAL",
      ordinal: numeralValue(lower),
      form: lower === "l" ? "rare" : "usual",
    });
  }
  if (marker === SCANNED_ONE) {
    readings.push({ series: "digit", ordinal: 1, form: "scanned" });
  }
  return readings;
};

type LevelOption = { level: number; reading: MarkerReading };

/** A printed marker and each level it may stand at. */
type Marker = { label: string; options: readonly LevelOption[] };

const markerOf = (code: UsCode, label: string): Marker => ({
  label,
  options: readingsOf(label).flatMap((reading) =>
    LEVELS[code].flatMap((series, level) =>
      series === reading.series ? [{ level, reading }] : [],
    ),
  ),
});

/** The levels markers stand at; null for one no series holds. */
type Levels = readonly (number | null)[];

type LevelsRead = {
  levels: Levels;
  /** How far the markers stray from the order of the levels: 0 for not. */
  strays: number;
};

const SKIPPED_LEVEL = 1;
const OUT_OF_ORDER = 2;
/** What reading a marker in this form strays. */
const FORM_STRAYS = {
  usual: 0,
  scanned: 1,
  rare: 3,
} as const satisfies Record<MarkerReading["form"], number>;

const isDeeper = ({ levels }: LevelsRead, { level }: LevelOption): boolean =>
  level > (levels.findLast((held) => held !== null) ?? -1);

const extendedTo = (
  { levels, strays }: LevelsRead,
  { level, reading }: LevelOption,
): LevelsRead => {
  const from = levels.at(-1) ?? null;
  let step = 0;
  if (from !== null && level !== from + 1) {
    step = level > from ? SKIPPED_LEVEL : OUT_OF_ORDER;
  }
  return {
    levels: [...levels, level],
    strays: strays + step + FORM_STRAYS[reading.form],
  };
};

/**
 * Every way to continue `starts` over `markers`, each marker deeper than the
 * one before. Where the print allows none, the marker stands out of order.
 */
const extendLevels = (
  starts: readonly LevelsRead[],
  markers: readonly Marker[],
): readonly LevelsRead[] => {
  let reads = starts;
  for (const { options } of markers) {
    if (options.length === 0) {
      reads = reads.map(({ levels, strays }) => ({
        levels: [...levels, null],
        strays,
      }));
      continue;
    }
    const deeper = reads.flatMap((read) =>
      options.flatMap((option) =>
        isDeeper(read, option) ? [extendedTo(read, option)] : [],
      ),
    );
    if (deeper.length > 0) {
      reads = deeper;
      continue;
    }
    // Out of order, the best way to each level stands for the others.
    const best = new Map<number, LevelsRead>();
    for (const read of reads) {
      for (const option of options) {
        const next = extendedTo(read, option);
        const known = best.get(option.level);
        if (known === undefined || next.strays < known.strays) {
          best.set(option.level, next);
        }
      }
    }
    reads = [...best.values()];
  }
  return reads;
};

/** The levels of a path printed whole after its section. */
const printedLevels = (path: readonly Marker[]): readonly LevelsRead[] => {
  const [head, ...rest] = path.slice(0, LISTED_PATH_MAX_DEPTH);
  if (head === undefined) {
    return [];
  }
  const starts = head.options.map(({ level, reading }) => ({
    levels: [level],
    // A lone marker says nothing of where its section starts numbering.
    strays:
      (level === 0 || rest.length === 0 ? 0 : SKIPPED_LEVEL) +
      FORM_STRAYS[reading.form],
  }));
  return starts.length === 0 ? [] : extendLevels(starts, rest);
};

/** One way to read an entry. */
type Reading = {
  path: readonly Marker[];
  levels: Levels;
  /** Whether the codes nest this deep; a path past that is cut, not kept. */
  depth: "within" | "beyond";
  form: MarkerReading["form"];
  /** How far the list read this way up to here strays from the levels. */
  strays: number;
  /** The best ways to read the entry before it. */
  after: Step[];
};

/**
 * How a marker follows the entry before it: right after its last marker
 * (`(iv) and (v)`), right after one further out, or neither.
 */
type Follows = "last" | "outer" | "none";

type Step = { reading: Reading; follows: Follows };

/** A path and those listed after it. */
export type PathList = {
  code: UsCode;
  /** The path printed after the section's number, empty for none. */
  printed: readonly string[];
  /**
   * Every reading of each entry, none before a second path is listed, or
   * "lost" once the list is past a bound.
   */
  entries: Reading[][] | "lost";
  /** The strays of the best reading let go, null while all are followed. */
  letGo: number | null;
};

export const startPathList = (
  code: UsCode,
  path: readonly string[],
): PathList => ({ code, printed: path, entries: [], letGo: null });

const printedReadings = ({ code, printed }: PathList): Reading[] => {
  const path = printed.map((label) => markerOf(code, label));
  return printedLevels(path).map(({ levels, strays }) => ({
    path,
    levels,
    depth: "within",
    form: "usual",
    strays,
    after: [],
  }));
};

/**
 * What a path after another turned out to be: an entry of the list, whether
 * or not it has a place, or no entry at all.
 */
type PathContinuation = "entry" | "none";

/** How an entry is joined to the one before it: `and (2)`, `-(2)`. */
export type PathJoin = "listed" | "range-end";

type Placement = {
  path: Marker[];
  levels: Levels;
  form: MarkerReading["form"];
  /** The marker's distance from the one it replaces. */
  distance: number;
  strays: number;
  follows: Follows;
};

const placementsOf = (
  previous: Reading,
  markers: readonly [Marker, ...Marker[]],
  join: PathJoin,
): Placement[] => {
  const [head, ...rest] = markers;
  return head.options.flatMap(({ level, reading }) =>
    previous.levels.flatMap((held, from) => {
      const replaced = previous.path[from];
      if (held !== level || replaced === undefined) {
        return [];
      }
      const ordinal = replaced.options.find(
        (option) => option.reading.series === reading.series,
      )?.reading.ordinal;
      if (ordinal === undefined) {
        return [];
      }
      const distance = reading.ordinal - ordinal;
      const isLast = from === previous.path.length - 1;
      let follows: Follows = "none";
      // A range runs between any two markers, a list between neighbours.
      if (join === "range-end" ? isLast && distance > 0 : distance === 1) {
        follows = isLast ? "last" : "outer";
      }
      return extendLevels(
        [{ levels: [level], strays: FORM_STRAYS[reading.form] }],
        rest,
      ).map(({ levels, strays }) => ({
        path: [...previous.path.slice(0, from), ...markers],
        levels: [...previous.levels.slice(0, from), ...levels],
        form: reading.form,
        distance,
        strays: previous.strays + strays,
        follows,
      }));
    }),
  );
};

/**
 * Adds the path printed next. "none" where no level of the path before it
 * could hold the first marker: the text is then no entry of the list. An
 * entry deeper than the codes nest has no place of its own, and the list goes
 * on from the levels above.
 */
export const continuePathList = (
  list: PathList,
  markers: readonly string[],
  join: PathJoin,
): PathContinuation => {
  const { code, entries } = list;
  if (entries === "lost") {
    return "entry";
  }
  const [head, ...rest] = markers
    .slice(0, LISTED_PATH_MAX_DEPTH + 1)
    .map((label) => markerOf(code, label));
  if (head === undefined) {
    return "none";
  }
  if (entries.length === 0) {
    entries.push(printedReadings(list));
  }
  const previous = entries.at(-1) ?? [];
  const placements = previous.flatMap((after) =>
    placementsOf(after, [head, ...rest], join).map((placement) => ({
      ...placement,
      after,
    })),
  );
  if (placements.length === 0) {
    return "none";
  }
  if (entries.length >= LISTED_PATHS_MAX) {
    list.entries = "lost";
    return "entry";
  }
  const usual = placements.some(({ form }) => form === "usual");
  const next = new Map<string, Reading>();
  for (const { after, path, distance, follows, ...placed } of placements) {
    if (usual && placed.form === "rare" && distance !== 1) {
      continue;
    }
    const reading: Reading = {
      path: path.slice(0, LISTED_PATH_MAX_DEPTH),
      levels: placed.levels.slice(0, LISTED_PATH_MAX_DEPTH),
      depth: path.length > LISTED_PATH_MAX_DEPTH ? "beyond" : "within",
      form: placed.form,
      strays: placed.strays,
      after: [{ reading: after, follows }],
    };
    const key = [
      reading.depth,
      ...reading.path.map(({ label }) => label),
      ...reading.levels,
    ].join("/");
    const known = next.get(key);
    if (known === undefined || reading.strays < known.strays) {
      next.set(key, reading);
    } else if (reading.strays === known.strays) {
      pushEach(known.after, reading.after);
    }
  }
  const readings = [...next.values()].toSorted(
    (left, right) => left.strays - right.strays,
  );
  const first = readings[READINGS_MAX];
  if (first !== undefined) {
    list.letGo = Math.min(list.letGo ?? first.strays, first.strays);
  }
  entries.push(readings.slice(0, READINGS_MAX));
  return "entry";
};

/** Where an entry stands: in one place, in more than one, or in none. */
type ListedPlace =
  | { type: "placed"; path: readonly string[] }
  | { type: "undecided" }
  | { type: "refused" };

const samePath = (left: readonly Marker[], right: readonly Marker[]) =>
  left.length === right.length &&
  left.every(({ label }, index) => label === right[index]?.label);

/**
 * Whether `(l)` is a scan's `(1)`: it stands right below the level before it,
 * where the code numbers with digits, and what follows nests below it.
 */
const standsForOne = ({ path, levels }: Reading, index: number): boolean => {
  const level = levels[index] ?? null;
  const above = levels[index - 1] ?? null;
  const below = levels[index + 1] ?? null;
  return (
    level !== null &&
    above === level - 1 &&
    (below === null || below > level) &&
    // A letter in doubt itself leaves the one after it in doubt.
    path[index - 1]?.label !== SCANNED_ONE &&
    path[index]?.options.some(
      (option) => option.level === level && option.reading.form === "scanned",
    ) === true
  );
};

/** A path's labels, a scanned `(l)` as `1` where every reading has it so. */
const labelsOf = (
  path: readonly string[],
  readings: readonly Reading[],
): readonly string[] =>
  path.map((label, index) =>
    label === SCANNED_ONE &&
    readings.length > 0 &&
    readings.every((reading) => standsForOne(reading, index))
      ? "1"
      : label,
  );

const placeOf = (readings: readonly Reading[]): ListedPlace => {
  const [first] = readings;
  if (
    first !== undefined &&
    readings.every(({ depth }) => depth === "beyond")
  ) {
    return { type: "refused" };
  }
  return first !== undefined &&
    readings.every(
      ({ depth, form, path }) =>
        depth === "within" && form !== "rare" && samePath(path, first.path),
    )
    ? {
        type: "placed",
        path: labelsOf(
          first.path.map(({ label }) => label),
          readings,
        ),
      }
    : { type: "undecided" };
};

const leastStrays = (readings: readonly Reading[]): number =>
  minOf(readings.map(({ strays }) => strays));

/** The readings of each entry that some best reading of the whole list uses. */
const bestReadings = (entries: readonly Reading[][]): Set<Reading>[] => {
  const last = entries.at(-1) ?? [];
  const least = leastStrays(last);
  let best = new Set(last.filter(({ strays }) => strays === least));
  const reversed = [best];
  for (let index = entries.length - 1; index > 0; index -= 1) {
    best = new Set(
      [...best].flatMap(({ after }) => after.map(({ reading }) => reading)),
    );
    reversed.push(best);
  }
  return reversed.toReversed();
};

/** The readings that come after one of those the entry before is left with. */
const readingsAfter = (
  before: readonly Reading[],
  readings: ReadonlySet<Reading> = new Set(),
): readonly Reading[] =>
  [...readings].filter(({ after }) =>
    after.some(({ reading }) => before.includes(reading)),
  );

const onePath = (readings: readonly Reading[]): boolean =>
  readings.every(({ path }) => samePath(path, readings[0]?.path ?? path));

/**
 * The readings that continue the marker right before, where that marker's own
 * place is settled, they agree, and nothing else counts on: `(v)` stays open
 * in `(iv), (v), (w)` and after `(u)(1)(A)(iv)`.
 */
const continuing = (
  open: readonly Reading[],
  before: readonly Reading[],
  next: ReadonlySet<Reading>,
): readonly Reading[] => {
  const running = open.filter(({ after }) =>
    after.some(
      ({ reading, follows }) => follows === "last" && before.includes(reading),
    ),
  );
  const others = open.filter((reading) => !running.includes(reading));
  const contradicted =
    others.some(({ after }) =>
      after.some(
        ({ reading, follows }) =>
          follows === "outer" && before.includes(reading),
      ),
    ) ||
    [...next].some(({ after }) =>
      after.some(
        ({ reading, follows }) =>
          follows === "last" && others.includes(reading),
      ),
    );
  return running.length > 0 &&
    onePath(before) &&
    onePath(running) &&
    !contradicted
    ? running
    : open;
};

/** A path printed on its own, a scanned `(l)` as `1` where it can be no letter. */
export const readPrintedPath = (
  code: UsCode,
  path: readonly string[],
): readonly string[] => {
  // The first level is a letter's own.
  if (!path.includes(SCANNED_ONE, 1)) {
    return path;
  }
  const [best] = bestReadings([printedReadings(startPathList(code, path))]);
  return labelsOf(path, [...(best ?? [])]);
};

/**
 * The place of each entry, in order, over the best readings of the whole
 * list. The path printed after the section's number is always placed. Null for
 * a list past its bounds: nothing below its section is known.
 */
export const resolvePathList = ({
  code,
  printed,
  entries,
  letGo,
}: PathList): ListedPlace[] | null => {
  // A way let go could have ended no worse than the best one kept.
  if (
    entries === "lost" ||
    (letGo !== null && leastStrays(entries.at(-1) ?? []) >= letGo)
  ) {
    return null;
  }
  if (entries.length <= 1) {
    return [{ type: "placed", path: readPrintedPath(code, printed) }];
  }
  const best = bestReadings(entries);
  let before: readonly Reading[] = [...(best[0] ?? [])];
  const places: ListedPlace[] = [
    { type: "placed", path: labelsOf(printed, before) },
  ];
  for (let index = 1; index < best.length; index += 1) {
    before = continuing(
      readingsAfter(before, best[index]),
      before,
      best[index + 1] ?? new Set(),
    );
    places.push(placeOf(before));
  }
  return places;
};
