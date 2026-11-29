/**
 * Writes legal citations a speaker dictated as words in their written form:
 * "paragrafu dva odstavce jedna písmene a" reads "§ 2 odst. 1 písm. a)",
 * "zákon číslo osmdesát devět lomeno dva tisíce dvanáct sbírky" reads
 * "zákon č. 89/2012 Sb.". The twin of the desktop's pass
 * (`apps/desktop/src-tauri/src/dictation_citations.rs`): both read the
 * words from `citations.rules.json` and pass the cases in
 * `citations.fixtures.json`.
 *
 * The forms follow the Czech government's legislative rules (Legislativní
 * pravidla vlády, čl. 61 to 75) and the Slovak ones (Legislatívne pravidlá
 * vlády SR, príloha 1): a subsection or a letter is abbreviated only right
 * after a section or an article, and written out leading a citation
 * ("odstavce 4 písm. b)"); a Czech point is never abbreviated ("bodu 4").
 * The number follows the § sign or an abbreviation after a no-break space,
 * as the Czech language institute's handbook (Internetová jazyková
 * příručka) asks, so a line never breaks between them; Slovak text takes
 * the same.
 *
 * Only a citation word followed by a number or a letter changes: "tento
 * paragraf stanoví" stays. A letter point changes only after a numbered
 * unit, since "písmeno a" alone is as likely to be about the letter. An act
 * number changes after a word naming an act or before the collection it
 * was published in. Several languages apply only the rules they share, so
 * Czech abbreviations never reach Slovak text.
 */

import { panic } from "better-result";
import * as v from "valibot";

import { normalizeUnicode } from "@stll/text-normalize";

import RULES from "./citations.rules.json";
import { casedLike } from "./spelling";

/** How dictated citations are written: in citation form, or as dictated. */
export const DICTATION_CITATION_FORMS = ["written", "as-dictated"] as const;

export type DictationCitationForm = (typeof DICTATION_CITATION_FORMS)[number];

export const DEFAULT_DICTATION_CITATION_FORM: DictationCitationForm = "written";

/** The languages with citation rules. */
export type CitationLanguage = keyof typeof RULES.languages;

const isCitationLanguage = (tag: string): tag is CitationLanguage =>
  Object.hasOwn(RULES.languages, tag);

/** Between a unit and its number: the line never breaks there. */
const NO_BREAK_SPACE = " ";

/** A year of four digits, as the collections' bounds are written. */
const YEAR_SCHEMA = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(1000),
  v.maxValue(9999),
);

const unitSchema = v.strictObject({
  rank: v.number(),
  written: v.nullable(v.string()),
  leading: v.picklist(["written", "spoken", "never"]),
  designator: v.picklist(["number", "letter"]),
  spoken: v.array(v.string()),
});

const languageSchema = v.strictObject({
  units: v.array(unitSchema),
  joiners: v.array(v.string()),
  act: v.strictObject({
    written: v.string(),
    spoken: v.array(v.string()),
    slash: v.array(v.string()),
    acts: v.array(v.string()),
  }),
  collections: v.array(
    v.strictObject({
      written: v.string(),
      spoken: v.array(v.array(v.string())),
      fromYear: v.nullable(YEAR_SCHEMA),
      untilYear: v.nullable(YEAR_SCHEMA),
    }),
  ),
  numbers: v.strictObject({
    units: v.record(v.string(), v.number()),
    teens: v.record(v.string(), v.number()),
    tens: v.record(v.string(), v.number()),
    hundreds: v.array(v.string()),
    thousands: v.array(v.string()),
    inverter: v.nullable(v.string()),
  }),
});

type LanguageRules = v.InferOutput<typeof languageSchema>;
type Unit = v.InferOutput<typeof unitSchema>;
type Collection = LanguageRules["collections"][number];

type MorphemeKind = "unit" | "teen" | "ten" | "hundred" | "thousand";

type Morpheme =
  | { readonly kind: MorphemeKind; readonly value: number }
  | { readonly kind: "inverter" };

