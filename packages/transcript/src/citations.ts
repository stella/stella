/**
 * Writes legal citations a speaker dictated as words in their written form:
 * "section two subsection one paragraph a" reads "section 2(1)(a)",
 * "paragrafu dva odstavce jedna písmene a" reads "§ 2 odst. 1 písm. a)". The
 * twin of the desktop's pass
 * (`apps/desktop/src-tauri/src/dictation_citations.rs`): both read the
 * words and layouts from `citations.rules.json` and pass the cases in
 * `citations.fixtures.json`.
 *
 * Each language's forms follow its drafting rules or an established guide:
 * - ar: the official text of UAE federal decree-laws, "الفقرة (أ) من البند
 *   (2) من المادة (3)", the smaller unit first.
 * - cs: Legislativní pravidla vlády, čl. 61 to 75: "§ 2 odst. 1 písm. a)",
 *   written out leading a citation ("odstavce 4 písm. b)"), "bod" always.
 * - de: Handbuch der Rechtsförmlichkeit (2024), Rn. 88 and 89: units
 *   written out after the sign, "§ 1 Absatz 2 Nummer 1 Buchstabe a"; a
 *   "Satz" stands over a "Nummer" or under one ("Anlage 4 Nummer 2 Satz 1").
 * - en: EU Interinstitutional Style Guide 3.2.3 and the UK Office of the
 *   Parliamentary Counsel's drafting guidance: "section 2(1)(a)".
 * - es: Directrices de técnica normativa (2005), 68: "artículo 6.2.a)".
 * - et: Riigikogu normitehnika eeskiri, § 19: "§ 13 lõike 1 punktis 4", the
 *   case ending on the sign ("§-s 50").
 * - fr: Joint Handbook for the drafting of EU acts, French edition:
 *   "article 3, paragraphe 1, point a)", "article 1er".
 * - hu: 61/2009. (XII. 14.) IRM rendelet, §§ 42 to 49: "5. § (2) bekezdés
 *   a) pont".
 * - it: Circolare 20 aprile 2001 on drafting legislative texts:
 *   "articolo 1, comma 2, lettera b)".
 * - lt: Teisės aktų projektų rengimo rekomendacijos, 83: "5 straipsnio
 *   2 dalies 3 punkto a papunktis".
 * - lv: Saeima statutes as published: '113. panta pirmās daļas 1. punkta
 *   "e" apakšpunktā'; the ordinal of a "daļa" stays in words.
 * - pl: Zasady techniki prawodawczej, § 55, 57 and 59: "art. 5 ust. 2
 *   pkt 3 lit. a".
 * - pt: Decreto 12.002/2024, art. 11 and 12, and the Manual de Redação da
 *   Presidência da República: "art. 5º, § 2º, inciso II, alínea “a”".
 * - sk: Legislatívne pravidlá vlády SR, príloha 1: "§ 2 ods. 1 písm. a)".
 *
 * The number follows its sign, abbreviation or word after a no-break space
 * (the Czech language institute asks for one), so a line never breaks
 * between them.
 *
 * Only a unit followed by a number or a letter changes: "this section says"
 * stays. A word common in prose ("point", "odstavec", "letter") changes only
 * inside a citation a higher unit started, or leading one that goes on. A
 * lone unit stays when its number counts the noun after it ("I read an
 * article two weeks ago"). A number that belongs to no citation and stands
 * right before a unit counts that unit, which is none then ("two sections
 * three paragraphs", "két paragrafus"); one after the word of a larger
 * division or a source belongs to it ("title 17 section 107"), unless a
 * plural with a single number follows ("book 2 sections 3 paragraphs"). An
 * act number changes after a word
 * naming an act or before the collection it was published in.
 *
 * With several languages, each reads the text by its own rules and the one
 * that covers the most of it writes the citation; where equally long
 * readings differ, the words stay as spoken, as does a lone unit that is
 * prose in one of them (the English "paragraph 2" of a German speaker). No
 * citation mixes two languages' rules, so a Czech abbreviation never reaches
 * Slovak text.
 */

import { panic } from "better-result";
import * as v from "valibot";

import { maxOf } from "@stll/collections";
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

const wordsSchema = v.array(v.string());
const valuesSchema = v.record(v.string(), v.number());

/** Where a unit's word stands by its number or letter. */
const layoutSchema = v.variant("type", [
  /** "Absatz 2" */
  v.strictObject({ type: v.literal("label-first") }),
  /** "(2) bekezdés" */
  v.strictObject({ type: v.literal("label-last") }),
  /** After a higher unit the word goes and `mark` joins them: "2(1)", "6.2". */
  v.strictObject({ type: v.literal("attached"), mark: v.string() }),
]);

/** What follows a unit's word, and how it is written. */
const designatorSchema = v.variant("type", [
  /**
   * Digits; `kept` leaves a number spoken as words in words. `readMark` is
   * the mark of an ordinal as transcribed ("2. bekezdés"), not written.
   */
  v.strictObject({
    type: v.literal("number"),
    open: v.string(),
    close: v.string(),
    readMark: v.optional(v.string(), ""),
    words: v.picklist(["digits", "kept"]),
  }),
  /** Digits, with `suffix` on the numbers up to `upTo`: "1er", "9º". */
  v.strictObject({
    type: v.literal("ordinal"),
    suffix: v.string(),
    upTo: v.number(),
  }),
  v.strictObject({ type: v.literal("roman") }),
  /** One letter; `spoken` keeps its case. */
  v.strictObject({
    type: v.literal("letter"),
    open: v.string(),
    close: v.string(),
    case: v.picklist(["lower", "spoken"]),
  }),
  /** One fixed word: "parágrafo único". */
  v.strictObject({ type: v.literal("word"), word: v.string() }),
  /** Nothing: "caput". */
  v.strictObject({ type: v.literal("none") }),
]);

const unitSchema = v.strictObject({
  /** 0 for the basic unit; higher the deeper a unit stands under it. */
  rank: v.number(),
  /** The sign or abbreviation it is written with, or null for its own word. */
  written: v.nullable(v.string()),
  /** The sign or abbreviation before several numbers. */
  plural: v.optional(v.string()),
  /** Other written forms, read and left as they stand. */
  alsoWritten: v.optional(wordsSchema, []),
  spoken: wordsSchema,
  /**
   * The spoken forms that only name several. Right after a number, one with
   * a single number is counted: "book 2 sections 3 paragraphs". Where the
   * number stands before its unit with no mark of an ordinal, "3 straipsniai"
   * is three and "3 straipsnio" the third.
   */
  plurals: v.optional(wordsSchema, []),
  /**
   * Whether it starts a citation: alone (`written`), or only with another
   * unit after it, in its written form (`chained`) or written out
   * (`spoken`).
   */
  leading: v.picklist(["written", "chained", "spoken", "never"]),
  layout: layoutSchema,
  designator: designatorSchema,
});

const actSchema = v.variant("type", [
  v.strictObject({ type: v.literal("none") }),
  v.strictObject({
    type: v.literal("numbered"),
    written: v.string(),
    spoken: wordsSchema,
    slash: wordsSchema,
    acts: wordsSchema,
    collections: v.array(
      v.strictObject({
        written: v.string(),
        spoken: v.array(wordsSchema),
        fromYear: v.nullable(YEAR_SCHEMA),
        untilYear: v.nullable(YEAR_SCHEMA),
      }),
    ),
  }),
]);

const numbersSchema = v.strictObject({
  units: valuesSchema,
  teens: valuesSchema,
  tens: valuesSchema,
  /** "hundred" counts what comes before it; "doscientos" is its own value. */
  hundreds: valuesSchema,
  thousands: wordsSchema,
  /** Joins a unit before its ten in one word: "einundzwanzig". */
  inverter: v.optional(v.string()),
  /** A word inside a number: "one hundred and two". */
  and: v.optional(
    v.strictObject({
      word: v.string(),
      after: v.array(v.picklist(["tens", "hundreds", "thousands"])),
    }),
  ),
  /** Words that never end a number: "ein", "huszon". */
  leadingOnly: v.optional(wordsSchema, []),
  /** Words that never start one: the article "un" of "vingt et un". */
  trailingOnly: v.optional(wordsSchema, []),
  /** Words after a number that say it goes on in a way not read here. */
  unread: v.optional(wordsSchema, []),
  /** Ordinals, as stems that take each of the endings: none count a unit. */
  ordinals: v.optional(
    v.strictObject({
      units: valuesSchema,
      teens: valuesSchema,
      tens: valuesSchema,
      hundreds: v.optional(valuesSchema, {}),
      /** Tens said after their unit: "الثالثة والعشرون". */
      tensAfterUnits: v.optional(valuesSchema, {}),
      endings: wordsSchema,
    }),
  ),
});

