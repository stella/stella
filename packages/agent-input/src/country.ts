/**
 * Countries on the agent wire.
 *
 * A corpus country is canonically ISO 3166-1 alpha-3 (`CZE`), but that is the
 * spelling a database column chose, not the one a model reaches for. Asked in
 * Czech for Czech case law, a model writes `CZ`, `Česko`, `Česká republika` or
 * `Czech Republic`, and every one of those carries exactly one meaning, so
 * every one of them is read.
 *
 * The names come from CLDR through `Intl.DisplayNames` rather than from a list
 * maintained here: the corpus serves several languages, and a hand-kept table
 * would hold whichever spellings someone thought of. CLDR holds every region's
 * name in every locale, which is why `Rakousko`, `Poľsko` and `Tschechien`
 * need no entry of their own. Only the official long forms CLDR omits
 * (`Česká republika` against its `Česko`) are declared below.
 *
 * What is NOT read: a token that carries two country readings. `CS` is the
 * ISO 639-1 code for the Czech language and was ISO 3166-1's code for
 * Czechoslovakia, whose law two of this corpus's jurisdictions inherited, so it
 * is asked about with both readings named. A token that is itself a valid
 * alpha-2 country code is not in that class: on a field whose name is
 * `country`, `SL` is Sierra Leone, and reading it as the Slovenian language tag
 * would be inventing an intent the field does not carry.
 *
 * Admission is a separate question and stays with the caller. This reader says
 * which country a spelling names; whether that country has a corpus is the
 * handler's `not_found`.
 */

import { panic, Result } from "better-result";

import type { CountryAlpha3Code, CountryCode } from "@stll/country-codes";
import {
  COUNTRY_ALPHA3_BY_CODE,
  COUNTRY_CODES,
  countryCodeFromAlpha3,
  isCountryCode,
} from "@stll/country-codes";
import { foldToAscii } from "@stll/text-normalize";

import type { Normalized } from "./normalized";
import {
  AGENT_INPUT_REFUSAL_REASON,
  askForFix,
  readValueAs,
} from "./normalized";

/**
 * The EU is a supranational jurisdiction with a CLDR region. Its names
 * come from CLDR, and the same code serves both corpus and region readers.
 */
const SUPRANATIONAL_REGION = "EU";
const COUNCIL_OF_EUROPE_CODE = "COE";

/** A canonical ISO alpha-3 or supranational corpus code. */
export type CountryAlpha3 =
  | CountryAlpha3Code
  | typeof SUPRANATIONAL_REGION
  | typeof COUNCIL_OF_EUROPE_CODE;

/** A canonical ISO alpha-2 or supranational CLDR region code. */
export type CountryAlpha2 = CountryCode | typeof SUPRANATIONAL_REGION;

/**
 * One country, in both spellings a consumer might store.
 *
 * A corpus jurisdiction may have no region code. An alpha-2 read asks for a
 * region when given such a jurisdiction.
 */
export type CountryValue = {
  readonly alpha3: CountryAlpha3;
  readonly alpha2: CountryAlpha2 | null;
};

/**
 * The languages whose spellings are read.
 *
 * These are the languages this corpus's jurisdictions legislate and adjudicate
 * in, plus English, which every model falls back to. A locale added here widens
 * what is accepted and can only introduce an ambiguity that the index reports
 * rather than guesses.
 */
const NAME_LOCALES = ["en", "cs", "sk", "pl", "de", "hu"] as const;

/**
 * Official long forms CLDR does not carry, keyed by CLDR region.
 *
 * CLDR holds the short name a locale uses day to day (`Česko`, `Slovensko`),
 * while a model drafting a legal document reaches for the constitutional name.
 * Listed are the jurisdictions this corpus serves, plus Germany, whose language
 * the corpus serves and whose law gets asked about in it. Each entry is in
 * English or in one of those languages: an entry earns its place by being a
 * name some surface actually receives, not by completeness. Case, spacing and
 * diacritics need no entries of their own, because the index keys on the folded
 * form.
 */