/** The rules of one or more languages, ready to match against. */
type Rules = {
  readonly units: readonly (Unit & { readonly heard: ReadonlySet<string> })[];
  readonly joiners: ReadonlySet<string>;
  readonly act:
    | {
        readonly written: string;
        readonly spoken: ReadonlySet<string>;
        readonly slash: ReadonlySet<string>;
        readonly acts: ReadonlySet<string>;
      }
    | undefined;
  readonly collections: readonly Collection[];
  /** Number words and the parts compound ones are made of, longest first. */
  readonly morphemes: readonly (readonly [string, Morpheme])[];
};

/**
 * The languages of `tags` (language tags, the speaker's first) that have
 * citation rules, once each.
 */
export const citationLanguagesOf = (
  tags: readonly string[],
): CitationLanguage[] => [
  ...new Set(
    tags.flatMap((tag) => {
      const primary = tag.split(/[-_]/u).at(0)?.toLowerCase() ?? "";
      return isCitationLanguage(primary) ? [primary] : [];
    }),
  ),
];

/**
 * A dictation's text with its citations as `form` asks, in the rules the
 * languages of `tags` share: the language the speaker chose, or the ones
 * they work in.
 */
export const writeDictationCitations = ({
  text,
  form,
  tags,
}: {
  readonly text: string;
  readonly form: DictationCitationForm;
  readonly tags: readonly string[];
}): string => {
  switch (form) {
    case "as-dictated":
      return text;
    case "written":
      return writeCitations(text, citationLanguagesOf(tags));
    default:
      form satisfies never;
      return panic("Unknown citation form");
  }
};

/**
 * `text` with every dictated citation written in citation form, by the
 * rules `languages` share; unchanged with no languages.
 */
export const writeCitations = (
  text: string,
  languages: readonly CitationLanguage[],
): string => {
  const rules = sharedRules(languages);
  if (rules === undefined) {
    return text;
  }
  let out = "";
  let at = 0;
  while (at < text.length) {
    const word = wordAt(text, at);
    if (word === undefined && !text.startsWith("§", at)) {
      out += text.slice(at, nextCharacter(text, at));
      at = nextCharacter(text, at);
      continue;
    }
    const match = actAt(text, at, rules) ?? chainAt(text, at, rules);
    if (match === undefined) {
      const end = word?.end ?? at + 1;
      out += text.slice(at, end);
      at = end;
    } else {
      out += match.text;
      at = match.end;
    }
  }
  return out;
};

let parsedRules: Record<CitationLanguage, LanguageRules> | undefined;

/** The rules file, checked once: a malformed file is a build defect. */
const languageRules = (): Record<CitationLanguage, LanguageRules> => {
  parsedRules ??= v.parse(
    v.strictObject({
      cs: languageSchema,
      sk: languageSchema,
    } satisfies Record<CitationLanguage, typeof languageSchema>),
    RULES.languages,
  );
  return parsedRules;
};

/**
 * The rules every one of `languages` has alike: a unit, joiner, act word
 * or number word counts only where each language spells and writes it the
 * same way.
 */
