import {
  functionWordKey,
  functionWordsFor,
} from "@stll/legal-morphology/function-words";
import { stemLegalTerm } from "@stll/legal-morphology/stem";
import type { MorphologyLanguage } from "@stll/legal-morphology/stem";

import {
  inSmallLetters,
  joinOverlaps,
  readingsOf,
  type ReadText,
  readTextOf,
  spelledRangesIn,
  type TextRange,
  type TextReadings,
  type ValueSpellings,
  valueSpellingsOf,
  withOverlaps,
  writtenRangesOf,
} from "@/api/handlers/chat/same-value";
import { arrayOrEmpty } from "@/api/lib/array";

/** The languages whose written forms of a name are found. A text names no
 *  language and may mix several, so each one is tried on every word. */
export const NAME_FORM_LANGUAGES = [
  "cs",
  "sk",
  "pl",
  "de",
] as const satisfies readonly MorphologyLanguage[];

/** Shorter words name too little to look for in every form. */
const MIN_NAME_WORD_LENGTH = 3;

/** A word, with any apostrophe inside it, that is no part of a longer token. */
const WORD =
  /(?<![\p{L}\p{M}\p{N}_])\p{L}(?:[\p{L}\p{M}]|'(?=\p{L}))*(?![\p{L}\p{M}\p{N}_])/gu;

const APOSTROPHE = /'/u;

/** A name's word: a capital, then small letters, once or more ("McDonald"),
 *  after an initial with an apostrophe or none ("O'Connor"). */
const NAME_WORD =
  /^(?:\p{Lu}')?\p{Lu}(?:[\p{Ll}\p{M}]|(?<!\p{Lu})\p{Lu})*[\p{Ll}\p{M}]$/u;

/** A name's word written in capitals throughout. */
const CAPITAL_NAME_WORD = /^\p{Lu}[\p{Lu}\p{M}']{2,}$/u;

/** Words inside a name that belong to no one in particular. */
const NAME_PARTICLES: ReadonlySet<string> = new Set([
  "al",
  "bin",
  "da",
  "de",
  "del",
  "della",
  "den",
  "der",
  "di",
  "dos",
  "du",
  "la",
  "le",
  "ten",
  "ter",
  "van",
  "vom",
  "von",
  "zu",
  "zum",
  "zur",
]);

/** Titles told by their spelling: those written short, and the forms that no
 *  stem of `TITLES` leads to or whose stem is a surname's too ("soudce",
 *  "Soudek"). */
const EXACT_TITLES: ReadonlySet<string> = new Set([
  "adv",
  "bc",
  "dipl",
  "doc",
  "dr",
  "herrn",
  "ing",
  "judr",
  "mag",
  "magistře",
  "mec",
  "mgr",
  "mudr",
  "mvdr",
  "paeddr",
  "phdr",
  "prof",
  "radczynię",
  "rndr",
  "soudce",
  "soudcem",
  "soudci",
  "sudkyne",
  "sudkyni",
  "sędziów",
  "thdr",
]);

/** Titles written out, in their base form: they are told by their stem. */
const TITLES = [
  "advokát",
  "advokátka",
  "adwokat",
  "adwokatka",
  "docent",
  "docentka",
  "doktor",
  "doktorin",
  "doktorka",
  "dozent",
  "dozentin",
  "frau",
  "herr",
  "inženýr",
  "inženýrka",
  "inżynier",
  "inžinier",
  "inžinierka",
  "magister",
  "magistra",
  "mecenas",
  "notar",
  "notár",
  "notariusz",
  "notárka",
  "notář",
  "notářka",
  "pan",
  "pani",
  "paní",
  "profesor",
  "profesorka",
  "professor",
  "professorin",
  "protokolant",
  "protokolantka",
  "radca",
  "radczyni",
  "rechtsanwalt",
  "rechtsanwältin",
  "soudkyně",
  "sudca",
  "sudkyňa",
  "sędzia",
  "sędziowie",
] as const;

/** Titles that follow a name, in any letter case. */
const TITLE_BEHIND =
  /(?<![\p{L}\p{M}\p{N}_])(?:(?:Ph|Th)\. ?D|LL\. ?[BM]|[BM]\. ?Sc|CSc|DiS|DrSc|LLM|MBA|PhD)(?![\p{L}\p{M}\p{N}_])\.?/giu;

/** The same, spelled like initials: these are titles only where no word of a
 *  name follows ("M. A. Richter"). */
const INITIALS_BEHIND =
  /(?<![\p{L}\p{M}\p{N}_])(?:M\. ?B|[BM])\. ?A(?![\p{L}\p{M}\p{N}_])(?!\.?\s*\p{Lu}\p{L})\.?/gu;

/** What stands between a title and the name it belongs to. */
const TITLE_GAP = /^\.?\s+$/u;

/** The names a stem belongs to, each with the places of its words. */
type StemHolders = ReadonlyMap<number, number[]>;

/** The names a word can be of, by each of its stems. */
type NameHolders = readonly StemHolders[];

export type KnownNames = {
  /** The name words each stem belongs to, by language and stem. */
  holdersByStem: Map<string, Map<number, number[]>>;
  /** A stemmer cuts endings, so a form starts as the name does. */
  firstLetters: Set<string>;
  /** The particles written in each name. */
  particles: ReadonlySet<string>[];
  /** The words looked up so far: a text repeats most of its words. */
  holdersByWord: Map<string, NameHolders>;
};

const isFunctionWord = (word: string): boolean => {
  const key = functionWordKey(word);
  return NAME_FORM_LANGUAGES.some(
    (language) => functionWordsFor(language)?.has(key) === true,
  );
};

const stemsOf = (key: string): string[] =>
  NAME_FORM_LANGUAGES.map(
    (language) => `${language}:${stemLegalTerm(key, language)}`,
  );

const TITLE_STEMS: ReadonlySet<string> = new Set(TITLES.flatMap(stemsOf));

const hasTitleStem = (key: string): boolean =>
  stemsOf(key).some((stem) => TITLE_STEMS.has(stem));

type NameWords = { particles: ReadonlySet<string>; words: readonly string[] };

const NO_NAME_WORDS: NameWords = { particles: new Set(), words: [] };

/** One capital with a full stop, for a first name. */
const INITIAL = /(?<![\p{L}\p{M}\p{N}_])\p{Lu}\./u;

/** An initial with only white space behind it. */
const INITIAL_AT_END = new RegExp(`${INITIAL.source}\\s*$`, "u");

/** What parts a person from what is said of them ("Vrbický, jednatel"). */
const NAME_END = /[,;:/()|–—]| - /u;

const nameWordsOfPart = (part: string): NameWords => {
  const particles = new Set<string>();
  const words: string[] = [];
  let titleEnd: number | undefined;
  let isTitled = false;
  for (const { 0: word, index: start } of part.matchAll(WORD)) {
    const key = inSmallLetters(word);
    const isNameWord = NAME_WORD.test(word) || CAPITAL_NAME_WORD.test(word);
    const isTitle =
      EXACT_TITLES.has(key) ||
      // Behind a first name or an initial it is a surname ("Thomas Herr").
      (hasTitleStem(key) &&
        !(
          isNameWord &&
          (words.length === 1 ||
            (words.length === 0 && INITIAL_AT_END.test(part.slice(0, start))))
        ));
    const isAfterTitle =
      titleEnd !== undefined && TITLE_GAP.test(part.slice(titleEnd, start));
    titleEnd = isTitle ? start + word.length : undefined;
    // A particle in front is an article as often as a part of the name.
    if (NAME_PARTICLES.has(key) && (words.length > 0 || !isFunctionWord(key))) {
      particles.add(key);
      continue;
    }
    if (!isNameWord || isTitle) {
      continue;
    }
    if (isFunctionWord(key)) {
      return NO_NAME_WORDS;
    }
    isTitled ||= isAfterTitle;
    words.push(key);
  }
  return words.length + (isTitled || INITIAL.test(part) ? 1 : 0) < 2
    ? NO_NAME_WORDS
    : {
        particles,
        words: words.filter((word) => word.length >= MIN_NAME_WORD_LENGTH),
      };
};

/**
 * The words of a value the detector took for a person that can name them
 * elsewhere, without titles and particles. A value with another function word
 * written as a name's word ("Im Hinblick") is a phrase, and one word alone is
 * too little to tell a name from a noun, unless an initial or a title stands
 * in front ("Pan Vrbický"): such values are found only as they were written.
 * What follows a full name is no part of it, but a surname may stand in front
 * ("Vrbický, Tomáš").
 */
const nameWordsOf = (value: string): NameWords => {
  const untitled = value
    .replaceAll(TITLE_BEHIND, " ")
    .replaceAll(INITIALS_BEHIND, " ");
  const end = NAME_END.exec(untitled)?.index;
  const named = nameWordsOfPart(untitled.slice(0, end));
  return named.words.length === 0 && end !== undefined
    ? nameWordsOfPart(untitled)
    : named;
};

const addName = (known: KnownNames, { particles, words }: NameWords) => {
  const name = known.particles.push(particles) - 1;
  known.holdersByWord.clear();
  for (const [word, key] of words.entries()) {
    known.firstLetters.add(key.slice(0, 1));
    for (const stem of stemsOf(key)) {
      const holders =
        known.holdersByStem.get(stem) ?? new Map<number, number[]>();
      known.holdersByStem.set(stem, holders);
      holders.set(name, [...arrayOrEmpty(holders.get(name)), word]);
    }
  }
};

const NO_HOLDERS: NameHolders = [];

const holdersOf = (known: KnownNames, word: string): NameHolders => {
  const key = inSmallLetters(word);
  if (
    key.length < MIN_NAME_WORD_LENGTH ||
    !known.firstLetters.has(key.slice(0, 1))
  ) {
    return NO_HOLDERS;
  }
  const found = known.holdersByWord.get(key);
  if (found !== undefined) {
    return found;
  }
  const holders = isFunctionWord(key)
    ? NO_HOLDERS
    : stemsOf(key).flatMap((stem) => {
        const byName = known.holdersByStem.get(stem);
        return byName === undefined ? [] : [byName];
      });
  known.holdersByWord.set(key, holders);
  return holders;
};

type FoundWord = TextRange & { holders: NameHolders };

/** The words of `text` a known name is written with. */
const foundWordsIn = function* (
  text: string,
  known: KnownNames,
): Generator<FoundWord> {
  for (const { 0: word, index: start } of text.matchAll(WORD)) {
    const holders = holdersOf(known, word);
    if (holders.length > 0) {
      yield { end: start + word.length, holders, start };
      continue;
    }
    if (!APOSTROPHE.test(word)) {
      continue;
    }
    // An elided word or an ending set off by an apostrophe is no part of it.
    for (const { 0: part, index } of word.matchAll(/[^']+/gu)) {
      const partHolders = holdersOf(known, part);
      if (partHolders.length > 0) {
        const partStart = start + index;
        yield {
          end: partStart + part.length,
          holders: partHolders,
          start: partStart,
        };
      }
    }
  }
};

/** A domain or a file name that opens a token, with any path behind it. */
const DOTTED_NAME = /^(?:[\w-]+\.)+[a-z]{2,}(?:[/?#].*)?(?![\p{L}\p{N}])/u;

const LINK_SCHEME_END = "://";
const SCHEME_CHARACTER = /[a-z0-9+.-]/iu;

const linkIn = (token: string): TextRange | undefined => {
  let start = token.indexOf(LINK_SCHEME_END);
  if (start < 0) {
    return undefined;
  }
  while (start > 0 && SCHEME_CHARACTER.test(token.charAt(start - 1))) {
    start -= 1;
  }
  return { end: token.length, start };
};

const addressIn = (part: string): TextRange | undefined => {
  const at = part.indexOf("@");
  if (at > 0 && at < part.length - 1) {
    return { end: part.length, start: 0 };
  }
  const dotted = DOTTED_NAME.exec(part)?.at(0);
  return dotted === undefined ? undefined : { end: dotted.length, start: 0 };
};

/** The addresses, links and file names in `text`, in order: values of their
 *  own. Read token by token, so the time grows with the text alone. */
const addressesIn = (text: string): TextRange[] => {
  const ranges: TextRange[] = [];
  const add = (range: TextRange | undefined, offset: number) => {
    if (range !== undefined) {
      ranges.push({ end: offset + range.end, start: offset + range.start });
    }
  };
  for (const { 0: token, index } of text.matchAll(/\S+/gu)) {
    const link = linkIn(token);
    const beforeLink = token.slice(0, link?.start);
    for (const { 0: part, index: at } of beforeLink.matchAll(
      /[^()[\]{}<>"„“”«»,;]+/gu,
    )) {
      add(addressIn(part), index + at);
    }
    add(link, index);
  }
  return ranges;
};

/** Longer than what stands between two words of one name. */
const MAX_NAME_GAP_LENGTH = 40;
const NAME_GAP = /^[ -]$/u;
const PARTICLE_GAP = /^ ?(?<particles>\p{L}+(?: \p{L}+)?) ?$/u;

/** The particles that alone stand between two words, or `undefined` when
 *  something else parts them. */
const particlesBetween = (gap: string): readonly string[] | undefined => {
  if (gap.length > MAX_NAME_GAP_LENGTH) {
    return undefined;
  }
  return NAME_GAP.test(gap)
    ? []
    : PARTICLE_GAP.exec(gap)?.groups?.["particles"]?.toLowerCase().split(" ");
};

/** Where a known name stands, whole or in part, and each word of it. */
export type NamePlace = TextRange & { words: readonly TextRange[] };

/** The names a place can be, with the words each has used. */
type PlaceNames = {
  names: () => Iterable<number>;
  /** At least as many as there are names. */
  size: number;
  usedWordsOf: (name: number) => ReadonlySet<number> | undefined;
};

const NO_PLACE_NAMES: PlaceNames = {
  names: () => [],
  size: 0,
  usedWordsOf: () => undefined,
};

const wordsOfName = (holders: NameHolders, name: number): readonly number[] =>
  holders.flatMap((byName) => arrayOrEmpty(byName.get(name)));

const namesOf = function* (holders: NameHolders): Generator<number> {
  for (const byName of holders) {
    yield* byName.keys();
  }
};

const sizeOf = (holders: NameHolders): number =>
  holders.reduce((size, byName) => size + byName.size, 0);

/** The names a place of one word can be. They are looked up when the next
 *  word asks for them: a first name may be that of thousands. */
const placeNamesOf = (holders: NameHolders): PlaceNames => ({
  names: () => namesOf(holders),
  size: sizeOf(holders),
  usedWordsOf: (name) => {
    const word = wordsOfName(holders, name).at(0);
    return word === undefined ? undefined : new Set([word]);
  },
});

/** The names of a place that go on with a word of `holders` and may have
 *  the particles before it. */
const placeNamesWith = (
  place: PlaceNames,
  holders: NameHolders,
  mayHaveParticles: (name: number) => boolean,
): PlaceNames => {
  const names = new Map<number, ReadonlySet<number>>();
  const fewer = sizeOf(holders) < place.size ? namesOf(holders) : place.names();
  for (const name of fewer) {
    const used = names.has(name) ? undefined : place.usedWordsOf(name);
    const word = used
      ? wordsOfName(holders, name).find((next) => !used.has(next))
      : undefined;
    if (used !== undefined && word !== undefined && mayHaveParticles(name)) {
      names.set(name, new Set([...used, word]));
    }
  }
  return {
    names: () => names.keys(),
    size: names.size,
    usedWordsOf: (name) => names.get(name),
  };
};

/**
 * Where `text` writes a known name, whole or in part, in any of its forms.
 * Neighbouring words are one place while one name has them all, each once.
 */
const namePlacesOf = (text: string, known: KnownNames): NamePlace[] => {
  const places: (TextRange & { words: TextRange[] })[] = [];
  let lastNames = NO_PLACE_NAMES;
  for (const { overlaps, range } of withOverlaps(
    [...foundWordsIn(text, known)],
    addressesIn(text),
  )) {
    if (overlaps.length > 0) {
      continue;
    }
    const { end, holders, start } = range;
    const last = places.at(-1);
    const particles =
      last === undefined
        ? undefined
        : particlesBetween(text.slice(last.end, start));
    const names =
      last === undefined || particles === undefined
        ? undefined
        : placeNamesWith(lastNames, holders, (name) =>
            particles.every((particle) =>
              known.particles.at(name)?.has(particle),
            ),
          );
    if (last === undefined || names === undefined || names.size === 0) {
      places.push({ end, start, words: [{ end, start }] });
      lastNames = placeNamesOf(holders);
    } else {
      last.end = end;
      lastNames = names;
      last.words.push({ end, start });
    }
  }
  return places;
};

/** The places in `text` as it is written, for places in it as it is read. */
const writtenPlacesOf = (
  text: ReadText,
  places: readonly NamePlace[],
): NamePlace[] => {
  const words = writtenRangesOf(
    text,
    places.flatMap((place) => place.words),
  );
  let from = 0;
  return places.map((place) => {
    const to = from + place.words.length;
    const own = words.slice(from, to);
    from = to;
    return {
      end: own.at(-1)?.end ?? place.end,
      start: own.at(0)?.start ?? place.start,
      words: own,
    };
  });
};

/**
 * Where a text writes a known name, whole or in part, in any of its forms and
 * spellings.
 */
export const namePlacesIn = (
  { readings }: TextReadings,
  known: KnownNames,
): NamePlace[] => {
  if (known.holdersByStem.size === 0) {
    return [];
  }
  const places = readings.flatMap((text) =>
    writtenPlacesOf(text, namePlacesOf(text.text, known)),
  );
  return readings.length === 1
    ? places
    : withOverlaps(
        joinOverlaps(places),
        joinOverlaps(places.flatMap(({ words }) => words)),
      ).map(({ overlaps, range }) => ({ ...range, words: overlaps }));
};

/**
 * The names of `values`, in the order they became known, ready to be found in
 * any of their forms. A value the names before it already find is a form of
 * theirs and adds no name: so the forms a thread keeps never widen what its
 * names find.
 */
export const knownNamesOf = (values: Iterable<string>): KnownNames => {
  const names: KnownNames = {
    firstLetters: new Set(),
    holdersByStem: new Map(),
    holdersByWord: new Map(),
    particles: [],
  };
  for (const value of values) {
    const { text } = readTextOf(value);
    const place = namePlacesOf(text, names).at(0);
    if (place?.start === 0 && place.end === text.length) {
      continue;
    }
    const words = nameWordsOf(text);
    if (words.words.length > 0) {
      addName(names, words);
    }
  }
  return names;
};

/** A value a thread knows. `order` grows as people become known. */
export type KnownValue = {
  order: number;
  type: "person" | "other";
  value: string;
};

export type KnownValues = {
  names: KnownNames;
  spellings: ValueSpellings | undefined;
};

/** The values a thread knows, ready to be found in a text. */
export const knownValuesOf = (values: readonly KnownValue[]): KnownValues => ({
  names: knownNamesOf(
    values
      .filter(({ type }) => type === "person")
      .toSorted((left, right) => left.order - right.order)
      .map(({ value }) => value),
  ),
  spellings: valueSpellingsOf(values.map(({ value }) => value)),
});

/**
 * Where `text` writes a known value, in order: every value in any spelling, and
 * a person's name in any of its forms. A name is one place unless a value
 * reaches beyond it: then its words are. Places that overlap are one.
 */
export const knownValueRangesIn = (
  text: string,
  { names, spellings }: KnownValues,
): TextRange[] => {
  const readings = readingsOf(text);
  const values =
    spellings === undefined ? [] : spelledRangesIn(readings, spellings);
  const places = namePlacesIn(readings, names);
  if (places.length === 0) {
    return values;
  }
  const found = [...values];
  for (const { overlaps, range } of withOverlaps(places, values)) {
    if (
      overlaps.every(
        ({ end, start }) => range.start <= start && end <= range.end,
      )
    ) {
      found.push({ end: range.end, start: range.start });
    } else {
      for (const word of range.words) {
        found.push(word);
      }
    }
  }
  return joinOverlaps(found);
};