const OFFICIAL_NAMES = {
  AT: ["Republic of Austria", "Republik Österreich", "Rakouská republika"],
  CZ: [
    "Czech Republic",
    "Česká republika",
    "Tschechische Republik",
    "Republika Czeska",
  ],
  DE: ["Federal Republic of Germany", "Bundesrepublik Deutschland"],
  // Hungary's constitutional name is `Magyarország`, which CLDR carries; what
  // it omits is the name the country bore until 2012, under which its older
  // law is still cited.
  HU: ["Republic of Hungary", "Magyar Köztársaság"],
  PL: ["Republic of Poland", "Rzeczpospolita Polska", "Polská republika"],
  SK: [
    "Slovak Republic",
    "Slovenská republika",
    "Slowakische Republik",
    "Republika Słowacka",
  ],
  // The pre-1993 name of the same jurisdiction, which CLDR does not carry.
  EU: ["European Communities"],
} as const satisfies Record<string, readonly string[]>;

/**
 * The adjective a model writes for a jurisdiction's law (`Czech`, from "Czech
 * law"; `česká`, from "česká judikatura"), keyed by CLDR region.
 *
 * CLDR carries no adjectives, and on a field that holds a country each of
 * these names exactly one. Listed, as with the official forms, are the
 * jurisdictions this corpus serves plus Germany, in English and in the
 * languages the corpus serves; Czech and Slovak agree the adjective with the
 * noun it was lifted from, so both genders are listed. `European` is not: it
 * names the Union and the Council of Europe alike.
 */
const ADJECTIVE_NAMES = {
  AT: ["Austrian", "rakouský", "rakouská", "rakúsky", "rakúska"],
  CZ: ["Czech", "český", "česká", "tschechisch", "czeski"],
  DE: ["German", "německý", "německá", "nemecký", "nemecká", "deutsch"],
  HU: ["Hungarian", "maďarský", "maďarská", "magyar"],
  PL: ["Polish", "polský", "polská", "poľský", "poľská", "polski"],
  SK: ["Slovak", "slovenský", "slovenská", "slowakisch", "słowacki"],
} as const satisfies Record<string, readonly string[]>;

/**
 * Tokens that name two countries at once.
 *
 * Each maps to the readings the ask must name. A token here must not be a valid
 * alpha-2 code: the codes are read as themselves, and this table exists for the
 * spellings that are not codes at all.
 */
const AMBIGUOUS_TOKENS: ReadonlyMap<string, readonly string[]> = new Map([
  ["cs", ["CZE", "SVK"]],
]);

/** The comparison form of a name: case, diacritics and spacing carry no
 *  meaning in a country name, so none of them reach the index key. */
const fold = (value: string): string =>
  foldToAscii(value.trim()).toLowerCase().replaceAll(/\s+/gu, " ");

type CountryIndex = {
  /** Folded name to the CLDR regions it names; more than one means ambiguous. */
  readonly regionsByName: ReadonlyMap<string, readonly string[]>;
};

/**
 * The name index, built once on first read.
 *
 * `Intl.DisplayNames` is thousands of lookups across every region and locale,
 * so it is deferred rather than run at import: a module that only ever reads a
 * code should not pay for the names, and a shared module must not do work when
 * it is loaded.
 */
let cachedIndex: CountryIndex | null = null;

/**
 * Every name the reader reads, with the region it names: each CLDR name in
 * each read locale and style, then the official long forms and adjectives
 * CLDR omits.
 */
export function* countryNameSpellings(): Generator<
  readonly [name: string, region: string]
> {
  const regions: readonly string[] = [...COUNTRY_CODES, SUPRANATIONAL_REGION];
  for (const locale of NAME_LOCALES) {
    // `long` is the full name and `short` the abbreviation a locale actually
    // writes (`UK` for GB); `fallback: "none"` keeps a region CLDR cannot name
    // out of the index instead of indexing its own code as its name.
    for (const style of ["long", "short"] as const) {
      const display = new Intl.DisplayNames([locale], {
        type: "region",
        style,
        fallback: "none",
      });
      for (const region of regions) {
        const name = display.of(region);
        if (name !== undefined && name !== region) {
          yield [name, region];
        }
      }
    }
  }
  for (const declared of [OFFICIAL_NAMES, ADJECTIVE_NAMES]) {
    for (const [region, names] of Object.entries(declared)) {
      for (const name of names) {
        yield [name, region];
      }
    }
  }
}