const sharedRules = (
  languages: readonly CitationLanguage[],
): Rules | undefined => {
  const all = languageRules();
  const [first, ...rest] = [...new Set(languages)].map(
    (language) => all[language],
  );
  if (first === undefined) {
    return undefined;
  }
  const everywhere = (has: (other: LanguageRules) => boolean) =>
    rest.every(has);
  const units = first.units.flatMap((unit) => {
    const twins = rest.map((other) =>
      other.units.find(
        (candidate) =>
          candidate.rank === unit.rank &&
          candidate.written === unit.written &&
          candidate.leading === unit.leading &&
          candidate.designator === unit.designator,
      ),
    );
    if (twins.includes(undefined)) {
      return [];
    }
    const spoken = unit.spoken.filter((word) =>
      twins.every((twin) => twin?.spoken.includes(word) === true),
    );
    return unit.written === null && spoken.length === 0
      ? []
      : [{ ...unit, spoken, heard: new Set(spoken.map(key)) }];
  });
  const act = everywhere(
    ({ act: other }) => other.written === first.act.written,
  )
    ? {
        written: first.act.written,
        spoken: new Set(
          first.act.spoken.filter((word) =>
            everywhere(({ act: other }) => other.spoken.includes(word)),
          ),
        ),
        slash: new Set(
          first.act.slash.filter((word) =>
            everywhere(({ act: other }) => other.slash.includes(word)),
          ),
        ),
        acts: new Set(
          first.act.acts.filter((word) =>
            everywhere(({ act: other }) => other.acts.includes(word)),
          ),
        ),
      }
    : undefined;
  const collections = first.collections.flatMap((collection) => {
    const twins = rest.map((other) =>
      other.collections.find(
        (candidate) =>
          candidate.written === collection.written &&
          candidate.fromYear === collection.fromYear &&
          candidate.untilYear === collection.untilYear,
      ),
    );
    if (twins.includes(undefined)) {
      return [];
    }
    const spoken = collection.spoken.filter((phrase) =>
      twins.every(
        (twin) =>
          twin?.spoken.some((other) => other.join(" ") === phrase.join(" ")) ===
          true,
      ),
    );
    return [{ ...collection, spoken }];
  });
  const morphemes = morphemesOf(first).filter(([word, morpheme]) =>
    everywhere((other) =>
      morphemesOf(other).some(
        ([otherWord, otherMorpheme]) =>
          otherWord === word && sameMorpheme(otherMorpheme, morpheme),
      ),
    ),
  );
  return {
    units,
    joiners: new Set(
      first.joiners.filter((word) =>
        everywhere(({ joiners }) => joiners.includes(word)),
      ),
    ),
    act,
    collections,
    // A fresh array, sorted in place: Hermes has no `toSorted`.
    morphemes: morphemes.sort(
      ([left], [right]) => Array.from(right).length - Array.from(left).length,
    ),
  };
};

const morphemesOf = ({
  numbers,
}: LanguageRules): (readonly [string, Morpheme])[] => [
  ...Object.entries(numbers.units).map(
    ([word, value]) => [word, { kind: "unit", value }] as const,
  ),
  ...Object.entries(numbers.teens).map(
    ([word, value]) => [word, { kind: "teen", value }] as const,
  ),
  ...Object.entries(numbers.tens).map(
    ([word, value]) => [word, { kind: "ten", value }] as const,
  ),
  ...numbers.hundreds.map(
    (word) => [word, { kind: "hundred", value: 100 }] as const,
  ),
  ...numbers.thousands.map(
    (word) => [word, { kind: "thousand", value: 1000 }] as const,
  ),
  ...(numbers.inverter === null
    ? []
    : [[numbers.inverter, { kind: "inverter" }] as const]),
];

const sameMorpheme = (left: Morpheme, right: Morpheme): boolean =>
  left.kind === "inverter" || right.kind === "inverter"
    ? left.kind === right.kind
    : left.kind === right.kind && left.value === right.value;

/** A word as compared: composed and in lower case. */
const key = (word: string): string =>
  normalizeUnicode(word, "NFC").toLowerCase();

const WORD_CHARACTER = /[\p{L}\p{M}\p{N}]/u;
const COMBINING = /^\p{M}$/u;
const WORD = /[\p{L}\p{M}\p{N}]+/uy;
const GAP = /[ \t  ]+/uy;
const DIGITS = /^[0-9]+$/u;
const SECTION_NUMBER = /^[0-9]+\p{Ll}?$/u;
const YEAR = /^[0-9]{4}$/u;

const nextCharacter = (text: string, at: number): number =>
  at + ((text.codePointAt(at) ?? 0) > 0xff_ff ? 2 : 1);

const characterBefore = (text: string, at: number): string =>
  Array.from(text.slice(Math.max(0, at - 2), at)).at(-1) ?? "";