const languageSchema = v.strictObject({
  units: v.array(unitSchema),
  /** Between two units of one citation. */
  separator: v.string(),
  /** Words between a unit and the higher one after it: "من". */
  links: v.optional(wordsSchema, []),
  /** Words between two numbers or letters of one unit: "and". */
  joiners: wordsSchema,
  /** Words that make the unit after them prose: "this section two people". */
  determiners: v.optional(wordsSchema, []),
  /**
   * Nouns a number counts: "I read an article two weeks ago". A lone unit
   * and its number stay as spoken before one.
   */
  counted: v.pipe(wordsSchema, v.minLength(1)),
  /**
   * The words of larger divisions, sources and acts that own the number
   * after them, so that it counts nothing: "title 17 section 107". A plural
   * owns none ("chapters three sections"). `counted` are the ones that are
   * counted nouns too ("tři stránky"); both are empty where the number
   * stands before such a word.
   */
  divisions: v.strictObject({ spoken: wordsSchema, counted: wordsSchema }),
  /**
   * The fractions a joiner adds to a number, word by word, and the forms of
   * the counted nouns that only a fraction takes: "dva a půl roku".
   */
  fractions: v.optional(
    v.strictObject({ spoken: v.array(wordsSchema), counted: wordsSchema }),
    { spoken: [], counted: [] },
  ),
  /** Letters that are words too, so no second letter unless marked as one. */
  wordLetters: v.optional(wordsSchema, []),
  /** Words that belong to the number before them: "2-bis". */
  suffixes: v.optional(
    v.strictObject({ words: wordsSchema, mark: v.string() }),
    { words: [], mark: "" },
  ),
  act: actSchema,
  numbers: numbersSchema,
});

type LanguageRules = v.InferOutput<typeof languageSchema>;
type Unit = v.InferOutput<typeof unitSchema>;
type DesignatorForm = v.InferOutput<typeof designatorSchema>;
type LetterForm = Extract<DesignatorForm, { type: "letter" }>;
type NumberForm = Extract<DesignatorForm, { type: "number" }>;
type OrdinalForm = Extract<DesignatorForm, { type: "ordinal" }>;
type Act = Extract<v.InferOutput<typeof actSchema>, { type: "numbered" }>;

type NumberPart = {
  readonly kind: "unit" | "teen" | "ten" | "ten-after" | "hundred" | "thousand";
  readonly value: number;
  readonly names: "how-many" | "which";
  /** Where in a number it may stand. */
  readonly stands: "anywhere" | "not-last" | "not-first";
};

type Morpheme = NumberPart | { readonly kind: "inverter" };

type HeardUnit = Unit & {
  readonly heard: ReadonlySet<string>;
  /** Those of `heard` that name several. */
  readonly several: ReadonlySet<string>;
  /** The first unit with its word: a citation names each word once. */
  readonly name: number;
  /** The first unit with its designator: what one reads, all do. */
  readonly form: number;
};

/** One language's rules, ready to match against. */
type Rules = {
  /** The highest first. */
  readonly units: readonly HeardUnit[];
  readonly separator: string;
  readonly links: ReadonlySet<string>;
  readonly joiners: ReadonlySet<string>;
  readonly determiners: ReadonlySet<string>;
  readonly counted: ReadonlySet<string>;
  readonly divisions: ReadonlySet<string>;
  readonly fractions: {
    readonly spoken: readonly (readonly string[])[];
    readonly counted: ReadonlySet<string>;
  };
  readonly wordLetters: ReadonlySet<string>;
  readonly suffixes: {
    readonly words: ReadonlySet<string>;
    readonly mark: string;
  };
  readonly act: Act | undefined;
  readonly and: LanguageRules["numbers"]["and"];
  readonly unread: ReadonlySet<string>;
  /** Number words and the parts compound ones are made of, longest first. */
  readonly morphemes: readonly (readonly [string, Morpheme])[];
  /** Number words written with hyphens, as their words, longest first. */
  readonly phrases: readonly (readonly [readonly string[], NumberPart])[];
};

/** What was found at each place of a text, for each kind of thing looked for. */
type Found<Value> = Map<string, Map<number, Value | undefined>>;

/**
 * What the words read so far leave for the next ones: the same for all the
 * speaker's languages, as a number belongs to one thing whoever reads it.
 */
type Before = {
  /**
   * Where the last citation ended, or the last number that belongs to a
   * unit, a division or an act: its words say nothing of the next one.
   */
  takenTo: number;
  /** Where the last number ended that belongs to none, and so may count. */
  countTo: number;
};

/**
 * One language's reading of one text. Every number, letter and list is read
 * once and kept, and a list has a longest length, so a text costs as much
 * per word however often its words repeat.
 */
type Scan = {
  readonly text: string;
  readonly rules: Rules;
  readonly designators: Found<Designator>;
  readonly lists: Found<DesignatorList>;
  readonly before: Before;
  /** How many labels, numbers, letters and joiners it looked for. */
  looks: number;
};

type Place = { readonly kind: string; readonly at: number };