const buildIndex = (): CountryIndex => {
  const collected = new Map<string, string[]>();

  const add = (name: string, region: string): void => {
    const key = fold(name);
    if (key.length === 0) {
      return;
    }
    const existing = collected.get(key);
    if (existing === undefined) {
      collected.set(key, [region]);
      return;
    }
    if (!existing.includes(region)) {
      existing.push(region);
    }
  };

  for (const [name, region] of countryNameSpellings()) {
    add(name, region);
  }

  return { regionsByName: collected };
};

const index = (): CountryIndex => {
  cachedIndex ??= buildIndex();
  return cachedIndex;
};

/** The canonical pair a CLDR region names. */
const valueOfRegion = (region: string): CountryValue | null => {
  if (region === SUPRANATIONAL_REGION) {
    return { alpha3: region, alpha2: region };
  }
  return isCountryCode(region)
    ? { alpha3: COUNTRY_ALPHA3_BY_CODE[region], alpha2: region }
    : null;
};

/** The canonical pair a code names, in either ISO length. */
const valueOfCode = (
  upper: string,
  spelling: CountrySpelling | undefined,
): CountryValue | null => {
  if (upper === COUNCIL_OF_EUROPE_CODE && spelling !== "alpha-2") {
    return { alpha3: upper, alpha2: null };
  }
  const fromAlpha3 = countryCodeFromAlpha3(upper);
  if (fromAlpha3 !== null) {
    return { alpha3: COUNTRY_ALPHA3_BY_CODE[fromAlpha3], alpha2: fromAlpha3 };
  }
  return valueOfRegion(upper);
};

/**
 * The longest country spelling a wire schema accepts.
 *
 * A country's own name is a spelling this reader reads, so the bound is a
 * name's length rather than a code's: `Federal Republic of Germany` is a
 * country input, and a schema capped at three characters was what turned it
 * into a rejection before the reader ever saw it. It lives with the reader so
 * the declared bound and what can be read cannot drift apart.
 */
export const COUNTRY_INPUT_MAX_CHARS = 64;

/**
 * The longest country spelling a URL parameter carries, in UTF-8 bytes. The
 * longest name the reader reads is 47 bytes (`Francuskie Terytoria Południowe
 * i Antarktyczne`); a byte bound, not a character one, is what keeps the
 * parameter inside a query string's limit whatever the script.
 */
export const COUNTRY_INPUT_MAX_BYTES = 64;

/** Which ISO spelling the calling surface stores. */
export type CountrySpelling = "alpha-3" | "alpha-2";

export type CountryOptions = {
  /** The spelling the caller keeps, which decides how a coercion is reported:
   *  a surface storing alpha-2 must not be told its `CZ` was read as `CZE`. */
  spelling?: CountrySpelling | undefined;
  /** The canonical codes the calling surface holds law for, named in the ask so
   *  a model that guessed wrong can see what there is to ask for. */
  admitted?: readonly string[] | undefined;
  /** The tool whose input this is, so the ask names the call to change. */
  tool?: string | undefined;
  /** The property name, which differs between surfaces (`country`,
   *  `country_code`). */
  parameter?: string | undefined;
};

const COUNTRY_EXPECTED = "a country";

/** The code a caller keeping `spelling` stores. */
export function countryCodeIn(
  value: CountryValue,
  spelling?: "alpha-3",
): string;
export function countryCodeIn(
  value: CountryValue,
  spelling: CountrySpelling | undefined,
): string | null;
export function countryCodeIn(
  value: CountryValue,
  spelling: CountrySpelling = "alpha-3",
): string | null {
  return spelling === "alpha-2" ? value.alpha2 : value.alpha3;
}