type WordAt = { readonly word: string; readonly end: number };

/** The word starting at `at`, when one starts there. */
const wordAt = (text: string, at: number): WordAt | undefined => {
  if (at > 0 && WORD_CHARACTER.test(characterBefore(text, at))) {
    return undefined;
  }
  WORD.lastIndex = at;
  const found = WORD.exec(text)?.[0];
  return found === undefined
    ? undefined
    : { word: found, end: at + found.length };
};

/** Where the spaces from `at` on end: `at` when there are none. */
const gapEnd = (text: string, at: number): number => {
  GAP.lastIndex = at;
  return at + (GAP.exec(text)?.[0].length ?? 0);
};

/** The word before the spaces before `at`, or "" when none. */
const wordBefore = (text: string, at: number): string => {
  let end = at;
  while (end > 0 && /[ \t  ]/u.test(text.charAt(end - 1))) {
    end -= 1;
  }
  if (end === at) {
    return "";
  }
  let start = end;
  while (start > 0 && WORD_CHARACTER.test(characterBefore(text, start))) {
    start -= characterBefore(text, start).length;
  }
  return text.slice(start, end);
};

/**
 * Where `written` ends when it stands at `at`, in any case and with its
 * accents composed or not, as a whole: a word character never runs on
 * from its last letter.
 */
const writtenAt = (
  text: string,
  at: number,
  written: string,
): number | undefined => {
  // As many letters as the written form has, each with the accents after it.
  let letters = Array.from(written).length;
  let end = at;
  while (end < text.length) {
    const character = String.fromCodePoint(text.codePointAt(end) ?? 0);
    const mark = COMBINING.test(character);
    if (letters === 0 && !mark) {
      break;
    }
    if (!mark) {
      letters -= 1;
    }
    end += character.length;
  }
  if (letters > 0 || key(text.slice(at, end)) !== key(written)) {
    return undefined;
  }
  const startsWord = WORD_CHARACTER.test(written.charAt(0));
  const endsWord = WORD_CHARACTER.test(written.at(-1) ?? "");
  return (!startsWord ||
    at === 0 ||
    !WORD_CHARACTER.test(characterBefore(text, at))) &&
    (!endsWord || !WORD_CHARACTER.test(text.charAt(end)))
    ? end
    : undefined;
};

type UnitMatch = {
  readonly unit: Rules["units"][number];
  readonly original: string;
  readonly end: number;
  /** Whether it stood as its written form, which a number may follow without a space. */
  readonly written: boolean;
};

const unitAt = (
  text: string,
  at: number,
  rules: Rules,
): UnitMatch | undefined => {
  const word = wordAt(text, at);
  for (const unit of rules.units) {
    const end =
      unit.written === null ? undefined : writtenAt(text, at, unit.written);
    if (end !== undefined) {
      return { unit, original: text.slice(at, end), end, written: true };
    }
    if (word !== undefined && unit.heard.has(key(word.word))) {
      return {
        unit,
        original: word.word,
        end: word.end,
        written: false,
      };
    }
  }
  return undefined;
};

type Designator = { readonly text: string; readonly end: number };

/** A number at `at`: digits, with a letter after a section's, or number words. */
const numberAt = (
  text: string,
  at: number,
  rules: Rules,
  digits: RegExp,
): Designator | undefined => {
  const first = wordAt(text, at);
  if (first === undefined) {
    return undefined;
  }
  if (/[0-9]/u.test(first.word)) {
    return digits.test(first.word)
      ? { text: first.word, end: first.end }
      : undefined;
  }
  let reading: NumberReading = START;
  let end = at;
  for (let word: WordAt | undefined = first; word !== undefined;) {
    let next: NumberReading | undefined = reading;
    for (const part of morphemesIn(key(word.word), rules.morphemes) ?? []) {
      next = next === undefined ? undefined : read(next, part);
    }
    if (next === undefined || next === reading) {
      break;
    }
    reading = next;
    end = word.end;
    const gap = gapEnd(text, end);
    word = gap === end ? undefined : wordAt(text, gap);
  }
  return end === at
    ? undefined
    : { text: String(reading.total + reading.group), end };
};