/** What `find` finds at a place, looked for there the first time only. */
const findOnce = <Value>(
  found: Found<Value>,
  { kind, at }: Place,
  find: () => Value | undefined,
): Value | undefined => {
  const places = found.get(kind) ?? new Map<number, Value | undefined>();
  found.set(kind, places);
  if (!places.has(at)) {
    places.set(at, find());
  }
  return places.get(at);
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
 * A dictation's text with its citations as `form` asks, by the rules of the
 * languages of `tags`: the language the speaker chose, or the ones they work
 * in.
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
 * `text` with every dictated citation written in citation form: where
 * several of `languages` read one, the reading that covers the most text;
 * equally long readings that differ leave the words as spoken.
 */
export const writeCitations = (
  text: string,
  languages: readonly CitationLanguage[],
): string => readCitations(text, languages).text;

/** The text `writeCitations` writes, and how many looks at it that took. */
export const readCitations = (
  text: string,
  languages: readonly CitationLanguage[],
): { readonly text: string; readonly looks: number } => {
  const before: Before = { takenTo: 0, countTo: 0 };
  const speaker = [...new Set(languages)].map((language): Scan => ({
    text,
    rules: rulesOf(language),
    designators: new Map(),
    lists: new Map(),
    before,
    looks: 0,
  }));
  if (speaker.length === 0) {
    return { text, looks: 0 };
  }
  let out = "";
  let at = 0;
  while (at < text.length) {
    const word = wordAt(text, at);
    if (word === undefined && !CITATION_SIGNS.includes(text.charAt(at))) {
      out += characterAt(text, at);
      at += characterAt(text, at).length;
      continue;
    }
    const prose = isProse(speaker, at);
    const match = prose ? undefined : longestReading(text, at, speaker);
    const end = match?.end ?? word?.end ?? at + 1;
    out += match?.text ?? text.slice(at, end);
    if (match !== undefined) {
      before.takenTo = end;
    } else if (!prose) {
      passNumber({ text, at, speaker, before });
    }
    at = end;
  }
  return {
    text: out,
    looks: speaker.reduce((total, { looks }) => total + looks, 0),
  };
};

/** Signs a citation starts with where no word does: "§ 5", "(2) bekezdés". */
const CITATION_SIGNS = "§(";

const longestReading = (
  text: string,
  at: number,
  speaker: readonly Scan[],
): Match | undefined => {
  let best: Match | undefined;
  for (const scan of speaker) {
    const match = actAt(scan, at) ?? chainAt(scan, at);
    if (match === undefined || (best !== undefined && match.end < best.end)) {
      continue;
    }
    best =
      best !== undefined && match.end === best.end && match.text !== best.text
        ? { ...match, text: text.slice(at, match.end) }
        : match;
  }
  if (best === undefined) {
    return undefined;
  }
  const { end, units, endsIn } = best;
  const word = wordAt(text, at);
  return units === 1 &&
    speaker.some(
      (scan) =>
        (word !== undefined && leavesAlone(key(word.word), scan.rules)) ||
        (endsIn === "number" && countsNounAt(scan, end)),
    )
    ? undefined
    : best;
};

/**
 * Whether the number that ends at `at` counts what follows it: "two weeks
 * ago", "dva a půl roku". The unit before it has no number then.
 */
const countsNounAt = (scan: Scan, at: number): boolean => {
  const { text, rules } = scan;
  const { counted, fractions, joiners } = rules;
  const nounAt = (from: number, nouns: ReadonlySet<string>): boolean => {
    const word = nextWord(text, from);
    return word !== undefined && nouns.has(key(word.word));
  };
  if (nounAt(at, counted)) {
    return true;
  }
  const joiner = nextWord(text, at);
  if (joiner === undefined || !joiners.has(key(joiner.word))) {
    return false;
  }
  const start = gapEnd(text, joiner.end);
  const number = start === joiner.end ? undefined : numberAt(scan, start);
  return (
    (number !== undefined && nounAt(number.end, counted)) ||
    fractions.spoken.some((fraction) => {
      const end = phraseAt(text, start, fraction, "spoken");
      return (
        end !== undefined &&
        (nounAt(end, counted) || nounAt(end, fractions.counted))
      );
    })
  );
};

/**
 * Whether the word right before that of the unit or division at `at` makes
 * it prose: a number that counts it ("two sections") or a determiner ("this
 * section"). What follows is then no number of its own. Any number counts a
 * plural that has a single one itself, as no citation says "sections 3".
 */
const isProse = (speaker: readonly Scan[], at: number): boolean =>
  speaker.some((scan) => {
    const { text, rules, before } = scan;
    const word = wordAt(text, at);
    if (word === undefined) {
      return false;
    }
    const spoken = key(word.word);
    const heard = unitsHeard(rules, spoken);
    const follows = (end: number): boolean =>
      end > 0 && end < at && gapEnd(text, end) === at;
    return (
      (heard.length > 0 || rules.divisions.has(spoken)) &&
      (follows(before.countTo) ||
        (follows(before.takenTo) &&
          heard.some(({ several }) => several.has(spoken)) &&
          !namesSeveral(speaker, at, spoken)) ||
        rules.determiners.has(key(wordBefore(scan, at))))
    );
  });

/** The units `word` names before their number. */
const unitsHeard = ({ units }: Rules, word: string): readonly HeardUnit[] =>
  units.filter(
    ({ layout, heard }) => layout.type !== "label-last" && heard.has(word),
  );

/**
 * Whether the unit `word` at `at` has a list or a range in any of the
 * speaker's languages: "sections 3 and 4". A plural two languages share is
 * joined by the words of one.
 */
const namesSeveral = (
  speaker: readonly Scan[],
  at: number,
  word: string,
): boolean =>
  speaker.some((scan) =>
    unitsHeard(scan.rules, word).some((unit) => {
      const designators = itemAt(scan, at, unit)?.designators ?? [];
      return (
        designators.length > 1 || RANGE.test(designators.at(0)?.text ?? "")
      );
    }),
  );

/** From here on a number is a year or an act's, and counts no units. */
const MIN_YEAR = 1000;

type PassNumberOptions = {
  readonly text: string;
  readonly at: number;
  readonly speaker: readonly Scan[];
  readonly before: Before;
};

/**
 * Notes whose the number at `at` is, where no citation starts there: that of
 * a unit, a division or an act named before it ("odstavce 2 článku 5",
 * "title 17 section 107"), or its own.
 */
const passNumber = ({ text, at, speaker, before }: PassNumberOptions): void => {
  if (at < before.takenTo || at < before.countTo) {
    return;
  }
  const takenTo = maxOf(speaker.map((scan) => ownNumberEnd(scan, at)));
  if (takenTo > at) {
    before.takenTo = takenTo;
    return;
  }
  const signed = followsNumberSign(text, at);
  const amountTo = amountEnd(text, at);
  if (amountTo !== undefined) {
    if (signed) {
      before.takenTo = amountTo;
    } else {
      before.countTo = amountTo;
    }
    return;
  }
  let longest: NumberAt | undefined;
  for (const scan of speaker) {
    const number = numberAt(scan, at);
    if (number !== undefined && number.end > (longest?.end ?? at)) {
      longest = number;
    }
  }
  if (longest === undefined) {
    return;
  }
  const { value, tail, names, end } = longest;
  if (
    !signed &&
    names === "how-many" &&
    value < MIN_YEAR &&
    (tail === "" || RANGE.test(tail)) &&
    !goesOnFromDigits(text, at)
  ) {
    before.countTo = end;
  } else {
    before.takenTo = end;
  }
};

/**
 * Where the number or letter of the division named at `at` ends: "title 17",
 * "chapitre un", "exhibit a".
 */
const divisionNumberEnd = (
  scan: Scan,
  { word, end }: WordAt,
): number | undefined => {
  const { text, rules } = scan;
  if (!rules.divisions.has(key(word))) {
    return undefined;
  }
  const start = gapEnd(text, end);
  const next = nextWord(text, end);
  return (
    numberAt(scan, start)?.end ??
    numberStepAt(scan, start)?.end ??
    (next !== undefined && rules.wordLetters.has(key(next.word))
      ? next.end
      : undefined)
  );
};

/** Where the number of what is named at `at` ends: `at` for none. */
const ownNumberEnd = (scan: Scan, at: number): number => {
  const { text, rules } = scan;
  let end = at;
  for (const unit of rules.units) {
    const item =
      unit.layout.type === "label-last" ? undefined : itemAt(scan, at, unit);
    if (item !== undefined) {
      end = Math.max(end, item.end);
    }
  }
  const word = wordAt(text, at);
  if (word === undefined) {
    return end;
  }
  const label =
    rules.act === undefined
      ? undefined
      : (actLabelAt(text, at, rules.act)?.end ??
        (rules.act.slash.includes(key(word.word)) ? word.end : undefined));
  const number =
    label === undefined ? undefined : plainNumberAt(scan, gapEnd(text, label));
  return Math.max(end, number?.end ?? at, divisionNumberEnd(scan, word) ?? at);
};

/**
 * Whether a language hears `word` only as a unit that is no citation alone:
 * its "paragraph 2" is prose, whatever another language would write.
 */
const leavesAlone = (word: string, { units }: Rules): boolean => {
  const heard = units.filter((unit) => unit.heard.has(word));
  return (
    heard.length > 0 && heard.every(({ leading }) => leading !== "written")
  );
};

const preparedRules = new Map<CitationLanguage, Rules>();

/** A language's rules, checked once: a malformed file is a build defect. */
const rulesOf = (language: CitationLanguage): Rules => {
  const prepared =
    preparedRules.get(language) ??
    prepare(v.parse(languageSchema, RULES.languages[language]));
  preparedRules.set(language, prepared);
  return prepared;
};

const keys = (words: readonly string[]): ReadonlySet<string> =>
  new Set(words.map(key));

const prepare = (rules: LanguageRules): Rules => {
  const words = numberWordsOf(rules);
  const { inverter } = rules.numbers;
  const units = rules.units
    .map((unit) => ({
      ...unit,
      heard: keys(unit.spoken),
      several: keys(unit.plurals),
      form: JSON.stringify(unit.designator),
    }))
    .sort((left, right) => left.rank - right.rank);
  return {
    units: units.map((unit) => ({
      ...unit,
      name: units.findIndex(({ heard }) =>
        Array.from(heard).some((word) => unit.heard.has(word)),
      ),
      form: units.findIndex(({ form }) => form === unit.form),
    })),
    separator: rules.separator,
    links: keys(rules.links),
    joiners: keys(rules.joiners),
    determiners: keys(rules.determiners),
    counted: keys([...rules.counted, ...rules.divisions.counted]),
    divisions: keys([...rules.divisions.spoken, ...rules.divisions.counted]),
    fractions: {
      spoken: rules.fractions.spoken,
      counted: keys(rules.fractions.counted),
    },
    wordLetters: keys(rules.wordLetters),
    suffixes: {
      words: keys(rules.suffixes.words),
      mark: rules.suffixes.mark,
    },
    act: rules.act.type === "numbered" ? rules.act : undefined,
    and: rules.numbers.and,
    unread: keys(rules.numbers.unread),
    // Fresh arrays, sorted in place: Hermes has no `toSorted`.
    morphemes: [
      ...words.filter(([word]) => !word.includes(HYPHEN)),
      ...(inverter === undefined
        ? []
        : [[inverter, { kind: "inverter" }] as const]),
    ].sort(
      ([left], [right]) => Array.from(right).length - Array.from(left).length,
    ),
    phrases: words
      .filter(([word]) => word.includes(HYPHEN))
      .map(([word, part]) => [word.split(HYPHEN), part] as const)
      .sort(([left], [right]) => right.length - left.length),
  };
};

/**
 * Every number word of a language and what it counts. Before its unit a
 * cardinal counts it ("két paragrafus", two sections), so there it only
 * starts an ordinal ("huszonharmadik").
 */
const numberWordsOf = ({
  numbers,
  units,
}: LanguageRules): (readonly [string, NumberPart])[] => {
  const { leadingOnly, trailingOnly, ordinals } = numbers;
  const cardinalStands = units.some(
    ({ layout }) => layout.type === "label-last",
  )
    ? "not-last"
    : "anywhere";
  const part = (
    spoken: NumberPart,
    word: string,
  ): readonly [string, NumberPart] => {
    if (leadingOnly.includes(word)) {
      return [word, { ...spoken, stands: "not-last" }];
    }
    return [
      word,
      trailingOnly.includes(word) ? { ...spoken, stands: "not-first" } : spoken,
    ];
  };
  const cardinals = (
    kind: NumberPart["kind"],
    values: Record<string, number>,
  ) =>
    Object.entries(values).map(([word, value]) =>
      part({ kind, value, names: "how-many", stands: cardinalStands }, word),
    );
  const ordinalsOf = (
    kind: NumberPart["kind"],
    values: Record<string, number> = {},
  ) =>
    Object.entries(values).flatMap(([stem, value]) =>
      (ordinals?.endings ?? []).map((ending) =>
        part(
          { kind, value, names: "which", stands: "anywhere" },
          `${stem}${ending}`,
        ),
      ),
    );
  return [
    ...cardinals("unit", numbers.units),
    ...cardinals("teen", numbers.teens),
    ...cardinals("ten", numbers.tens),
    ...cardinals("hundred", numbers.hundreds),
    ...numbers.thousands.map((word) =>
      part(
        {
          kind: "thousand",
          value: 1000,
          names: "how-many",
          stands: cardinalStands,
        },
        word,
      ),
    ),
    ...ordinalsOf("unit", ordinals?.units),
    ...ordinalsOf("teen", ordinals?.teens),
    ...ordinalsOf("ten", ordinals?.tens),
    ...ordinalsOf("hundred", ordinals?.hundreds),
    ...ordinalsOf("ten-after", ordinals?.tensAfterUnits),
  ];
};

/** A word as compared: composed and in lower case. */
const key = (word: string): string =>
  normalizeUnicode(word, "NFC").toLowerCase();

const WORD_CHARACTER = /[\p{L}\p{M}\p{N}]/u;
const COMBINING = /^\p{M}$/u;
const WORD = /[\p{L}\p{M}\p{N}]+/uy;
const GAP = /[ \t  ]+/uy;
const GAP_CHARACTER = /[ \t  ]/u;
const DIGIT = /[0-9\u{660}-\u{669}]/u;
const AMOUNT = /[0-9\u{660}-\u{669}]+(?:[.,][0-9\u{660}-\u{669}]+)+/uy;
/** How many digits stand between two marks of thousands. */
const THOUSANDS_GROUP = 3;
/**
 * The most decimals of an amount whose thousands stand ungrouped: more digits
 * after the mark number a regulation ("1910.1200").
 */
const MAX_UNGROUPED_DECIMALS = 2;
const DIGIT_RUN = /[0-9\u{660}-\u{669}]+/uy;
/** What a section's number carries after its digits: "2a", "15AA", "5/A", "103-A", "1-3". */
const NUMBER_TAIL =
  /(?:[a-z]|[A-Z]{1,2})?[\u{B2}\u{B3}\u{B9}\u{2070}\u{2074}-\u{2079}]*(?:\/[A-Z]|-[A-Z]|[-–][0-9]+)?/uy;
/** The numbers from one to another: "1-3". */
const RANGE = /[-–][0-9]/u;
/** The end of a range that starts a number's tail. */
const RANGE_END = /^[-–][0-9]+/u;
/** Longer runs of digits number no section. */
const MAX_NUMBER_DIGITS = 9;
const PLAIN_DIGITS = /^[0-9]+$/u;
const YEAR = /^[0-9]{4}$/u;
const ROMAN = /^[IVXLCDM]+$/u;
const LETTER = /^\p{L}$/u;
const HYPHEN = "-";
/** Between the parts of one number, date or time. */
const NUMBER_MARKS = ".,:/-–";
const APOSTROPHES = "'’";
const QUOTES = "\"“”„‟«»'‘’";

/** The character at `at`, whole where it takes two units, or "" at the end. */
const characterAt = (text: string, at: number): string => {
  const code = text.codePointAt(at);
  return code === undefined ? "" : String.fromCodePoint(code);
};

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

/** The word after the spaces from `at` on, when spaces stand there. */
const nextWord = (text: string, at: number): WordAt | undefined => {
  const start = gapEnd(text, at);
  return start === at ? undefined : wordAt(text, start);
};

/** The word before the spaces before `at`, or "" when none or taken. */
const wordBefore = ({ text, before }: Scan, at: number): string => {
  let end = at;
  while (end > 0 && GAP_CHARACTER.test(text.charAt(end - 1))) {
    end -= 1;
  }
  if (end === at) {
    return "";
  }
  let start = end;
  while (start > 0 && WORD_CHARACTER.test(characterBefore(text, start))) {
    start -= characterBefore(text, start).length;
  }
  return start < before.takenTo ? "" : text.slice(start, end);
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
    const character = characterAt(text, end);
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
  const startsWord = WORD_CHARACTER.test(characterAt(written, 0));
  const endsWord = WORD_CHARACTER.test(written.at(-1) ?? "");
  return (!startsWord ||
    at === 0 ||
    !WORD_CHARACTER.test(characterBefore(text, at))) &&
    (!endsWord || !WORD_CHARACTER.test(characterAt(text, end)))
    ? end
    : undefined;
};

type Label = {
  readonly original: string;
  readonly end: number;
  /** As the unit's word, its written form, or another form that stays. */
  readonly as: "spoken" | "written" | "also-written";
};

/**
 * Where a sign or abbreviation at `at` ends, when it is not part of a longer
 * one: "§§", or "§-ga" with a case ending.
 */
const signEnd = (
  text: string,
  at: number,
  written: string,
): number | undefined => {
  const end = writtenAt(text, at, written);
  if (end === undefined || text.charAt(end) === written.at(-1)) {
    return undefined;
  }
  return text.charAt(end) === HYPHEN &&
    WORD_CHARACTER.test(characterAt(text, end + 1))
    ? undefined
    : end;
};

/** The sign, abbreviation or word of `unit` at `at`. */
const labelAt = (
  scan: Scan,
  at: number,
  unit: HeardUnit,
): Label | undefined => {
  const { text } = scan;
  scan.looks += 1;
  for (const form of unit.alsoWritten) {
    const end = signEnd(text, at, form);
    if (end !== undefined) {
      return { original: text.slice(at, end), end, as: "also-written" };
    }
  }
  const end =
    unit.written === null ? undefined : signEnd(text, at, unit.written);
  if (end !== undefined) {
    return { original: text.slice(at, end), end, as: "written" };
  }
  const word = wordAt(text, at);
  return word !== undefined && unit.heard.has(key(word.word))
    ? { original: word.word, end: word.end, as: "spoken" }
    : undefined;
};

type NumberAt = {
  readonly digits: string;
  /** What follows the digits: "a", "-bis". */
  readonly tail: string;
  readonly value: number;
  readonly end: number;
  /** Whether it may count, or only names one of several. */
  readonly names: NumberPart["names"];
  readonly as: "digits" | "words";
};

const digitValue = (digit: string): number =>
  (digit.codePointAt(0) ?? 0) % (digit > "9" ? 0x6_60 : 0x30);

/** The number that `digits` write. */
const digitsValue = (digits: string): number =>
  Array.from(digits).reduce(
    (value, digit) => value * 10 + digitValue(digit),
    0,
  );

/**
 * A unit's number at `at`: digits with what belongs to them, or number
 * words. `mark` is the ordinal mark that may stand after the digits.
 */
const numberAt = (scan: Scan, at: number, mark = ""): NumberAt | undefined => {
  const { text, rules } = scan;
  if (wordAt(text, at) === undefined) {
    return undefined;
  }
  DIGIT_RUN.lastIndex = at;
  const digits = DIGIT_RUN.exec(text)?.[0];
  if (digits === undefined) {
    const spoken = numberWordsAt(scan, at);
    return spoken === undefined
      ? undefined
      : withSuffix(text, rules, {
          digits: String(spoken.value),
          tail: "",
          value: spoken.value,
          end: spoken.end,
          names: spoken.names,
          as: "words",
        });
  }
  if (digits.length > MAX_NUMBER_DIGITS) {
    return undefined;
  }
  const digitsEnd = at + digits.length;
  const tailStart =
    mark !== "" && text.startsWith(mark, digitsEnd)
      ? digitsEnd + mark.length
      : digitsEnd;
  NUMBER_TAIL.lastIndex = tailStart;
  const written = NUMBER_TAIL.exec(text)?.[0] ?? "";
  // The mark of a range's second number: "1º-3º".
  const tail =
    mark !== "" &&
    RANGE.test(written) &&
    text.startsWith(mark, tailStart + written.length)
      ? `${written}${mark}`
      : written;
  return withSuffix(text, rules, {
    digits,
    tail,
    value: digitsValue(digits),
    end: tailStart + tail.length,
    names: "how-many",
    as: "digits",
  });
};

/**
 * `number` with the suffix word after it ("2 bis"); none when more runs on
 * from it ("2-year").
 */
const withSuffix = (
  text: string,
  rules: Rules,
  number: NumberAt,
): NumberAt | undefined => {
  const { end } = number;
  if (WORD_CHARACTER.test(characterAt(text, end))) {
    return undefined;
  }
  const hyphen = text.charAt(end) === HYPHEN;
  const start = hyphen ? end + 1 : gapEnd(text, end);
  const word = start === end ? undefined : wordAt(text, start);
  if (word !== undefined && rules.suffixes.words.has(key(word.word))) {
    return {
      ...number,
      tail: `${number.tail}${rules.suffixes.mark}${key(word.word)}`,
      end: word.end,
    };
  }
  const runsOn = hyphen && start < text.length && gapEnd(text, start) === start;
  return runsOn ? undefined : number;
};

/** A number or letter as it is written after its unit. */
type Designator = {
  readonly text: string;
  readonly end: number;
  /** Its number, to tell a list from two numbers side by side. */
  readonly value: number | undefined;
  /**
   * `marked` with its own brackets, full stop or quotation marks; `bare`
   * digits or a letter without them; `words` a number spoken as words, and
   * `kept` one that stays in words.
   */
  readonly as: "marked" | "bare" | "words" | "kept";
};

type DesignatorContext = {
  readonly scan: Scan;
  readonly at: number;
  readonly place: "first" | "joined";
};

/** The number or letter of `unit` at `at`, read once for each place. */
const designatorAt = (
  unit: HeardUnit,
  context: DesignatorContext,
): Designator | undefined => {
  const { scan, at, place } = context;
  scan.looks += 1;
  return findOnce(scan.designators, { kind: `${unit.form} ${place}`, at }, () =>
    readDesignator(unit.designator, context),
  );
};

const readDesignator = (
  form: DesignatorForm,
  context: DesignatorContext,
): Designator | undefined => {
  switch (form.type) {
    case "number":
      return numberDesignator(form, context);
    case "ordinal":
      return ordinalDesignator(form, context);
    case "roman":
      return romanDesignator(context);
    case "letter":
      return letterDesignator(form, context);
    case "word": {
      const word = wordAt(context.scan.text, context.at);
      return word !== undefined && key(word.word) === key(form.word)
        ? { text: form.word, end: word.end, value: undefined, as: "bare" }
        : undefined;
    }
    case "none":
      return undefined;
    default:
      form satisfies never;
      return panic("Unknown designator form");
  }
};

const numberDesignator = (
  { open, close, readMark, words }: NumberForm,
  { scan, at }: DesignatorContext,
): Designator | undefined => {
  const { text } = scan;
  const opened = open !== "" && text.startsWith(open, at);
  const number = numberAt(scan, opened ? at + open.length : at);
  if (number === undefined) {
    return undefined;
  }
  const { value } = number;
  const closed = close !== "" && text.startsWith(close, number.end);
  if (opened && !closed) {
    return undefined;
  }
  if (number.as === "words" && words === "kept") {
    return {
      text: text.slice(at, number.end),
      end: number.end,
      value,
      as: "kept",
    };
  }
  const written = `${open}${number.digits}${number.tail}${close}`;
  const numbered = number.as === "digits" && !opened && readMark !== "";
  if (numbered && text.startsWith(readMark, number.end)) {
    const end = number.end + readMark.length;
    return { text: written, end, value, as: "marked" };
  }
  if (opened || (open === "" && closed)) {
    const end = number.end + close.length;
    return { text: written, end, value, as: "marked" };
  }
  return {
    text: written,
    end: number.end,
    value,
    as: number.as === "words" ? "words" : "bare",
  };
};

const ordinalDesignator = (
  { suffix, upTo }: OrdinalForm,
  { scan, at }: DesignatorContext,
): Designator | undefined => {
  const number = numberAt(scan, at, suffix);
  if (number === undefined) {
    return undefined;
  }
  const { digits, tail, value, end } = number;
  const [to] = RANGE_END.exec(tail) ?? [];
  const rest = tail.slice(to?.length ?? 0);
  // Both ends of a range take the mark, or neither; a written one stays.
  const marked =
    value <= upTo &&
    (to === undefined
      ? tail === "" || tail.startsWith(HYPHEN)
      : digitsValue(to.slice(1)) <= upTo);
  const written =
    to !== undefined && scan.text.startsWith(suffix, at + digits.length);
  const first = marked || written ? suffix : "";
  const last =
    marked && to !== undefined && !rest.startsWith(suffix) ? suffix : "";
  return {
    text: `${digits}${first}${to ?? ""}${last}${rest}`,
    end,
    value,
    as: number.as === "words" ? "words" : "bare",
  };
};

const romanDesignator = ({
  scan,
  at,
}: DesignatorContext): Designator | undefined => {
  const word = wordAt(scan.text, at);
  if (word !== undefined && ROMAN.test(word.word)) {
    return { text: word.word, end: word.end, value: undefined, as: "bare" };
  }
  const number = numberAt(scan, at);
  return number?.tail !== "" || number.value < 1 || number.value > MAX_ROMAN
    ? undefined
    : {
        text: romanOf(number.value),
        end: number.end,
        value: undefined,
        as: number.as === "words" ? "words" : "bare",
      };
};

const ROMAN_NUMERALS = [
  ["M", 1000],
  ["CM", 900],
  ["D", 500],
  ["CD", 400],
  ["C", 100],
  ["XC", 90],
  ["L", 50],
  ["XL", 40],
  ["X", 10],
  ["IX", 9],
  ["V", 5],
  ["IV", 4],
  ["I", 1],
] as const;
/** The largest number Roman numerals write without repeating a letter four times. */
const MAX_ROMAN = 3999;

const romanOf = (value: number): string => {
  let rest = value;
  let out = "";
  for (const [numeral, worth] of ROMAN_NUMERALS) {
    while (rest >= worth) {
      out += numeral;
      rest -= worth;
    }
  }
  return out;
};

/**
 * One letter, with the marks around it when written so. A letter joined to
 * another is none where it is a word of the language, unless marked.
 */
const letterDesignator = (
  { open, close, case: letterCase }: LetterForm,
  { scan: { text, rules }, at, place }: DesignatorContext,
): Designator | undefined => {
  const quoted = open !== "" && QUOTES.includes(open);
  const opened = quoted
    ? at < text.length && QUOTES.includes(text.charAt(at))
    : open !== "" && text.startsWith(open, at);
  const word = wordAt(text, opened ? at + 1 : at);
  if (word === undefined || !LETTER.test(word.word)) {
    return undefined;
  }
  const after = text.charAt(word.end);
  const closed =
    after !== "" && (quoted ? QUOTES.includes(after) : after === close);
  if (opened && !closed) {
    return undefined;
  }
  const marked = opened || (open === "" && closed);
  if (
    !marked &&
    // "point d'accès"
    ((APOSTROPHES.includes(after) &&
      after !== "" &&
      WORD_CHARACTER.test(characterAt(text, word.end + 1))) ||
      (place === "joined" && rules.wordLetters.has(key(word.word))))
  ) {
    return undefined;
  }
  const letter = letterCase === "spoken" ? word.word : word.word.toLowerCase();
  return {
    text: `${open}${letter}${close}`,
    end: marked ? word.end + 1 : word.end,
    value: undefined,
    as: marked ? "marked" : "bare",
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
  readonly hundreds: "open" | "counted";
  readonly thousands: "open" | "counted";
};

const START: NumberReading = {
  total: 0,
  group: 0,
  place: "start",
  hundreds: "open",
  thousands: "open",
};

/** The reading with one more number word, or none when it cannot follow. */
const read = (
  state: NumberReading,
  { kind, value }: NumberPart,
): NumberReading | undefined => {
  const { place, group } = state;
  switch (kind) {
    case "unit":
      return place === "units"
        ? undefined
        : { ...state, group: group + value, place: "units" };
    case "teen":
      return place === "start" || place === "hundreds"
        ? { ...state, group: group + value, place: "units" }
        : undefined;
    case "ten":
      return place === "start" || place === "hundreds"
        ? { ...state, group: group + value, place: "tens" }
        : undefined;
    case "ten-after":
      return place === "units" && group < 10
        ? { ...state, group: group + value }
        : undefined;
    case "hundred": {
      if (state.hundreds === "counted") {
        return undefined;
      }
      const counted = {
        ...state,
        place: "hundreds",
        hundreds: "counted",
      } as const;
      if (place === "start" && group === 0) {
        return { ...counted, group: value };
      }
      return place === "units" && group < 20 && value === 100
        ? { ...counted, group: group * value }
        : undefined;
    }
    case "thousand":
      return state.thousands === "counted"
        ? undefined
        : {
            ...START,
            total: (group === 0 ? 1 : group) * value,
            thousands: "counted",
          };
    default:
      kind satisfies never;
      return panic("Unknown number word");
  }
};

type NumberStep = { readonly parts: NumberWord; readonly end: number };

/** The part of a number at `at`: one word, or the words of a hyphenated one. */
const numberStepAt = (scan: Scan, at: number): NumberStep | undefined => {
  const { text, rules } = scan;
  scan.looks += 1;
  for (const [words, part] of rules.phrases) {
    const end = numberPhraseEnd(text, at, words);
    if (end !== undefined) {
      const { names, stands } = part;
      return {
        parts: { ordered: [part], names, first: stands, last: stands },
        end,
      };
    }
  }
  const word = wordAt(text, at);
  const parts =
    word === undefined
      ? undefined
      : morphemesIn(key(word.word), rules.morphemes);
  return word === undefined || parts === undefined
    ? undefined
    : { parts, end: word.end };
};

/** Where the next word of a number starts: after spaces or one hyphen. */
const connectorEnd = (text: string, at: number): number =>
  text.charAt(at) === HYPHEN ? at + 1 : gapEnd(text, at);

const numberPhraseEnd = (
  text: string,
  at: number,
  words: readonly string[],
): number | undefined => {
  let end = at;
  for (const [index, part] of words.entries()) {
    const start = index === 0 ? end : connectorEnd(text, end);
    const word = index > 0 && start === end ? undefined : wordAt(text, start);
    if (word === undefined || key(word.word) !== part) {
      return undefined;
    }
    ({ end } = word);
  }
  return end;
};

/** Where in a number its "and" may follow. */
const andPlace = ({ place, thousands }: NumberReading) => {
  if (place === "start") {
    return thousands === "counted" ? "thousands" : undefined;
  }
  return place === "units" ? undefined : place;
};

type NumberWordsAt = Pick<NumberAt, "value" | "end" | "names">;

const numberWordsAt = (scan: Scan, at: number): NumberWordsAt | undefined => {
  const { text, rules } = scan;
  const readAt = (from: number, reading: NumberReading) => {
    const step = numberStepAt(scan, from);
    let next: NumberReading | undefined = reading;
    for (const part of step?.parts.ordered ?? []) {
      next = next === undefined ? undefined : read(next, part);
    }
    return step === undefined || next === undefined
      ? undefined
      : { reading: next, parts: step.parts, end: step.end };
  };
  let step = readAt(at, START);
  if (step?.parts.first === "not-first") {
    return undefined;
  }
  let found: NumberWordsAt | undefined;
  while (step !== undefined) {
    const { reading, parts, end } = step;
    if (parts.last !== "not-last") {
      const { names } = parts;
      found = { value: reading.total + reading.group, end, names };
    }
    const next = connectorEnd(text, end);
    if (next === end) {
      break;
    }
    const place = andPlace(reading);
    const word = wordAt(text, next);
    const and =
      rules.and !== undefined &&
      place !== undefined &&
      rules.and.after.includes(place) &&
      word !== undefined &&
      key(word.word) === rules.and.word;
    const from: number = and ? connectorEnd(text, word.end) : next;
    step = and && from === word.end ? undefined : readAt(from, reading);
  }
  if (found === undefined) {
    return undefined;
  }
  const after = gapEnd(text, found.end);
  const word = after === found.end ? undefined : wordAt(text, after);
  return word !== undefined && rules.unread.has(key(word.word))
    ? undefined
    : found;
};

type NumberWord = {
  readonly ordered: readonly NumberPart[];
  readonly names: NumberPart["names"];
  /** Where its first and last spelled parts may stand. */
  readonly first: NumberPart["stands"];
  readonly last: NumberPart["stands"];
};

/**
 * The number words `word` is made of ("dvadsaťjeden", "dvesto"), a unit
 * joined before its ten ("jednadvacet", "einundzwanzig") put after it; none
 * when it is not made of them.
 */
const morphemesIn = (
  word: string,
  morphemes: Rules["morphemes"],
): NumberWord | undefined => {
  if (Array.from(word).length > MAX_NUMBER_WORD_LETTERS) {
    return undefined;
  }
  const inverter = morphemes.find(([, { kind }]) => kind === "inverter");
  // The ends of the word no parts make up, so each end is split once.
  const unmade = new Set<string>();
  const split = (rest: string): Morpheme[] | undefined => {
    if (rest === "") {
      return [];
    }
    if (unmade.has(rest)) {
      return undefined;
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
    unmade.add(rest);
    return undefined;
  };
  const parts = split(word);
  if (parts === undefined) {
    return undefined;
  }
  const ordered: NumberPart[] = [];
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
  const first = parts.at(0);
  const last = parts.at(-1);
  // A word holds a part, and an inverter never stands at either end.
  return first === undefined ||
    last === undefined ||
    first.kind === "inverter" ||
    last.kind === "inverter"
    ? undefined
    : {
        ordered,
        names: last.names,
        first: first.stands,
        last: last.stands,
      };
};

type Match = {
  readonly text: string;
  readonly end: number;
  /** How many units it names: none in an act's number. */
  readonly units: number;
  /**
   * Whether it ends in a plain number said after its unit's word, which may
   * count the noun after it instead.
   */
  readonly endsIn: "number" | "other";
};

/** A unit with its numbers or letters, joined as spoken ("1 a 2"). */
type Item = {
  readonly unit: HeardUnit;
  readonly label: Label;
  readonly designators: readonly Designator[];
  /** Between the designators, with its spaces. */
  readonly joints: readonly string[];
  /** The word that links it to the lower unit before it. */
  readonly link: string | undefined;
  readonly end: number;
};

/**
 * A citation starting at `at`: the longest one any of the language's units
 * starts there, the highest unit first.
 */
const chainAt = (scan: Scan, at: number): Match | undefined => {
  let best: Match | undefined;
  for (const unit of scan.rules.units) {
    const match =
      unit.leading === "never" ? undefined : chainFrom(scan, at, unit);
    if (match !== undefined && (best === undefined || match.end > best.end)) {
      best = match;
    }
  }
  return best;
};

/** Which way a citation goes on: to lower units, or over links to higher ones. */
type Direction = "down" | "up";

const chainFrom = (
  scan: Scan,
  at: number,
  unit: HeardUnit,
): Match | undefined => {
  const { text, rules } = scan;
  const head = itemAt(scan, at, unit);
  if (head === undefined || isCutOff(text, at, head)) {
    return undefined;
  }
  const items = [head];
  // A citation names each word once: "§ 5, § 7" is two sections, though a
  // Polish "§" may stand under "art.".
  const named = new Set([unit.name]);
  let last = head;
  let direction: Direction | undefined;
  for (;;) {
    const lower: Item | undefined =
      direction === "up" ? undefined : lowerItemAfter(scan, last, named);
    const next: Item | undefined =
      lower ??
      (direction === "down" ? undefined : higherItemAfter(scan, last, named));
    if (next === undefined) {
      break;
    }
    direction = lower === undefined ? "up" : "down";
    items.push(next);
    named.add(next.unit.name);
    last = next;
  }
  if (items.length === 1 && !standsAlone(text, head)) {
    return undefined;
  }
  return {
    text: citationOf(items, rules),
    end: last.end,
    units: items.length,
    endsIn: endOf(text, last),
  };
};

const endOf = (
  text: string,
  { unit, label, designators, end }: Item,
): Match["endsIn"] => {
  const last = designators.at(-1);
  const plain =
    last?.as === "words" ||
    (last?.as === "bare" && DIGIT.test(text.charAt(end - 1)));
  return unit.layout.type !== "label-last" && label.as === "spoken" && plain
    ? "number"
    : "other";
};

/**
 * Where a decimal or a number in groups of thousands that starts at `at`
 * ends: "2.5", "1,500", "1000.0". Other digits with a mark are a date or a
 * number of a law ("2024.05.12", "1910.1200").
 */
const amountEnd = (text: string, at: number): number | undefined => {
  if (wordAt(text, at) === undefined || goesOnFromDigits(text, at)) {
    return undefined;
  }
  AMOUNT.lastIndex = at;
  const amount = AMOUNT.exec(text)?.[0];
  if (amount === undefined) {
    return undefined;
  }
  const end = at + amount.length;
  const [whole = "", ...groups] = amount.split(/[.,]/u);
  const inThousands =
    whole.length <= THOUSANDS_GROUP &&
    groups.slice(0, -1).every(({ length }) => length === THOUSANDS_GROUP);
  const ungroupedDecimal =
    groups.length === 1 &&
    groups.every(({ length }) => length <= MAX_UNGROUPED_DECIMALS);
  const next = characterAt(text, end);
  const runsOn =
    WORD_CHARACTER.test(next) || (next !== "" && NUMBER_MARKS.includes(next));
  return (inThousands || ungroupedDecimal) && !runsOn ? end : undefined;
};

/** Ends with the sign of a number: "nº", "n.º", "n°", "№". */
const NUMBER_SIGN = /(?:\u{2116}|[nN]\.?[\u{B0}\u{BA}])$/u;
const NUMBER_SIGN_LENGTH = 3;

/** Whether the number at `at` is a label and counts nothing: "loi n° 78-17". */
const followsNumberSign = (text: string, at: number): boolean => {
  let end = at;
  while (end > 0 && GAP_CHARACTER.test(text.charAt(end - 1))) {
    end -= 1;
  }
  return NUMBER_SIGN.test(
    text.slice(Math.max(0, end - NUMBER_SIGN_LENGTH), end),
  );
};

/** Whether the digits at `at` are the last of a longer number: "1.5", "10:30". */
const goesOnFromDigits = (text: string, at: number): boolean =>
  at > 1 &&
  NUMBER_MARKS.includes(text.charAt(at - 1)) &&
  DIGIT.test(text.charAt(at - 2));

/** Whether a unit starts inside a longer number or word: "sub-section 2". */
const isCutOff = (text: string, at: number, { unit, label }: Item): boolean =>
  unit.layout.type === "label-last"
    ? goesOnFromDigits(text, at)
    : label.as === "spoken" &&
      at > 1 &&
      text.charAt(at - 1) === HYPHEN &&
      WORD_CHARACTER.test(characterBefore(text, at - 1));

/**
 * Whether a unit is a citation with no other after it. Spoken leading a
 * citation, one alone stays as spoken: "nový odstavec" may be a command,
 * "v odstavci jedna věc" prose. A number after a label that stands last is
 * its own in another language: "5. § 2".
 */
const standsAlone = (text: string, { unit, label, end }: Item): boolean => {
  switch (unit.leading) {
    case "written":
      return (
        unit.layout.type !== "label-last" ||
        !DIGIT.test(text.charAt(gapEnd(text, end)))
      );
    case "chained":
    case "spoken":
      return label.as === "written";
    case "never":
      return false;
    default:
      unit.leading satisfies never;
      return panic("Unknown leading form");
  }
};

/** Where the next unit starts after one ending at `end`: after spaces, or a comma and spaces. */
const itemGapEnd = (text: string, end: number): number | undefined => {
  const from = text.charAt(end) === "," ? end + 1 : end;
  const start = gapEnd(text, from);
  return start === from ? undefined : start;
};

/**
 * The lower unit after `last`: the highest that reads, or one written onto
 * it already where only one unit can be meant; the "(1)" of "section 2(1)"
 * may be a subsection or a paragraph, so no guess follows it.
 */
const lowerItemAfter = (
  scan: Scan,
  last: Item,
  named: ReadonlySet<number>,
): Item | undefined => {
  const start = itemGapEnd(scan.text, last.end);
  const lower = scan.rules.units.filter(
    ({ rank, name }) => rank > last.unit.rank && !named.has(name),
  );
  if (start === undefined) {
    const [attached, ...others] = lower.flatMap(
      (unit) => attachedItemAt(scan, last.end, unit) ?? [],
    );
    return others.length === 0 ? attached : undefined;
  }
  for (const unit of lower) {
    const item = itemAt(scan, start, unit);
    if (item !== undefined) {
      return item;
    }
  }
  return undefined;
};

/** The higher unit a link leads to after `last`, the lowest that reads. */
const higherItemAfter = (
  scan: Scan,
  last: Item,
  named: ReadonlySet<number>,
): Item | undefined => {
  const { text, rules } = scan;
  const gap = gapEnd(text, last.end);
  const link = gap === last.end ? undefined : wordAt(text, gap);
  if (link === undefined || !rules.links.has(key(link.word))) {
    return undefined;
  }
  const start = gapEnd(text, link.end);
  if (start === link.end) {
    return undefined;
  }
  const higher = rules.units.filter(
    ({ rank, name }) => rank < last.unit.rank && !named.has(name),
  );
  for (const unit of higher.reverse()) {
    const item = itemAt(scan, start, unit);
    if (item !== undefined) {
      return { ...item, link: link.word };
    }
  }
  return undefined;
};

/** A unit already written onto the one before it ("2(1)", "6.2"), as it stands. */
const attachedItemAt = (
  scan: Scan,
  at: number,
  unit: HeardUnit,
): Item | undefined => {
  const { text } = scan;
  const { layout } = unit;
  if (layout.type !== "attached" || !text.startsWith(layout.mark, at)) {
    return undefined;
  }
  const start = at + layout.mark.length;
  const found = designatorAt(unit, { scan, at: start, place: "first" });
  // With no mark of its own to join it, only its brackets attach it.
  if (
    found === undefined ||
    found.as === "words" ||
    (found.as === "bare" &&
      (layout.mark === "" || unit.designator.type === "letter"))
  ) {
    return undefined;
  }
  const { end } = found;
  return {
    unit,
    label: { original: "", end: start, as: "written" },
    designators: [{ ...found, text: text.slice(start, end) }],
    joints: [],
    link: undefined,
    end,
  };
};

/** A unit at `at` with its numbers or letters, on the side its layout asks. */
const itemAt = (scan: Scan, at: number, unit: HeardUnit): Item | undefined => {
  const { text } = scan;
  if (unit.layout.type === "label-last") {
    const list = listAt(scan, at, unit);
    if (list === undefined) {
      return undefined;
    }
    const start = gapEnd(text, list.end);
    const label = start === list.end ? undefined : labelAt(scan, start, unit);
    return label === undefined || countsLabel(unit, label, list)
      ? undefined
      : { ...list, unit, label, link: undefined, end: label.end };
  }
  const label = labelAt(scan, at, unit);
  if (label === undefined) {
    return undefined;
  }
  if (unit.designator.type === "none") {
    const { end } = label;
    return { unit, label, designators: [], joints: [], link: undefined, end };
  }
  const start = gapEnd(text, label.end);
  // A number follows a written form without a space, a spoken one never.
  const list =
    start === label.end && label.as === "spoken"
      ? undefined
      : listAt(scan, start, unit);
  return list === undefined
    ? undefined
    : { ...list, unit, label, link: undefined };
};

/**
 * Whether digits before a label count it, as a cardinal in words does: where
 * the language marks an ordinal, with no mark ("5 paragrafus"); elsewhere,
 * one number before a plural ("3 straipsniai"). A range names its units.
 */
const countsLabel = (
  { designator, several }: HeardUnit,
  label: Label,
  { designators }: DesignatorList,
): boolean => {
  const last = designators.at(-1);
  if (designator.type !== "number" || RANGE.test(last?.text ?? "")) {
    return false;
  }
  const marks = designator.close !== "" || designator.readMark !== "";
  return marks
    ? last?.as === "bare"
    : designators.length === 1 && several.has(key(label.original));
};

type DesignatorList = Pick<Item, "designators" | "joints" | "end">;

/** More numbers or letters than one unit of a citation lists: the rest stays. */
const MAX_LISTED = 24;

/**
 * The numbers or letters of `unit` from `at` on: one, or several joined
 * ("2 and 3", "8, 9 und 20"), each number above the one before it.
 */
const listAt = (
  scan: Scan,
  at: number,
  unit: HeardUnit,
): DesignatorList | undefined =>
  findOnce(scan.lists, { kind: String(unit.form), at }, () =>
    readList(scan, at, unit),
  );

const readList = (
  scan: Scan,
  at: number,
  unit: HeardUnit,
): DesignatorList | undefined => {
  const first = designatorAt(unit, { scan, at, place: "first" });
  if (first === undefined) {
    return undefined;
  }
  const designators = [first];
  const joints: string[] = [];
  // What commas joined belongs to the list once a joiner closes it.
  let closed = 1;
  let last = first;
  while (designators.length < MAX_LISTED) {
    const joint = jointAt(scan, last.end);
    const next: Designator | undefined =
      joint === undefined
        ? undefined
        : designatorAt(unit, { scan, at: joint.end, place: "joined" });
    if (
      joint === undefined ||
      next === undefined ||
      (next.value !== undefined &&
        last.value !== undefined &&
        next.value < last.value)
    ) {
      break;
    }
    designators.push(next);
    joints.push(joint.text);
    last = next;
    if (joint.as === "joiner") {
      closed = designators.length;
    }
  }
  const listed = designators.slice(0, closed);
  return {
    designators: listed,
    joints: joints.slice(0, closed - 1),
    end: (listed.at(-1) ?? first).end,
  };
};

type Joint = {
  readonly text: string;
  readonly end: number;
  readonly as: "comma" | "joiner";
};

/** What joins two numbers or letters at `at`: a comma, or a joiner. */
const jointAt = (scan: Scan, at: number): Joint | undefined => {
  const { text, rules } = scan;
  scan.looks += 1;
  if (text.charAt(at) === ",") {
    const end = gapEnd(text, at + 1);
    return end === at + 1 ? undefined : { text: ", ", end, as: "comma" };
  }
  const start = gapEnd(text, at);
  const word = start === at ? undefined : wordAt(text, start);
  if (word === undefined || !rules.joiners.has(key(word.word))) {
    return undefined;
  }
  const end = gapEnd(text, word.end);
  return end === word.end
    ? undefined
    : { text: ` ${word.word} `, end, as: "joiner" };
};

const citationOf = (items: readonly Item[], rules: Rules): string => {
  let out = "";
  for (const [index, item] of items.entries()) {
    const { unit, link, designators, joints } = item;
    const leads = index === 0;
    const list = designators
      .map(({ text }, position) => `${joints[position - 1] ?? ""}${text}`)
      .join("");
    if (!leads && unit.layout.type === "attached") {
      out += `${unit.layout.mark}${list}`;
      continue;
    }
    if (!leads) {
      out += link === undefined ? rules.separator : ` ${link} `;
    }
    const label = labelOf(item, leads);
    if (designators.length === 0) {
      out += label;
    } else if (unit.layout.type === "label-last") {
      // A number left in words is a word of the phrase, not a sign in it.
      const space = designators.at(-1)?.as === "kept" ? " " : NO_BREAK_SPACE;
      out += `${list}${space}${label}`;
    } else {
      out += `${label}${NO_BREAK_SPACE}${list}`;
    }
  }
  return out;
};

/**
 * How a unit is written: as spoken when it leads a citation it is written
 * out in, or has no abbreviation; otherwise its abbreviation, capitalised
 * where the speaker's word was.
 */
const labelOf = (
  { unit, label, designators }: Item,
  leads: boolean,
): string => {
  if (
    unit.written === null ||
    label.as === "also-written" ||
    (leads && unit.leading === "spoken")
  ) {
    return label.original;
  }
  const several = label.as === "spoken" && designators.length > 1;
  return casedLike(
    several ? (unit.plural ?? unit.written) : unit.written,
    label.original,
  );
};

type PlainNumber = { readonly text: string; readonly end: number };

/** The digits or number words of an act's number or year. */
const plainNumberAt = (scan: Scan, at: number): PlainNumber | undefined => {
  const word = wordAt(scan.text, at);
  if (word !== undefined && DIGIT.test(word.word)) {
    return PLAIN_DIGITS.test(word.word)
      ? { text: word.word, end: word.end }
      : undefined;
  }
  const spoken = numberWordsAt(scan, at);
  return spoken === undefined
    ? undefined
    : { text: String(spoken.value), end: spoken.end };
};

/** The word or abbreviation an act's number follows, at `at`. */
const actLabelAt = (
  text: string,
  at: number,
  { written, spoken }: Act,
): Label | undefined => {
  const end = writtenAt(text, at, written);
  if (end !== undefined) {
    return { original: text.slice(at, end), end, as: "written" };
  }
  const word = wordAt(text, at);
  return word !== undefined && spoken.includes(key(word.word))
    ? { original: word.word, end: word.end, as: "spoken" }
    : undefined;
};

/**
 * An act's number starting at `at` ("číslo 89 lomeno 2012", "č. 89/2012"),
 * with the collection it was published in: after a word naming an act, or
 * before its collection.
 */
const actAt = (scan: Scan, at: number): Match | undefined => {
  const {
    text,
    rules: { act },
  } = scan;
  if (act === undefined) {
    return undefined;
  }
  const named = actLabelAt(text, at, act);
  if (named === undefined) {
    return undefined;
  }
  const { original } = named;
  const numberStart = gapEnd(text, named.end);
  if (numberStart === named.end && named.as === "spoken") {
    return undefined;
  }
  const number = plainNumberAt(scan, numberStart);
  if (number === undefined) {
    return undefined;
  }
  const slash = gapEnd(text, number.end);
  let yearStart: number;
  if (text.charAt(slash) === "/") {
    yearStart = gapEnd(text, slash + 1);
  } else {
    const spoken = slash === number.end ? undefined : wordAt(text, slash);
    if (spoken === undefined || !act.slash.includes(key(spoken.word))) {
      return undefined;
    }
    yearStart = gapEnd(text, spoken.end);
    if (yearStart === spoken.end) {
      return undefined;
    }
  }
  const year = plainNumberAt(scan, yearStart);
  if (year === undefined || !YEAR.test(year.text)) {
    return undefined;
  }
  const collectionStart = gapEnd(text, year.end);
  const collection =
    collectionStart === year.end
      ? undefined
      : collectionAt(text, collectionStart, act, year.text);
  if (
    collection === undefined &&
    !act.acts.includes(key(wordBefore(scan, at)))
  ) {
    return undefined;
  }
  const label = `${casedLike(act.written, original)}${NO_BREAK_SPACE}${number.text}/${year.text}`;
  return {
    text: collection === undefined ? label : `${label} ${collection.written}`,
    end: collection?.end ?? year.end,
    units: 0,
    endsIn: "other",
  };
};

/**
 * The collection an act was published in, at `at`: as written, or as
 * spoken, the longest phrase first, for an act of `year`, its four digits.
 * A spoken one takes the full stop that ends a sentence after it.
 */
const collectionAt = (
  text: string,
  at: number,
  { collections }: Act,
  year: string,
): { readonly written: string; readonly end: number } | undefined => {
  let best: { written: string; end: number } | undefined;
  const offer = (written: string, end: number) => {
    if (best === undefined || end > best.end) {
      best = { written, end };
    }
  };
  for (const collection of collections) {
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