/**
 * How the canonical value is quoted in a coercion note.
 *
 * The note compares against the spelling the agent sent, which is the quoted
 * JSON of a string, so the canonical code is quoted the same way. Without it,
 * `"CZE"` would be reported as read into `CZE` and a canonical input would not
 * be the fixed point it is.
 */
const canonicalSpelling = (
  value: CountryValue,
  options: CountryOptions,
): string => JSON.stringify(countryCodeIn(value, options.spelling));

const admittedSentence = (admitted: readonly string[] | undefined): string =>
  admitted === undefined || admitted.length === 0
    ? ""
    : ` Admitted: ${admitted.join(", ")}.`;

/** Where to make the correction, as far as the caller told us. */
const target = ({ tool, parameter }: CountryOptions): string => {
  const property = parameter ?? "country";
  return tool === undefined ? `\`${property}\`` : `\`${property}\` on ${tool}`;
};

const expectedWith = (options: CountryOptions): string => {
  const admitted = options.admitted;
  if (admitted === undefined || admitted.length === 0) {
    return COUNTRY_EXPECTED;
  }
  return admitted.includes(SUPRANATIONAL_REGION)
    ? `a country code or EU, one of ${admitted.join(", ")}`
    : `a country code, one of ${admitted.join(", ")}`;
};

const PREFERRED_LOCALE_BY_REGION = new Map<
  string,
  (typeof NAME_LOCALES)[number]
>([
  ["AT", "de"],
  ["CZ", "cs"],
  ["DE", "de"],
  ["HU", "hu"],
  ["PL", "pl"],
  ["SK", "sk"],
]);

const nonEnglishNameFor = (
  alpha2: string,
  englishName: string,
): string | undefined => {
  const preferred = PREFERRED_LOCALE_BY_REGION.get(alpha2);
  const nonEnglish = NAME_LOCALES.filter((locale) => locale !== "en");
  const locales =
    preferred === undefined
      ? nonEnglish
      : [preferred, ...nonEnglish.filter((locale) => locale !== preferred)];
  for (const locale of locales) {
    const candidate = new Intl.DisplayNames([locale], {
      type: "region",
      style: "long",
      fallback: "none",
    }).of(alpha2);
    if (candidate !== undefined && candidate !== englishName) {
      return candidate;
    }
  }
  return undefined;
};

const exampleCountryFor = (
  admitted: readonly string[] | undefined,
  spelling: CountrySpelling | undefined,
): {
  alpha3: string;
  alpha2: string;
  name: string;
  nonEnglishName: string | undefined;
} => {
  const firstIso = admitted?.find(
    (code) => code !== SUPRANATIONAL_REGION && code !== COUNCIL_OF_EUROPE_CODE,
  );
  if (firstIso !== undefined) {
    const value = valueOfCode(firstIso.toUpperCase(), spelling);
    if (value !== null && value.alpha2 !== null) {
      const display = new Intl.DisplayNames(["en"], {
        type: "region",
        style: "long",
        fallback: "none",
      });
      const name = display.of(value.alpha2) ?? value.alpha3;
      return {
        alpha3: value.alpha3,
        alpha2: value.alpha2,
        name,
        nonEnglishName: nonEnglishNameFor(value.alpha2, name),
      };
    }
  }
  return {
    alpha3: "CZE",
    alpha2: "CZ",
    name: "Czechia",
    nonEnglishName: nonEnglishNameFor("CZ", "Czechia"),
  };
};

const fullCountryCodePhrase = ({
  ex,
  includesEu,
  spelling,
}: {
  ex: { alpha3: string; alpha2: string; name: string };
  includesEu: boolean;
  spelling: CountrySpelling | undefined;
}): string => {
  if (includesEu) {
    const codes =
      spelling === "alpha-2"
        ? `"${ex.alpha2}", "EU"`
        : `"${ex.alpha3}", "${ex.alpha2}", "EU"`;
    return `an ISO 3166-1 code, or EU, alpha-3 or alpha-2 (${codes})`;
  }
  if (spelling === "alpha-2") {
    return `an ISO 3166-1 alpha-2 code ("${ex.alpha2}")`;
  }
  return `an ISO 3166-1 code, alpha-3 or alpha-2 ("${ex.alpha3}", "${ex.alpha2}")`;
};