/** One letter, with the bracket that closes it when written so. */
const letterAt = (text: string, at: number): Designator | undefined => {
  const word = wordAt(text, at);
  if (
    word === undefined ||
    Array.from(word.word).length !== 1 ||
    !/\p{L}/u.test(word.word)
  ) {
    return undefined;
  }
  return {
    text: `${word.word.toLowerCase()})`,
    end: text.charAt(word.end) === ")" ? word.end + 1 : word.end,
  };
};

/**
 * More letters than the longest number word one compound spells
 * ("tisícdeväťstodeväťdesiatdeväť" has 29): a longer word is none, and is
 * never split, so a long run of letters costs no deep search.
 */
const MAX_NUMBER_WORD_LETTERS = 48;

/** How far a number spoken as words has been read. */
type NumberReading = {
  readonly total: number;
  readonly group: number;
  readonly place: "start" | "hundreds" | "tens" | "units";
  readonly hundreds: boolean;
  readonly thousands: boolean;
};

const START: NumberReading = {
  total: 0,
  group: 0,
  place: "start",
  hundreds: false,
  thousands: false,
};

/** The reading with one more number word, or none when it cannot follow. */
const read = (
  state: NumberReading,
  part: Exclude<Morpheme, { kind: "inverter" }>,
): NumberReading | undefined => {
  const { place } = state;
  switch (part.kind) {
    case "unit":
      return place === "units"
        ? undefined
        : { ...state, group: state.group + part.value, place: "units" };
    case "teen":
      return place === "start" || place === "hundreds"
        ? { ...state, group: state.group + part.value, place: "units" }
        : undefined;
    case "ten":
      return place === "start" || place === "hundreds"
        ? { ...state, group: state.group + part.value, place: "tens" }
        : undefined;
    case "hundred":
      if (state.hundreds) {
        return undefined;
      }
      if (place === "start" && state.group === 0) {
        return { ...state, group: 100, place: "hundreds", hundreds: true };
      }
      return place === "units" && state.group < 20
        ? {
            ...state,
            group: state.group * 100,
            place: "hundreds",
            hundreds: true,
          }
        : undefined;
    case "thousand":
      return state.thousands
        ? undefined
        : {
            total: (state.group === 0 ? 1 : state.group) * 1000,
            group: 0,
            place: "start",
            hundreds: false,
            thousands: true,
          };
    default:
      part.kind satisfies never;
      return panic("Unknown number word");
  }
};

/**
 * The number words `word` is made of ("dvadsaťjeden", "dvesto"), a unit
 * joined before its ten the Czech way ("jednadvacet") put after it; none
 * when it is not made of them.
 */
const morphemesIn = (
  word: string,
  morphemes: Rules["morphemes"],
): Exclude<Morpheme, { kind: "inverter" }>[] | undefined => {
  if (Array.from(word).length > MAX_NUMBER_WORD_LETTERS) {
    return undefined;
  }
  const inverter = morphemes.find(([, { kind }]) => kind === "inverter");
  const split = (rest: string): Morpheme[] | undefined => {
    if (rest === "") {
      return [];
    }
    for (const [spelling, morpheme] of morphemes) {
      if (rest.startsWith(spelling)) {
        const tail = split(rest.slice(spelling.length));
        if (tail === undefined) {
          continue;
        }
        // "jednadvacet": the unit's own last letter joins it to the ten.
        return inverter !== undefined &&
          morpheme.kind === "unit" &&
          spelling.endsWith(inverter[0]) &&
          tail.at(0)?.kind === "ten"
          ? [morpheme, inverter[1], ...tail]
          : [morpheme, ...tail];
      }
    }
    return undefined;
  };
  const parts = split(word);
  if (parts === undefined) {
    return undefined;
  }
  const ordered: Exclude<Morpheme, { kind: "inverter" }>[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (part === undefined) {
      break;
    }
    if (parts[index + 1]?.kind === "inverter") {
      const ten = parts[index + 2];
      if (part.kind !== "unit" || ten?.kind !== "ten") {
        return undefined;
      }
      ordered.push(ten, part);
      index += 2;
    } else if (part.kind === "inverter") {
      return undefined;
    } else {
      ordered.push(part);
    }
  }
  return ordered;
};