/**
 * Single owner of country-spelling phrasing across `normalizeCountry` and
 * generated schema refusals. Examples are drawn from `admitted` when given,
 * and `"EU"` is worded separately from ISO 3166-1 country codes.
 */
export const countrySpellingPhrase = ({
  admitted,
  spelling,
  style = "short",
}: {
  admitted?: readonly string[] | undefined;
  spelling?: CountrySpelling | undefined;
  style?: "short" | "full";
}): string => {
  const includesEu = admitted?.includes(SUPRANATIONAL_REGION) === true;
  const onlyEu =
    includesEu &&
    admitted !== undefined &&
    admitted.every((code) => code === SUPRANATIONAL_REGION);
  if (onlyEu) {
    return '"EU" (or "European Union")';
  }
  const ex = exampleCountryFor(admitted, spelling);
  if (style === "full") {
    const codePhrase = fullCountryCodePhrase({ ex, includesEu, spelling });
    const names =
      ex.nonEnglishName === undefined
        ? `"${ex.name}"`
        : `"${ex.name}", "${ex.nonEnglishName}"`;
    return `${codePhrase}; the country's name in English or in a language the corpus serves (${names}) is read as well.`;
  }
  const codePart =
    spelling === "alpha-2"
      ? `an ISO 3166-1 alpha-2 code ("${ex.alpha2}")`
      : `an ISO 3166-1 code ("${ex.alpha3}" or "${ex.alpha2}")`;
  return includesEu
    ? `${codePart}, a name ("${ex.name}"), or EU`
    : `${codePart} or a name ("${ex.name}")`;
};

const spellingHint = (options: CountryOptions): string =>
  `Set ${target(options)} to ${countrySpellingPhrase({
    admitted: options.admitted,
    spelling: options.spelling,
    style: "full",
  })}${admittedSentence(options.admitted)}`;

/** What one spelling names: a country, several, or nothing this reader
 *  knows. */
type SpellingReading =
  | { type: "country"; value: CountryValue }
  | { type: "several"; alpha3: readonly string[] }
  | { type: "negated" }
  | { type: "none" };

const NEGATED: SpellingReading = { type: "negated" };

const NO_READING: SpellingReading = { type: "none" };

/** A code, then the closed ambiguous tokens, then a name. */
const readSpelling = (
  collapsed: string,
  spelling: CountrySpelling | undefined,
): SpellingReading => {
  const byCode = valueOfCode(collapsed.toUpperCase(), spelling);
  if (byCode !== null) {
    return { type: "country", value: byCode };
  }
  const key = fold(collapsed);
  const ambiguous = AMBIGUOUS_TOKENS.get(key);
  if (ambiguous !== undefined) {
    return { type: "several", alpha3: ambiguous };
  }
  const regions = index().regionsByName.get(key);
  if (regions === undefined) {
    return NO_READING;
  }
  const values = regions.flatMap((region) => {
    const value = valueOfRegion(region);
    return value === null ? [] : [value];
  });
  const [only, ...others] = values;
  if (only === undefined) {
    return NO_READING;
  }
  return others.length === 0
    ? { type: "country", value: only }
    : { type: "several", alpha3: values.map((value) => value.alpha3) };
};

/**
 * A language tag with a region (`cs-CZ`, `de-AT`), whose region is the
 * country. It reads only where the language and the region agree by CLDR: the
 * region is the language's home, or the language is the region's main one. A
 * pair that disagrees (`sk-CZ`, `fr-CH`) asks, because the caller may mean
 * either country, and so does one whose language subtag is another country's
 * code (`EU-ES`).
 */
const LOCALE_TAG_RE = /^([a-z]{2,3})[-_]([a-z]{2})$/iu;

/** The likely full locale of a tag (`cs` is `cs-Latn-CZ`), by CLDR. */
const likelyLocale = (tag: string): Intl.Locale | undefined =>
  Result.try(() => new Intl.Locale(tag).maximize()).unwrapOr(undefined);

/** Whether Intl keeps the subtag as written: a retired code (`in`, `iw`)
 *  canonicalizes to its successor. */
const isCanonicalLanguage = (language: string): boolean =>
  Result.try(() => Intl.getCanonicalLocales(language).at(0)).unwrapOr(
    undefined,
  ) === language;

/** The country a language is most at home in, if it has one. */
const homeCountryOf = (language: string): CountryValue | null => {
  const locale = likelyLocale(language);
  // `und` maximizes to another language's home, which is not its own.
  return locale?.language === language && locale.region !== undefined
    ? valueOfRegion(locale.region)
    : null;
};

const readLocaleTag = (collapsed: string): SpellingReading => {
  const match = LOCALE_TAG_RE.exec(collapsed);
  if (match === null) {
    return NO_READING;
  }
  const [, languageSubtag, regionSubtag] = match;
  if (languageSubtag === undefined || regionSubtag === undefined) {
    return NO_READING;
  }
  const language = languageSubtag.toLowerCase();
  const regionCode = regionSubtag.toUpperCase();
  const region = valueOfRegion(regionCode);
  if (region === null) {
    return NO_READING;
  }
  const home = homeCountryOf(language);
  // `EU-ES` may be two countries. A tag in canonical casing whose language
  // code is its own home's (`de-AT`) is not: nobody writes Germany `de`
  // beside Austria `AT`.
  const named = valueOfCode(language.toUpperCase(), undefined);
  const isTagOfHome =
    languageSubtag === language &&
    regionSubtag === regionCode &&
    named?.alpha3 === home?.alpha3;
  if (named !== null && named.alpha3 !== region.alpha3 && !isTagOfHome) {
    return { type: "several", alpha3: [named.alpha3, region.alpha3] };
  }
  const agrees =
    home?.alpha3 === region.alpha3 ||
    likelyLocale(`und-${regionCode}`)?.language === language;
  if (isCanonicalLanguage(language) && agrees) {
    return { type: "country", value: region };
  }
  return home === null || home.alpha3 === region.alpha3
    ? NO_READING
    : { type: "several", alpha3: [home.alpha3, region.alpha3] };
};

/**
 * Words that leave a country out (`non-EU`, `not CZ`, `ex-CZ`, `bez CZ`), in
 * the languages the corpus serves and a few neighbours, folded. An input of
 * two or more words with one of them names no country to read. Words that
 * are also a region or language code (`no`, `ne`, `sin`) are not listed, so
 * `nb-NO` and `ne-NP` stay locale tags.
 */
export const COUNTRY_NEGATION_WORDS = [
  "not",
  "non",
  "ex",
  "except",
  "excluding",
  "excluded",
  "exclude",
  "without",
  "outside",
  "nicht",
  "kein",
  "keine",
  "ohne",
  "ausser",
  "ausgenommen",
  "nie",
  "bez",
  "krome",
  "mimo",
  "vyjma",
  "okrem",
  "oprocz",
  "procz",
  "poza",
  "nem",
  "nelkul",
  "kiveve",
  "sauf",
  "hors",
  "sans",
  "excepto",
  "senza",
  "tranne",
] as const;

const NEGATION_WORDS: ReadonlySet<string> = new Set(COUNTRY_NEGATION_WORDS);

const negates = (text: string): boolean => {
  const words = fold(text)
    .split(/[^a-z0-9]+/u)
    .filter((word) => word.length > 0);
  return words.length > 1 && words.some((word) => NEGATION_WORDS.has(word));
};

/** Separators a model joins several countries with in one string. A word
 *  separator needs a space on each side: `AND` alone is Andorra's code. The
 *  pattern carries no surrounding whitespace runs, which would backtrack;
 *  each part is trimmed after the split. */
const COUNTRY_LIST_SEPARATOR_RE = /[,;/&+|]|\s(?:and|und)\s/iu;

/**
 * Several spellings in one input, each read on its own. Every part has to
 * name a country for the input to count as a list; otherwise it is one
 * spelling this reader does not know.
 */