type Match = { readonly text: string; readonly end: number };

/** A unit with its numbers or letters, joined as spoken ("1 a 2"). */
type Item = {
  readonly unit: UnitMatch;
  readonly designators: readonly string[];
  readonly joiners: readonly string[];
  readonly end: number;
};

/**
 * A citation of a unit starting at `at`, with the units under it: a unit
 * of a lower rank follows a higher one, each with its numbers or letters.
 */
const chainAt = (text: string, at: number, rules: Rules): Match | undefined => {
  const head = unitAt(text, at, rules);
  if (head === undefined || head.unit.leading === "never") {
    return undefined;
  }
  const first = itemAfter(text, head, rules);
  if (first === undefined) {
    return undefined;
  }
  const items = [first];
  let { end } = first;
  let { rank } = head.unit;
  // Spoken leading a citation, a unit alone stays as spoken: "nový
  // odstavec" may be a command, "v odstavci jedna věc" prose.
  const alone = head.unit.leading === "spoken" && !head.written;
  for (;;) {
    const gap = gapEnd(text, end);
    const next = gap === end ? undefined : unitAt(text, gap, rules);
    if (next === undefined || next.unit.rank <= rank) {
      break;
    }
    const item = itemAfter(text, next, rules);
    if (item === undefined) {
      break;
    }
    items.push(item);
    ({ end } = item);
    ({ rank } = next.unit);
  }
  if (alone && items.length === 1) {
    return undefined;
  }
  return {
    text: items
      .map((item, index) => {
        const label = labelOf(item.unit, index === 0);
        const rest = item.designators
          .slice(1)
          .map(
            (designator, joiner) =>
              ` ${item.joiners[joiner] ?? ""} ${designator}`,
          )
          .join("");
        return `${label}${NO_BREAK_SPACE}${item.designators[0] ?? ""}${rest}`;
      })
      .join(" "),
    end,
  };
};

/**
 * How a unit is written: as spoken when it leads a citation it is written
 * out in, or has no abbreviation; otherwise its abbreviation, capitalised
 * where the speaker's word was.
 */
const labelOf = ({ unit, original }: UnitMatch, leads: boolean): string =>
  unit.written === null || (leads && unit.leading === "spoken")
    ? original
    : casedLike(unit.written, original);

const itemAfter = (
  text: string,
  unit: UnitMatch,
  rules: Rules,
): Item | undefined => {
  const designatorAt = (at: number) =>
    unit.unit.designator === "letter"
      ? letterAt(text, at)
      : numberAt(text, at, rules, SECTION_NUMBER);
  const gap = gapEnd(text, unit.end);
  if (gap === unit.end && !unit.written) {
    return undefined;
  }
  const first = designatorAt(gap);
  if (first === undefined) {
    return undefined;
  }
  const designators = [first.text];
  const joiners: string[] = [];
  let { end } = first;
  for (;;) {
    const before = gapEnd(text, end);
    const joiner = before === end ? undefined : wordAt(text, before);
    if (joiner === undefined || !rules.joiners.has(key(joiner.word))) {
      break;
    }
    const after = gapEnd(text, joiner.end);
    const next = after === joiner.end ? undefined : designatorAt(after);
    if (next === undefined) {
      break;
    }
    designators.push(next.text);
    joiners.push(joiner.word);
    ({ end } = next);
  }
  return { unit, designators, joiners, end };
};

/**
 * An act's number starting at `at` ("číslo 89 lomeno 2012", "č. 89/2012"),
 * with the collection it was published in: after a word naming an act, or
 * before its collection.
 */