const readSeveral = (
  parts: readonly unknown[],
  spelling: CountrySpelling | undefined,
): SpellingReading => {
  const values: CountryValue[] = [];
  for (const part of parts) {
    if (typeof part !== "string" || part.trim().length === 0) {
      return NO_READING;
    }
    const collapsed = part.trim().replaceAll(/\s+/gu, " ");
    if (negates(collapsed)) {
      return NEGATED;
    }
    const read = readSpelling(collapsed, spelling);
    if (read.type !== "country") {
      return NO_READING;
    }
    values.push(read.value);
  }
  const distinct = [...new Set(values.map((value) => value.alpha3))];
  const [first] = values;
  if (first === undefined) {
    return NO_READING;
  }
  return distinct.length === 1
    ? { type: "country", value: first }
    : { type: "several", alpha3: distinct };
};

/**
 * What a present input names, with the spelling an ask quotes back; null for
 * a JSON type no spelling of a country takes.
 */
const readInput = (
  input: unknown,
  spelling: CountrySpelling | undefined,
): { reading: SpellingReading; shown: string } | null => {
  if (Array.isArray(input)) {
    // A list where the field holds one value: one item is that value.
    return {
      reading: readSeveral(input, spelling),
      shown: JSON.stringify(input),
    };
  }
  if (typeof input !== "string") {
    return null;
  }
  const shown = input.trim().replaceAll(/\s+/gu, " ");
  if (negates(shown)) {
    return { reading: NEGATED, shown };
  }
  const bySpelling = readSpelling(shown, spelling);
  if (bySpelling.type !== "none") {
    return { reading: bySpelling, shown };
  }
  const byLocaleTag = readLocaleTag(shown);
  if (byLocaleTag.type !== "none") {
    return { reading: byLocaleTag, shown };
  }
  const parts = shown.split(COUNTRY_LIST_SEPARATOR_RE);
  return {
    reading: parts.length > 1 ? readSeveral(parts, spelling) : NO_READING,
    shown,
  };
};

/**
 * Read a country an agent spelled its own way.
 *
 * An absent value asks rather than defaulting: a corpus country decides which
 * body of law is searched, and picking one on the model's behalf answers a
 * question about Czech law with Slovak decisions. Several countries in one
 * input ask for the same reason: the field takes one, and searching the first
 * would answer for the other in silence.
 */
export const normalizeCountry = (
  input: unknown,
  options: CountryOptions = {},
): Normalized<CountryValue> => {
  const absent =
    input === undefined ||
    input === null ||
    (typeof input === "string" && input.trim().length === 0);
  if (absent) {
    return askForFix({
      input,
      expected: expectedWith(options),
      hint: `${target(options)} is required. ${spellingHint(options)}`,
      reason: AGENT_INPUT_REFUSAL_REASON.missing,
    });
  }

  const read = readInput(input, options.spelling);
  if (read === null) {
    return askForFix({
      input,
      expected: expectedWith(options),
      hint: spellingHint(options),
      reason: AGENT_INPUT_REFUSAL_REASON.wrongType,
    });
  }
  const { reading, shown } = read;
  switch (reading.type) {
    case "country":
      return readValueAs(
        input,
        reading.value,
        canonicalSpelling(reading.value, options),
      );
    case "several":
      return askForFix({
        input,
        expected: expectedWith(options),
        hint:
          `"${shown}" names more than one country here: ` +
          `${reading.alpha3.join(" or ")}. Set ${target(options)} to one of ` +
          `them per call.${admittedSentence(options.admitted)}`,
        reason: AGENT_INPUT_REFUSAL_REASON.ambiguous,
      });
    case "negated":
      return askForFix({
        input,
        expected: expectedWith(options),
        hint: `"${shown}" leaves a country out; ${target(options)} takes the country to read, one per call.${admittedSentence(options.admitted)}`,
        reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
      });
    case "none":
      return askForFix({
        input,
        expected: expectedWith(options),
        hint: spellingHint(options),
        reason: AGENT_INPUT_REFUSAL_REASON.unrecognized,
      });
    default:
      reading satisfies never;
      return panic("Unhandled country reading");
  }
};