const actAt = (text: string, at: number, rules: Rules): Match | undefined => {
  const { act } = rules;
  if (act === undefined) {
    return undefined;
  }
  const word = wordAt(text, at);
  const writtenEnd = writtenAt(text, at, act.written);
  const written = writtenEnd !== undefined;
  if (!written && (word === undefined || !act.spoken.has(key(word.word)))) {
    return undefined;
  }
  const original = written ? text.slice(at, writtenEnd) : (word?.word ?? "");
  const afterLabel = at + original.length;
  const numberStart = gapEnd(text, afterLabel);
  if (numberStart === afterLabel && !written) {
    return undefined;
  }
  const number = numberAt(text, numberStart, rules, DIGITS);
  if (number === undefined) {
    return undefined;
  }
  const slash = gapEnd(text, number.end);
  let yearStart: number;
  if (text.charAt(slash) === "/") {
    yearStart = gapEnd(text, slash + 1);
  } else {
    const spoken = slash === number.end ? undefined : wordAt(text, slash);
    if (spoken === undefined || !act.slash.has(key(spoken.word))) {
      return undefined;
    }
    yearStart = gapEnd(text, spoken.end);
    if (yearStart === spoken.end) {
      return undefined;
    }
  }
  const year = numberAt(text, yearStart, rules, DIGITS);
  if (year === undefined || !YEAR.test(year.text)) {
    return undefined;
  }
  const collectionStart = gapEnd(text, year.end);
  const collection =
    collectionStart === year.end
      ? undefined
      : collectionAt(text, collectionStart, rules, year.text);
  if (collection === undefined && !act.acts.has(key(wordBefore(text, at)))) {
    return undefined;
  }
  const label = `${casedLike(act.written, original)}${NO_BREAK_SPACE}${number.text}/${year.text}`;
  return collection === undefined
    ? { text: label, end: year.end }
    : { text: `${label} ${collection.written}`, end: collection.end };
};

/**
 * The collection an act was published in, at `at`: as written, or as
 * spoken, the longest phrase first, for an act of `year`, its four digits.
 * A spoken one takes the full stop that ends a sentence after it.
 */
const collectionAt = (
  text: string,
  at: number,
  rules: Rules,
  year: string,
): { readonly written: string; readonly end: number } | undefined => {
  let best: { written: string; end: number } | undefined;
  const offer = (written: string, end: number) => {
    if (best === undefined || end > best.end) {
      best = { written, end };
    }
  };
  for (const collection of rules.collections) {
    const written = phraseAt(
      text,
      at,
      collection.written.split(" "),
      "written",
    );
    if (written !== undefined) {
      offer(collection.written, written);
    }
    if (
      // Four digits each, so they compare as text.
      (collection.fromYear !== null && year < String(collection.fromYear)) ||
      (collection.untilYear !== null && year > String(collection.untilYear))
    ) {
      continue;
    }
    for (const phrase of collection.spoken) {
      const end = phraseAt(text, at, phrase, "spoken");
      if (end !== undefined) {
        const stop =
          collection.written.endsWith(".") && text.charAt(end) === ".";
        offer(collection.written, stop ? end + 1 : end);
      }
    }
  }
  return best;
};

/**
 * Where `parts` end when they stand at `at`: spoken words with spaces
 * between, or written parts with spaces or none.
 */
const phraseAt = (
  text: string,
  at: number,
  parts: readonly string[],
  as: "spoken" | "written",
): number | undefined => {
  let end = at;
  for (const [index, part] of parts.entries()) {
    const start = index === 0 ? end : gapEnd(text, end);
    if (as === "spoken") {
      if (index > 0 && start === end) {
        return undefined;
      }
      const word = wordAt(text, start);
      if (word === undefined || key(word.word) !== key(part)) {
        return undefined;
      }
      ({ end } = word);
    } else {
      const partEnd = writtenAt(text, start, part);
      if (partEnd === undefined) {
        return undefined;
      }
      end = partEnd;
    }
  }
  return end;
};
