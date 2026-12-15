#!/usr/bin/env bun
/**
 * Quality lint for locale files, beyond i18n-check's structural checks.
 * For every translated string it verifies the checks below; an untranslated
 * value (which i18n-check already tracks) and the en source get the plural
 * category check only, plus terminology for en:
 *
 *  - placeholder parity: the {var} set matches the en source (no dropped,
 *    renamed, or extra interpolation variables) — a silent runtime bug the
 *    type system cannot catch, since only the en source is typed.
 *  - ICU validity: the value parses as ICU MessageFormat (catches broken
 *    plural/select syntax and apostrophe/brace-escaping mistakes).
 *  - plural categories: each plural argument carries every CLDR plural
 *    category the target locale needs (e.g. Polish few/many, Arabic's six)
 *    and no branch the locale never selects (e.g. German `few`).
 *  - terminology: per-locale renderings marked `forbidden` in glossary.json
 *    do not appear (keeps canonical terms consistent across the product).
 *  - typography: no em dash, the catalogue half of the `no-em-dash-copy`
 *    oxlint rule (oxlint does not parse JSON).
 *  - bare errors: no en message says only that something failed ("Error",
 *    "Something went wrong") without telling the person what to do next.
 *    Never grandfathered.
 *
 * Existing debt is grandfathered in i18n-lint-baseline.json so the gate
 * catches only NEW regressions. Burn the baseline down over time.
 *
 * Usage: i18n-lint <langs-dir> [--write-baseline]
 *        i18n-lint --fix <catalog-file>...
 *
 * --write-baseline  Regenerate i18n-lint-baseline.json from the current
 *                   state, grandfathering today's violations.
 */
import { parse, TYPE } from "@formatjs/icu-messageformat-parser";
import type {
  LiteralElement,
  MessageFormatElement,
} from "@formatjs/icu-messageformat-parser";
import { panic } from "better-result";
import path from "node:path";

import { repoRelativePath } from "@stll/portable-path";
import { normalizeUnicode } from "@stll/text-normalize";

import { parseGlossary } from "./glossary-gen";
import type { Glossary, Term } from "./glossary-gen";
import {
  isStellaPrepositionLocale,
  stellaPrepositionCatalogLocale,
} from "./i18n-catalog-paths";
import type { StellaPrepositionLocale } from "./i18n-catalog-paths";
import { isPlainRecord, parseNestedMessages } from "./i18n-check";
import type { NestedMessages } from "./i18n-check";

const flatten = (
  obj: NestedMessages,
  prefix = "",
  out = new Map<string, string>(),
): Map<string, string> => {
  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") {
      out.set(fullKey, value);
    } else {
      flatten(value, fullKey, out);
    }
  }
  return out;
};

// Parsing ICU is the hot path (each en source is checked against every locale,
// and each value against several checks), so memoize: every unique string is
// parsed at most once. A parse failure is cached as the Error it threw.
const parseCache = new Map<string, MessageFormatElement[] | Error>();
const cachedParse = (value: string): MessageFormatElement[] | Error => {
  const cached = parseCache.get(value);
  if (cached !== undefined) {
    return cached;
  }
  let result: MessageFormatElement[] | Error;
  try {
    result = parse(value);
  } catch (error) {
    result = error instanceof Error ? error : new Error(String(error));
  }
  parseCache.set(value, result);
  return result;
};

const safeParse = (value: string): MessageFormatElement[] | null => {
  const result = cachedParse(value);
  return Array.isArray(result) ? result : null;
};

const collectArgNames = (
  elements: MessageFormatElement[],
  names: Set<string>,
): void => {
  for (const element of elements) {
    switch (element.type) {
      case TYPE.argument:
      case TYPE.number:
      case TYPE.date:
      case TYPE.time:
        names.add(element.value);
        break;
      case TYPE.select:
      case TYPE.plural:
        names.add(element.value);
        for (const option of Object.values(element.options)) {
          collectArgNames(option.value, names);
        }
        break;
      case TYPE.tag:
        // Rich-text tags (t.rich) are placeholders too: a dropped or renamed
        // tag breaks rendering, so track the tag name, not just its children.
        names.add(`<${element.value}>`);
        collectArgNames(element.children, names);
        break;
      case TYPE.literal:
      case TYPE.pound:
        break;
      default: {
        element satisfies never;
        return panic(`Unhandled element: ${String(element)}`);
      }
    }
  }
};

/** The interpolation variables and rich-text tags a message carries; empty when it does not parse. */
export const findArgumentNames = (value: string): string[] => {
  const ast = safeParse(value);
  if (!ast) {
    return [];
  }
  const names = new Set<string>();
  collectArgNames(ast, names);
  return [...names];
};

/**
 * Interpolation variables present in the source but missing from the target,
 * or present in the target but absent from the source. Returns null when both
 * sides parse and their variable sets match (ICU errors are reported by
 * findIcuError, so unparseable input is skipped here).
 */
export const findPlaceholderMismatch = (
  source: string,
  target: string,
): { missing: string[]; extra: string[] } | null => {
  const sourceAst = safeParse(source);
  const targetAst = safeParse(target);
  if (!sourceAst || !targetAst) {
    return null;
  }

  const sourceNames = new Set<string>();
  const targetNames = new Set<string>();
  collectArgNames(sourceAst, sourceNames);
  collectArgNames(targetAst, targetNames);

  const missing = [...sourceNames].filter((name) => !targetNames.has(name));
  const extra = [...targetNames].filter((name) => !sourceNames.has(name));
  if (missing.length === 0 && extra.length === 0) {
    return null;
  }
  return { missing, extra };
};

/** ICU parse error message, or null when the value is valid ICU MessageFormat. */
/**
 * An argument that names a storage handle (`blockId`, `paraId`, `commentIds`)
 * rather than something the reader knows. A user-facing string that
 * interpolates one shows a raw id ("Replace 707C9911"): say what the thing is
 * or what changes instead, and pass that.
 */
const INTERNAL_ID_ARGUMENT = /(?:Id|ID|Ids|IDs)$/u;

/** The internal-identifier arguments a message interpolates; empty when none. */
export const findInternalIdArguments = (value: string): string[] => {
  const ast = safeParse(value);
  if (ast === null) {
    return [];
  }
  const names = new Set<string>();
  collectArgNames(ast, names);
  return [...names]
    .filter((name) => INTERNAL_ID_ARGUMENT.test(name))
    .toSorted();
};

export const findIcuError = (value: string): string | null => {
  const result = cachedParse(value);
  return result instanceof Error ? result.message : null;
};

// CLDR lists a `many` cardinal that never triggers for the integer counts UI
// strings show: it is fractional-only in cs/sk/lt (e.g. 1.5) and
// exact-millions-only in es/fr/it/pt-BR (1 000 000). The `other` branch covers the
// realistic range and translators are told to omit it, so don't require it.
const OMITTED_CARDINAL_PLURALS: Record<string, Set<string>> = {
  cs: new Set(["many"]),
  sk: new Set(["many"]),
  lt: new Set(["many"]),
  es: new Set(["many"]),
  fr: new Set(["many"]),
  it: new Set(["many"]),
  "pt-BR": new Set(["many"]),
};

// Resolving Intl.PluralRules is comparatively expensive and the same locale
// recurs across thousands of keys, so memoize the category list per locale+type.
const pluralCategoryCache = new Map<string, readonly string[]>();
const pluralCategories = (
  locale: string,
  type: "cardinal" | "ordinal",
): readonly string[] => {
  const cacheKey = `${locale}:${type}`;
  const cached = pluralCategoryCache.get(cacheKey);
  if (cached) {
    return cached;
  }
  // An unsupported or malformed locale code makes Intl.PluralRules throw a
  // RangeError; degrade to "no required categories" so one stray/invalid file
  // can't crash the whole lint run (boundary call into a runtime built-in).
  let categories: readonly string[];
  try {
    categories = new Intl.PluralRules(locale, {
      type,
    }).resolvedOptions().pluralCategories;
  } catch {
    categories = [];
  }
  pluralCategoryCache.set(cacheKey, categories);
  return categories;
};

type PluralCategoryIssues = { missing: string[]; unusable: string[] };

/**
 * Each plural argument's branches against the categories CLDR gives the
 * locale, reported as `arg#category`: `missing` names a category the locale
 * selects but the value omits, `unusable` a branch the locale never selects,
 * so its text can never show. Exact selectors (`=0`, `=1`) count toward
 * neither, and a fractional- or millions-only category (cs/sk `many`) is
 * optional: allowed, never required.
 */
const findPluralCategoryIssues = (
  value: string,
  locale: string,
): PluralCategoryIssues => {
  const issues: PluralCategoryIssues = { missing: [], unusable: [] };
  const ast = safeParse(value);
  if (!ast) {
    return issues;
  }

  const omitted = Object.hasOwn(OMITTED_CARDINAL_PLURALS, locale)
    ? OMITTED_CARDINAL_PLURALS[locale]
    : undefined;
  const categories = {
    cardinal: pluralCategories(locale, "cardinal"),
    ordinal: pluralCategories(locale, "ordinal"),
  };

  const walk = (elements: MessageFormatElement[]): void => {
    for (const element of elements) {
      if (element.type === TYPE.plural) {
        const type = element.pluralType ?? "cardinal";
        const selectable = categories[type];
        const present = Object.keys(element.options).filter(
          (key) => !key.startsWith("="),
        );
        for (const category of selectable) {
          const optional = type === "cardinal" && omitted?.has(category);
          if (!optional && !present.includes(category)) {
            issues.missing.push(`${element.value}#${category}`);
          }
        }
        // A locale Intl cannot resolve has no known categories: say nothing
        // rather than call every branch unusable.
        for (const category of selectable.length > 0 ? present : []) {
          if (!selectable.includes(category)) {
            issues.unusable.push(`${element.value}#${category}`);
          }
        }
      }
      if (element.type === TYPE.plural || element.type === TYPE.select) {
        for (const option of Object.values(element.options)) {
          walk(option.value);
        }
      }
      if (element.type === TYPE.tag) {
        walk(element.children);
      }
    }
  };
  walk(ast);
  return issues;
};

/** Plural categories the locale selects but the value omits (see
 * {@link findPluralCategoryIssues}). */
export const findMissingPluralCategories = (
  value: string,
  locale: string,
): string[] => findPluralCategoryIssues(value, locale).missing;

/** Plural branches the locale never selects (see
 * {@link findPluralCategoryIssues}). */
export const findUnusablePluralCategories = (
  value: string,
  locale: string,
): string[] => findPluralCategoryIssues(value, locale).unusable;

/** Whether a value's plural branches differ from the locale's categories. */
const hasPluralCategoryIssue = (value: string, locale: string) => {
  const { missing, unusable } = findPluralCategoryIssues(value, locale);
  return missing.length > 0 || unusable.length > 0;
};

/** Whether a plural's branches reference its count (via `#` or `{arg}`). */
const pluralShowsCount = (
  options: Record<string, { value: MessageFormatElement[] }>,
  argName: string,
): boolean => {
  let shows = false;
  const scan = (elements: MessageFormatElement[], direct: boolean): void => {
    if (shows) {
      return;
    }
    for (const element of elements) {
      // `#` binds to the nearest enclosing plural, so it only proves the outer
      // count is shown when found directly. Resetting `direct` for a nested
      // select too is safe: @formatjs parses `#` inside a select as a literal,
      // never a pound, so it is not counted there regardless.
      if (direct && element.type === TYPE.pound) {
        shows = true;
      }
      // The count can be shown formatted (`{count, number}` → TYPE.number, and
      // likewise date/time), not only as a bare `{count}` argument.
      if (
        (element.type === TYPE.argument ||
          element.type === TYPE.number ||
          element.type === TYPE.date ||
          element.type === TYPE.time) &&
        element.value === argName
      ) {
        shows = true;
      }
      if (element.type === TYPE.plural || element.type === TYPE.select) {
        for (const option of Object.values(element.options)) {
          scan(option.value, false);
        }
      }
      if (element.type === TYPE.tag) {
        scan(element.children, direct);
      }
    }
  };
  for (const option of Object.values(options)) {
    scan(option.value, true);
  }
  return shows;
};

/** Map each plural argument to whether any of its branches shows the count. */
const collectPluralCounts = (
  elements: MessageFormatElement[],
  counts: Map<string, boolean>,
): void => {
  for (const element of elements) {
    if (element.type === TYPE.plural) {
      counts.set(
        element.value,
        (counts.get(element.value) ?? false) ||
          pluralShowsCount(element.options, element.value),
      );
    }
    if (element.type === TYPE.plural || element.type === TYPE.select) {
      for (const option of Object.values(element.options)) {
        collectPluralCounts(option.value, counts);
      }
    }
    if (element.type === TYPE.tag) {
      collectPluralCounts(element.children, counts);
    }
  }
};

/**
 * Source plural arguments the target no longer pluralizes with a visible count:
 * the plural node is gone (flattened to plain interpolation) or it kept the
 * selector but dropped the count (`#`/`{arg}`) from every branch. Placeholder
 * parity and the category check miss both, so the count silently disappears. A
 * single branch may still omit the count as long as another branch shows it.
 */
export const findDroppedPlurals = (
  source: string,
  target: string,
): string[] => {
  const sourceAst = safeParse(source);
  const targetAst = safeParse(target);
  if (!sourceAst || !targetAst) {
    return [];
  }
  const sourceCounts = new Map<string, boolean>();
  const targetCounts = new Map<string, boolean>();
  collectPluralCounts(sourceAst, sourceCounts);
  collectPluralCounts(targetAst, targetCounts);
  const dropped: string[] = [];
  for (const [arg, sourceShows] of sourceCounts) {
    if (
      !targetCounts.has(arg) ||
      (sourceShows && targetCounts.get(arg) === false)
    ) {
      dropped.push(arg);
    }
  }
  return dropped;
};

/** Exact plural selectors (`=0`, `=1`, …) per plural argument. */
const collectExactSelectors = (
  elements: MessageFormatElement[],
  byArg: Map<string, Set<string>>,
): void => {
  for (const element of elements) {
    if (element.type === TYPE.plural) {
      const exact = Object.keys(element.options).filter((key) =>
        key.startsWith("="),
      );
      if (exact.length > 0) {
        const set = byArg.get(element.value) ?? new Set<string>();
        for (const selector of exact) {
          set.add(selector);
        }
        byArg.set(element.value, set);
      }
    }
    if (element.type === TYPE.plural || element.type === TYPE.select) {
      for (const option of Object.values(element.options)) {
        collectExactSelectors(option.value, byArg);
      }
    }
    if (element.type === TYPE.tag) {
      collectExactSelectors(element.children, byArg);
    }
  }
};

/**
 * Exact plural selectors the source defines but the target dropped, reported as
 * `arg=N`. The CLDR-category check ignores exact selectors, so a translation
 * that removes the source's `=0` zero-state branch otherwise passes while count
 * 0 falls through to the generic plural category and renders the wrong copy.
 */
export const findDroppedExactSelectors = (
  source: string,
  target: string,
): string[] => {
  const sourceAst = safeParse(source);
  const targetAst = safeParse(target);
  if (!sourceAst || !targetAst) {
    return [];
  }
  const sourceExact = new Map<string, Set<string>>();
  const targetExact = new Map<string, Set<string>>();
  collectExactSelectors(sourceAst, sourceExact);
  collectExactSelectors(targetAst, targetExact);
  const dropped: string[] = [];
  for (const [arg, selectors] of sourceExact) {
    const present = targetExact.get(arg) ?? new Set<string>();
    for (const selector of selectors) {
      if (!present.has(selector)) {
        dropped.push(`${arg}${selector}`);
      }
    }
  }
  return dropped;
};

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

// A glossary value, rather than a hard-coded catalogue exception: Unicode's
// Extended_Pictographic property covers emoji bases without mistaking ordinary
// symbols from non-Latin writing systems for emoji.
export const EMOJI_GLOSSARY_PATTERN = "\\p{Emoji}";
const EMOJI_PATTERN =
  /(?:\p{Extended_Pictographic}|\p{Emoji_Presentation}|\p{Regional_Indicator}|[0-9#*]\uFE0F?\u20E3)/u;

// Arabic attaches proclitics to the front of a word — conjunctions (و/ف),
// prepositions (ب/ك/ل/س), and the definite article ال — so a forbidden term
// like قضية also surfaces as القضية / وقضية / بالقضية / للقضية. Allow an
// optional proclitic cluster before the term for Arabic; the trailing word
// boundary still guards against substrings, and other scripts are unaffected.
const ARABIC_PROCLITIC_PREFIX = "[وفبكلس]*(?:ال)?";

/** Whole-word, script-aware (Unicode) containment test. */
const wordRegexCache = new Map<string, RegExp>();
const containsWord = (
  haystack: string,
  needle: string,
  locale: string,
): boolean => {
  if (needle === EMOJI_GLOSSARY_PATTERN) {
    return EMOJI_PATTERN.test(haystack);
  }
  const cacheKey = `${locale}:${needle}`;
  let regex = wordRegexCache.get(cacheKey);
  if (!regex) {
    const prefix = locale === "ar" ? ARABIC_PROCLITIC_PREFIX : "";
    // English source triggers also match their regular plural ("matter" →
    // "matters"), so a string about the concept is detected either way. Only the
    // source side is English; target forbidden terms stay exact-word (their own
    // inflected forms are listed explicitly in the glossary).
    const suffix = locale === "en" ? "(?:e?s)?" : "";
    regex = new RegExp(
      `(?<!\\p{L})${prefix}${escapeRegExp(needle)}${suffix}(?!\\p{L})`,
      "iu",
    );
    wordRegexCache.set(cacheKey, regex);
  }
  return regex.test(haystack);
};

const CAPITALIZED_STELLA_PATTERN = /Stella/gu;
const SENTENCE_OPENERS = new Set([
  '"',
  "'",
  "(",
  "[",
  "{",
  "“",
  "”",
  "‘",
  "’",
  "„",
  "«",
  "»",
  "‹",
  "›",
  "¿",
  "¡",
]);
const SENTENCE_ENDINGS = new Set([".", "!", "?", "…", "\n", "\r"]);

const isSentenceStart = (value: string, index: number): boolean => {
  let cursor = index - 1;
  while (cursor >= 0) {
    const character = value[cursor];
    if (
      character === " " ||
      character === "\t" ||
      character === "\u00a0" ||
      (character !== undefined && SENTENCE_OPENERS.has(character))
    ) {
      cursor -= 1;
      continue;
    }
    break;
  }
  if (cursor < 0) {
    return true;
  }
  const previous = value[cursor];
  return previous !== undefined && SENTENCE_ENDINGS.has(previous);
};

// Match the oxlint wordmark rule for locale JSON, which oxlint does not parse.
// Prefix matching also catches declined mid-sentence forms such as `Stellai`.
export const hasInvalidCapitalizedStella = (value: string): boolean => {
  for (const match of value.matchAll(CAPITALIZED_STELLA_PATTERN)) {
    if (!isSentenceStart(value, match.index)) {
      return true;
    }
  }
  return false;
};

// Match the `no-em-dash-copy` oxlint rule for locale JSON: copy breaks a
// sentence with a period, comma, colon or parentheses, in every locale. A
// value that is only the glyph is the empty-cell marker, not punctuation.
export const hasEmDash = (value: string): boolean =>
  value.includes("\u2014") && value !== "\u2014";

export const EM_DASH_GUIDANCE =
  "no em dash: rewrite the break with a period, comma, colon or parentheses";

// Prefer the single Unicode horizontal ellipsis (…) over three ASCII dots (...).
// Extract only literal text from an ICU message so placeholder names (e.g.
// `{dir}` in German) and select branch keys are excluded from prose checks.
function* literalMessageParts(
  elements: readonly MessageFormatElement[],
): Generator<LiteralElement | null> {
  for (const element of elements) {
    if (element.type === TYPE.literal) {
      yield element;
    } else if (element.type === TYPE.tag) {
      yield* literalMessageParts(element.children);
    } else if (element.type === TYPE.plural || element.type === TYPE.select) {
      yield null;
      for (const option of Object.values(element.options)) {
        yield* literalMessageParts(option.value);
        yield null;
      }
    } else {
      yield null;
    }
  }
}

// Keep arguments and alternative branches from making adjacent words look
// like one phrase. Tags are transparent because their children render inline.
const ICU_TEXT_BOUNDARY = "\0";

const literalMessageText = (value: string, boundary = " "): string => {
  const ast = safeParse(value);
  return ast === null
    ? value
    : Array.from(
        literalMessageParts(ast),
        (part) => part?.value ?? boundary,
      ).join("");
};

export const hasAsciiEllipsis = (value: string): boolean =>
  value.includes("...");

export const ASCII_ELLIPSIS_GUIDANCE =
  "use the single-character ellipsis (…) instead of three dots (...)";

// Keep the product name uninflected in inflected locales (cs, sk, pl, hu, et,
// lt, lv): declining a female first name (e.g. cs "do stelly", hu "stellába",
// et "stellasse") sounds overly personal and inconsistent with B2B legal copy.
// Decline an appositive noun in front of it instead (e.g. "do aplikace stella",
// "w aplikacji stella", "a stella alkalmazásba"), and never leave a bare
// ungrammatical preposition/verb before nominative "stella" either.
const INFLECTED_STELLA_LOCALES = new Set([
  "cs",
  "sk",
  "pl",
  "hu",
  "et",
  "lt",
  "lv",
]);
const INFLECTED_STELLA_PATTERN =
  /(?<!\p{L})(?:stell(?:y|u|e|ou|i|ę|ą|át|ába|ából|ában|ához|ának|án|ával|asse|ast|as|at|aga|ale|al|alt|ai|os|oje|ā)|stella-(?:st|sse|s|ga|le|l|lt))(?!\p{L})/iu;

const BARE_STELLA_VERB_PATTERN =
  /(?<!\p{L})(?:otevřít|otevřete|otvoriť|otvorte|připojit|připojte|pripojiť|pripojte)\s+stella(?!\p{L}|\s+(?:desktop|web|CLI|MCP|Style|AI|Legal|Editor)\b)/iu;

type Case = "accusative" | "dative" | "genitive" | "instrumental" | "locative";
type Product = "app" | "ai" | "style";

const STELLA_PREPOSITIONS = {
  cs: {
    v: "locative",
    ve: "locative",
    z: "genitive",
    ze: "genitive",
    do: "genitive",
    od: "genitive",
    k: "dative",
    ke: "dative",
    o: null,
    na: null,
    po: null,
    při: "locative",
    s: "instrumental",
    u: "genitive",
    za: null,
    bez: "genitive",
    pro: "accusative",
    přes: "accusative",
    mimo: "accusative",
    kromě: "genitive",
  },
  sk: {
    v: "locative",
    vo: "locative",
    z: "genitive",
    zo: "genitive",
    do: "genitive",
    od: "genitive",
    k: "dative",
    ku: "dative",
    o: null,
    na: null,
    po: null,
    pri: "locative",
    s: "instrumental",
    so: "instrumental",
    u: "genitive",
    za: null,
    bez: "genitive",
    pre: "accusative",
    cez: "accusative",
    mimo: "genitive",
    okrem: "genitive",
  },
} as const satisfies Record<
  StellaPrepositionLocale,
  Record<string, Case | null>
>;

const STELLA_NOUNS = {
  cs: {
    app: {
      genitive: "aplikace",
      dative: "aplikaci",
      accusative: "aplikaci",
      locative: "aplikaci",
      instrumental: "aplikací",
    },
    ai: {
      genitive: "služby",
      dative: "službě",
      accusative: "službu",
      locative: "službě",
      instrumental: "službou",
    },
    style: {
      genitive: "stylu",
      dative: "stylu",
      accusative: "styl",
      locative: "stylu",
      instrumental: "stylem",
    },
  },
  sk: {
    app: {
      genitive: "aplikácie",
      dative: "aplikácii",
      accusative: "aplikáciu",
      locative: "aplikácii",
      instrumental: "aplikáciou",
    },
    ai: {
      genitive: "služby",
      dative: "službe",
      accusative: "službu",
      locative: "službe",
      instrumental: "službou",
    },
    style: {
      genitive: "štýlu",
      dative: "štýlu",
      accusative: "štýl",
      locative: "štýle",
      instrumental: "štýlom",
    },
  },
} as const satisfies Record<
  StellaPrepositionLocale,
  Record<Product, Record<Case, string>>
>;

type VocalizedPreposition = "v" | "z" | "k" | "s";
const STELLA_PREPOSITION_FORMS = {
  cs: {
    app: { v: "v", z: "z", k: "k", s: "s" },
    ai: { v: "ve", z: "ze", k: "ke", s: "se" },
    style: { v: "ve", z: "ze", k: "ke", s: "se" },
  },
  sk: {
    app: { v: "v", z: "z", k: "k", s: "s" },
    ai: { v: "v", z: "zo", k: "k", s: "so" },
    style: { v: "v", z: "zo", k: "k", s: "so" },
  },
} as const satisfies Record<
  StellaPrepositionLocale,
  Record<Product, Record<VocalizedPreposition, string>>
>;

const vocalizedPreposition = (
  preposition: string,
  locale: StellaPrepositionLocale,
  product: Product,
) => {
  const base = preposition.replace(/^(?:ve|vo|ze|zo|ke|ku|so)$/u, (form) =>
    form.charAt(0),
  );
  switch (base) {
    case "v":
    case "z":
    case "k":
    case "s":
      return STELLA_PREPOSITION_FORMS[locale][product][base];
    default:
      return preposition;
  }
};

const stellaPrepositionRule = (
  prepositions: Readonly<Record<string, Case | null>>,
) => {
  const pattern = String.raw`(?<!\p{L})(${Object.keys(prepositions).join("|")})\s+(stella)(?!\p{L})(?=(?:\s+(AI|Style)(?!\p{L}))?)`;
  return {
    caseOf: (preposition: string) => prepositions[preposition],
    pattern: new RegExp(pattern, "iu"),
    fixPattern: new RegExp(pattern, "giu"),
  };
};

const STELLA_PREPOSITION_RULES = {
  cs: stellaPrepositionRule(STELLA_PREPOSITIONS.cs),
  sk: stellaPrepositionRule(STELLA_PREPOSITIONS.sk),
} satisfies Record<
  StellaPrepositionLocale,
  ReturnType<typeof stellaPrepositionRule>
>;

export const hasInflectedStella = (value: string, locale: string): boolean =>
  INFLECTED_STELLA_LOCALES.has(locale) && INFLECTED_STELLA_PATTERN.test(value);

export const hasBareUngrammaticalStella = (
  value: string,
  locale: string,
): boolean => {
  if (!isStellaPrepositionLocale(locale)) {
    return false;
  }
  const text = literalMessageText(value, ICU_TEXT_BOUNDARY);
  return (
    STELLA_PREPOSITION_RULES[locale].pattern.test(text) ||
    BARE_STELLA_VERB_PATTERN.test(text)
  );
};

export const fixStellaPrepositions = (value: string, locale: string) => {
  const needsReview: string[] = [];
  if (!isStellaPrepositionLocale(locale)) {
    return { value, needsReview };
  }
  const rule = STELLA_PREPOSITION_RULES[locale];
  if (!rule.pattern.test(literalMessageText(value, ICU_TEXT_BOUNDARY))) {
    return { value, needsReview };
  }
  if (safeParse(value) === null) {
    // The ICU lint diagnoses malformed messages. Source offsets are unsafe here.
    return { value, needsReview };
  }

  let literalText = "";
  const spans: { start: number; end: number; sourceStart: number }[] = [];
  for (const part of literalMessageParts(
    parse(value, { captureLocation: true }),
  )) {
    if (part === null) {
      literalText += ICU_TEXT_BOUNDARY;
      continue;
    }
    const location = part.location ?? panic("Missing ICU literal location");
    const start = literalText.length;
    literalText += value.slice(location.start.offset, location.end.offset);
    spans.push({
      start,
      end: literalText.length,
      sourceStart: location.start.offset,
    });
  }

  const sourceOffset = (start: number, length: number) => {
    const span = spans.find(
      (part) => part.start <= start && start + length <= part.end,
    );
    return span === undefined
      ? undefined
      : span.sourceStart + start - span.start;
  };
  const edits: { start: number; length: number; text: string }[] = [];
  for (const match of literalText.matchAll(rule.fixPattern)) {
    const [phrase, preposition, brand, suffix] = match;
    if (preposition === undefined || brand === undefined) {
      return panic("Missing stella preposition or brand capture");
    }
    const lower = preposition.toLowerCase();
    const base = normalizeUnicode(lower, "NFKC");
    const grammaticalCase = rule.caseOf(base);
    if (grammaticalCase === undefined) {
      return panic(`Missing stella preposition for ${locale}: ${preposition}`);
    }
    const prepOffset = sourceOffset(match.index, preposition.length);
    const brandOffset = sourceOffset(
      match.index + phrase.length - brand.length,
      brand.length,
    );
    if (
      grammaticalCase === null ||
      prepOffset === undefined ||
      (brand !== "stella" && brandOffset === undefined)
    ) {
      needsReview.push(phrase);
      continue;
    }

    const namedProduct = suffix?.toLowerCase();
    const product =
      namedProduct === "ai" || namedProduct === "style" ? namedProduct : "app";
    let cased = vocalizedPreposition(base, locale, product);
    if (preposition !== lower) {
      cased =
        preposition.length > 1 && preposition === preposition.toUpperCase()
          ? cased.toUpperCase()
          : cased.charAt(0).toUpperCase() + cased.slice(1);
    }
    edits.push({
      start: prepOffset,
      length: preposition.length,
      text: `${cased} ${STELLA_NOUNS[locale][product][grammaticalCase]}`,
    });
    if (brand !== "stella" && brandOffset !== undefined) {
      edits.push({ start: brandOffset, length: brand.length, text: "stella" });
    }
  }

  // Apply source spans backwards so earlier offsets remain valid.
  let fixed = value;
  for (const { start, length, text } of edits.toSorted(
    (a, b) => b.start - a.start,
  )) {
    fixed = fixed.slice(0, start) + text + fixed.slice(start + length);
  }
  return { value: fixed, needsReview };
};

export const INFLECTED_STELLA_GUIDANCE =
  "keep stella uninflected; decline a noun in front of it (e.g. cs 'do aplikace stella', pl 'w aplikacji stella', hu 'a stella alkalmazásba', et 'rakenduses stella')";

// Avoid anthropomorphic 1st-person UI voice ("I am preparing/loading/working…"):
// stella is a legal tool, not a persona. Prefer impersonal or verbal-noun forms.
const FIRST_PERSON_APP_VOICE_PATTERNS = new Map<string, RegExp>([
  [
    "cs",
    /(?<!\p{L})(?:připravuji|načítám|hledám|pracuji|zpracovávám|odesílám|ukládám|stahuji|kontroluji|analyzuji|vytvářím|ověřuji)(?!\p{L})/iu,
  ],
  [
    "sk",
    /(?<!\p{L})(?:pripravujem|načítavam|hľadám|pracujem|spracúvam|odosielam|ukladám|sťahujem|kontrolujem|analyzujem|vytváram|overujem)(?!\p{L})/iu,
  ],
  [
    "de",
    /(?<!\p{L})ich\s+(?:bereite|lade|suche|arbeite|prüfe|erstelle|speichere)(?!\p{L})/iu,
  ],
]);

export const hasFirstPersonAppVoice = (
  value: string,
  locale: string,
): boolean =>
  FIRST_PERSON_APP_VOICE_PATTERNS.get(locale)?.test(
    literalMessageText(value),
  ) ?? false;

export const FIRST_PERSON_APP_VOICE_GUIDANCE =
  "avoid 1st-person app voice (e.g. cs 'Analyzuji…', sk 'Pracujem…'); use impersonal forms ('Analyzuje se…', 'Probíhá…') so the app does not speak as a persona";

// Enforce the established T-V register per locale (de Sie, cs/sk vykání,
// et Teie, hu Ön, es tú) on unambiguous pronouns so informal/formal drift does not creep in.
const REGISTER_DRIFT_PATTERNS = new Map<string, RegExp>([
  [
    "de",
    /(?<!\p{L})(?:du|dich|dir|dein|deine|deinem|deinen|deiner|deines)(?!\p{L})/iu,
  ],
  ["cs", /(?<!\p{L})(?:tvůj|tvá|tvé|tvoje|tvého|tvému|tvým|tvých)(?!\p{L})/iu],
  [
    "sk",
    /(?<!\p{L})(?:tvoj|tvoja|tvoje|tvojho|tvojmu|tvojím|tvojich)(?!\p{L})/iu,
  ],
  [
    "et",
    /(?<!\p{L})(?:sina|sinu|sind|sinule|sulle|sinul|sul|sinult|sult|sinuga|sinuta|sinuni|sinuna|sinus|sinust|sinusse|sa|su)(?!\p{L})/iu,
  ],
  ["hu", /(?<!\p{L})(?:tied|neked|téged|veled)(?!\p{L})/iu],
  ["es", /(?<!\p{L})(?:usted|ustedes)(?!\p{L})/iu],
]);

export const hasRegisterDrift = (value: string, locale: string): boolean =>
  REGISTER_DRIFT_PATTERNS.get(locale)?.test(literalMessageText(value)) ?? false;

export const REGISTER_DRIFT_GUIDANCE =
  "keep the locale's established register (de Sie, cs/sk vykání, et Teie, hu Ön, es tú)";

export type ForbiddenRule = {
  concept: string;
  guidance?: string;
  triggers: string[];
  keyTriggers: string[];
  // Substrings that exempt a key from this concept's bans entirely (see
  // glossary `keyExempt`).
  keyExempt: string[];
  byLocale: Record<string, string[]>;
  // Forms banned in every string, with no concept gate (see glossary
  // `forbiddenAlways`).
  byLocaleAlways: Record<string, string[]>;
  // Forms enforced on key-trigger hits, and on the word trigger unless the
  // source matches `sourceExempt`.
  byLocaleOnKey: Record<string, string[]>;
  // Lowercased substrings that suppress word-trigger enforcement of
  // `byLocaleOnKey` (see glossary `sourceExempt`).
  sourceExempt: string[];
};

/**
 * Terminology rules from glossary `forbidden`, each scoped to its concept's
 * English trigger word(s) and/or `keyTriggers`. A forbidden rendering is only
 * flagged when the source string is actually about that concept (or the key
 * path declares it); otherwise a common word (e.g. Estonian "asi") would
 * false-fire on unrelated strings. `forbiddenAlways` opts out of that gate for
 * wording that is wrong in every context.
 */
export const buildForbiddenRules = (glossary: Glossary): ForbiddenRule[] => {
  const rules: ForbiddenRule[] = [];
  for (const term of [
    ...glossary.verbs,
    ...glossary.legalConcepts,
    ...glossary.nouns,
  ]) {
    if (!term.forbidden && !term.forbiddenOnKey && !term.forbiddenAlways) {
      continue;
    }
    const rule: ForbiddenRule = {
      concept: term.id,
      triggers: [term.en],
      keyTriggers: term.keyTriggers ?? [],
      keyExempt: term.keyExempt ?? [],
      byLocale: { ...term.forbidden },
      byLocaleAlways: { ...term.forbiddenAlways },
      byLocaleOnKey: { ...term.forbiddenOnKey },
      sourceExempt: (term.sourceExempt ?? []).map((s) => s.toLowerCase()),
    };
    if (term.guidance) {
      rule.guidance = term.guidance;
    }
    rules.push(rule);
  }
  return rules;
};

type ForbiddenGuidanceOptions = {
  source: string;
  target: string;
  locale: string;
  rules: ForbiddenRule[];
  key?: string;
};

/** Actionable guidance for the forbidden rules matched by a catalogue value. */
export const findForbiddenGuidance = ({
  source,
  target,
  locale,
  rules,
  key,
}: ForbiddenGuidanceOptions): string[] => {
  const guidance = new Set<string>();
  for (const rule of rules) {
    if (
      rule.guidance &&
      findForbiddenTerms({
        source,
        target,
        locale,
        rules: [rule],
        key,
      }).length > 0
    ) {
      guidance.add(rule.guidance);
    }
  }
  return [...guidance];
};

type FindForbiddenTermsOptions = {
  source: string;
  target: string;
  locale: string;
  rules: ForbiddenRule[];
  key?: string | undefined;
};

/**
 * Forbidden renderings present in the target for concepts the source mentions.
 * A rule fires when the English source contains its trigger word, or when the
 * flattened key path contains one of its `keyTriggers` (the latter catches
 * keys whose English wording never names the concept). Pass `key` to enable
 * key-path triggering; omit it for source-only checks. `forbiddenAlways` forms
 * are checked regardless of either trigger.
 */
export const findForbiddenTerms = ({
  source,
  target,
  locale,
  rules,
  key,
}: FindForbiddenTermsOptions): string[] => {
  const hits: string[] = [];
  for (const rule of rules) {
    // An exempt key opts out of every ban this concept carries, including the
    // ungated `byLocaleAlways` ones: the key reproduces another product's
    // vocabulary, where the house rendering would name the wrong thing.
    if (
      key !== undefined &&
      rule.keyExempt.some((exempt) => key.includes(exempt))
    ) {
      continue;
    }
    // `byLocaleAlways` bans skip the concept gate entirely: they cover wording
    // that is wrong wherever it appears, including in a string whose English
    // source has already been reworded away from the concept.
    for (const term of rule.byLocaleAlways[locale] ?? []) {
      if (containsWord(target, term, locale)) {
        hits.push(term);
      }
    }
    const wordFires = rule.triggers.some((trigger) =>
      containsWord(source, trigger, "en"),
    );
    const keyFires =
      key !== undefined &&
      rule.keyTriggers.some((trigger) => key.includes(trigger));
    if (!wordFires && !keyFires) {
      continue;
    }
    // `byLocale` bans apply under either trigger. `byLocaleOnKey` bans (forms
    // too ambiguous to flag unconditionally) apply on a key-trigger hit, or on
    // the word trigger unless the source is exempt (e.g. it also talks about
    // "organizing", so the banned form renders that word, not the concept).
    const lowerSource = source.toLowerCase();
    const onKeyApplies =
      keyFires ||
      !rule.sourceExempt.some((exempt) => lowerSource.includes(exempt));
    const forbidden = [
      ...(rule.byLocale[locale] ?? []),
      ...(onKeyApplies ? (rule.byLocaleOnKey[locale] ?? []) : []),
    ];
    for (const term of forbidden) {
      if (containsWord(target, term, locale)) {
        hits.push(term);
      }
    }
  }
  return hits;
};

type FindMentionedTermsOptions = {
  glossary: Glossary;
  source: string;
  key: string;
};

/** Glossary terms a message is about, by the same triggers the terminology lint uses. */
export const findMentionedTerms = ({
  glossary,
  source,
  key,
}: FindMentionedTermsOptions): Term[] =>
  [...glossary.verbs, ...glossary.legalConcepts, ...glossary.nouns].filter(
    (term) =>
      !(term.keyExempt ?? []).some((exempt) => key.includes(exempt)) &&
      (containsWord(source, term.en, "en") ||
        (term.keyTriggers ?? []).some((trigger) => key.includes(trigger))),
  );

/**
 * Whole messages that say something failed and nothing else. Nobody can act
 * on them, so a failure message says what to do next (try again, reload).
 */
const BARE_ERROR_MESSAGES = new Set([
  "action failed",
  "an error has occurred",
  "an error occurred",
  "an unexpected error occurred",
  "an unknown error occurred",
  "error",
  "error occurred",
  "errors",
  "oops",
  "oops, something went wrong",
  "operation failed",
  "request failed",
  "something went wrong",
  "unexpected error",
  "unknown error",
]);

const TRAILING_ERROR_PUNCTUATION = new Set([".", "!", ":", "\u2026"]);

const stripTrailingErrorPunctuation = (value: string): string => {
  let end = value.length;
  while (end > 0) {
    const character = value.at(end - 1);
    if (!character || !TRAILING_ERROR_PUNCTUATION.has(character)) {
      break;
    }
    end -= 1;
  }
  return value.slice(0, end);
};

const bareErrorForm = (value: string): string => {
  const normalized = normalizeUnicode(value, "NFC")
    .toLowerCase()
    .replaceAll("\u2019", "'")
    .replaceAll(/\s+/gu, " ")
    .trim();
  return stripTrailingErrorPunctuation(normalized).trim();
};

export const isBareErrorMessage = (value: string): boolean =>
  BARE_ERROR_MESSAGES.has(bareErrorForm(value));

/** Keys of the en messages that only say something failed. */
export const findBareErrors = (source: Record<string, string>): string[] =>
  Object.entries(source)
    .filter(([, value]) => isBareErrorMessage(value))
    .map(([key]) => key)
    .toSorted();

// --- baseline ---

export type LintCategory = "placeholder" | "icu" | "plural" | "terminology";

export type BaselineEntry = { source: string; target: string };

// Per category: key -> locale -> the offending (source, target) pair. Tying the
// grandfather to both values means editing either the en source or the
// translation re-checks the string, so further same-category regressions on
// already-grandfathered debt are not silently allowed.
const isBaselineEntry = (value: unknown): value is BaselineEntry =>
  isPlainRecord(value) &&
  typeof value["source"] === "string" &&
  typeof value["target"] === "string";

const isRecordOf =
  <Value>(isValue: (value: unknown) => value is Value) =>
  (value: unknown): value is Record<string, Value> =>
    isPlainRecord(value) && Object.values(value).every(isValue);

const isCategoryBaseline = isRecordOf(isRecordOf(isBaselineEntry));

const isLintBaselinePart = (value: unknown): value is Partial<LintBaseline> =>
  isPlainRecord(value) && Object.values(value).every(isCategoryBaseline);

export type LintBaseline = Record<
  LintCategory,
  Record<string, Record<string, BaselineEntry>>
>;

const CATEGORIES: LintCategory[] = [
  "placeholder",
  "icu",
  "plural",
  "terminology",
];

const emptyBaseline = (): LintBaseline => ({
  placeholder: {},
  icu: {},
  plural: {},
  terminology: {},
});

/**
 * Every lint violation for one locale, keyed by category. A key appears under a
 * category when that translated string violates the corresponding check.
 */
const findViolations = ({
  source,
  target,
  locale,
  rules,
  skipRegisterLocales = new Set(),
}: {
  source: Record<string, string>;
  target: Record<string, string>;
  locale: string;
  rules: ForbiddenRule[];
  skipRegisterLocales?: ReadonlySet<string>;
}): Record<LintCategory, string[]> => {
  const result: Record<LintCategory, string[]> = {
    placeholder: [],
    icu: [],
    plural: [],
    terminology: [],
  };

  for (const [key, sourceValue] of Object.entries(source)) {
    const targetValue = target[key];
    if (targetValue === undefined) {
      continue;
    }
    // For `en`, source and target are the same file, and for other locales an
    // equal value is an untranslated copy (tracked elsewhere). The checks
    // against the source are vacuous for both, but the value still shows in
    // the locale, so its plural branches must fit the locale's categories.
    // `en` also runs the terminology check, so banned wording in the English
    // source itself is caught.
    if (targetValue === sourceValue) {
      if (hasPluralCategoryIssue(targetValue, locale)) {
        result.plural.push(key);
      }
      if (
        locale === "en" &&
        (findForbiddenTerms({
          source: sourceValue,
          target: targetValue,
          locale: "en",
          rules,
          key,
        }).length > 0 ||
          hasInvalidCapitalizedStella(targetValue) ||
          hasEmDash(targetValue) ||
          hasAsciiEllipsis(targetValue))
      ) {
        result.terminology.push(key);
      }
      continue;
    }

    if (findIcuError(targetValue) !== null) {
      result.icu.push(key);
    }
    if (findPlaceholderMismatch(sourceValue, targetValue)) {
      result.placeholder.push(key);
    }
    if (
      hasPluralCategoryIssue(targetValue, locale) ||
      findDroppedPlurals(sourceValue, targetValue).length > 0 ||
      findDroppedExactSelectors(sourceValue, targetValue).length > 0
    ) {
      result.plural.push(key);
    }
    if (
      findForbiddenTerms({
        source: sourceValue,
        target: targetValue,
        locale,
        rules,
        key,
      }).length > 0 ||
      hasInvalidCapitalizedStella(targetValue) ||
      hasEmDash(targetValue) ||
      hasAsciiEllipsis(targetValue) ||
      hasInflectedStella(targetValue, locale) ||
      hasBareUngrammaticalStella(targetValue, locale) ||
      hasFirstPersonAppVoice(targetValue, locale) ||
      (!skipRegisterLocales.has(locale) &&
        hasRegisterDrift(targetValue, locale))
    ) {
      result.terminology.push(key);
    }
  }

  return result;
};

type IsSuppressedOptions = {
  baseline: LintBaseline;
  category: LintCategory;
  key: string;
  locale: string;
  entry: BaselineEntry;
};

/** A violation is suppressed only if the baselined (source, target) still matches. */
export const isSuppressed = ({
  baseline,
  category,
  key,
  locale,
  entry,
}: IsSuppressedOptions): boolean => {
  const stored = baseline[category][key]?.[locale];
  if (stored === undefined) {
    return false;
  }
  return stored.source === entry.source && stored.target === entry.target;
};

// --- CLI ---

const fixStellaCatalogs = async (files: readonly string[]) => {
  const root = process.cwd();
  for (const file of new Set(
    files.map((candidate) => repoRelativePath(root, path.resolve(candidate))),
  )) {
    const locale = stellaPrepositionCatalogLocale(file);
    if (locale === undefined) {
      continue;
    }

    const catalog = parseNestedMessages(await Bun.file(file).text(), file);
    let fixed = 0;
    const fixMessages = (messages: NestedMessages, prefix = "") => {
      for (const [key, value] of Object.entries(messages)) {
        const messageKey = prefix ? `${prefix}.${key}` : key;
        if (typeof value !== "string") {
          fixMessages(value, messageKey);
          continue;
        }

        const result = fixStellaPrepositions(value, locale);
        for (const match of result.needsReview) {
          console.log(
            `${file}: ${messageKey} needs review: ${JSON.stringify(match)}`,
          );
        }
        if (result.value !== value) {
          messages[key] = result.value;
          fixed += 1;
        }
      }
    };
    fixMessages(catalog);
    if (fixed > 0) {
      await Bun.write(file, `${JSON.stringify(catalog, null, 2)}\n`);
      console.log(`${file}: fixed ${fixed} message(s)`);
    }
  }
};

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    if (args[0] === "--fix") {
      await fixStellaCatalogs(args.slice(1));
      process.exit(0);
    }
    const langsDir =
      args.find((a) => !a.startsWith("--")) ??
      panic("Usage: i18n-lint <langs-dir> [--write-baseline]");
    const writeBaseline = args.includes("--write-baseline");
    // Optional shared glossary path, so multiple catalog surfaces (web app,
    // landing) can lint against one TERMINOLOGY-derived glossary. Defaults to
    // the glossary beside the langs dir.
    const glossaryArg = args
      .find((a) => a.startsWith("--glossary="))
      ?.slice("--glossary=".length);
    const glossaryPath = glossaryArg
      ? path.resolve(glossaryArg)
      : path.resolve(langsDir, "..", "glossary.json");

    const readJson = async (filePath: string): Promise<NestedMessages> => {
      const text = await Bun.file(filePath).text();
      return parseNestedMessages(text, filePath);
    };

    const source = Object.fromEntries(
      flatten(await readJson(path.resolve(langsDir, "en.json"))),
    );
    const glossary = parseGlossary(await Bun.file(glossaryPath).text());
    const rules = buildForbiddenRules(glossary);

    const baselinePath = path.resolve(
      langsDir,
      "..",
      "i18n-lint-baseline.json",
    );
    const readBaseline = async (): Promise<LintBaseline> => {
      const file = Bun.file(baselinePath);
      if (!(await file.exists())) {
        return emptyBaseline();
      }
      const parsed: unknown = JSON.parse(await file.text());
      if (!isLintBaselinePart(parsed)) {
        return panic(`${baselinePath} is not an i18n-lint baseline`);
      }
      return { ...emptyBaseline(), ...parsed };
    };
    const baseline = await readBaseline();

    // `en` is processed first so its source-side terminology violations report
    // before the translated locales; findViolations special-cases it.
    const localeFiles = [
      "en.json",
      ...[...new Bun.Glob("*.json").scanSync(langsDir)]
        .filter((file) => file !== "en.json")
        .toSorted(),
    ];

    const next: Record<
      LintCategory,
      Map<string, Map<string, BaselineEntry>>
    > = {
      placeholder: new Map(),
      icu: new Map(),
      plural: new Map(),
      terminology: new Map(),
    };
    let hasIssues = false;

    for (const file of localeFiles) {
      const locale = file.replace(/\.json$/u, "");
      const target =
        locale === "en"
          ? source
          : Object.fromEntries(
              flatten(await readJson(path.resolve(langsDir, file))),
            );
      // apps/landing intentionally uses informal sina for Estonian marketing copy
      // (see apps/landing/src/i18n/TRANSLATION.md), while product apps use formal Teie.
      const resolvedParts = path.resolve(langsDir).split(path.sep);
      const isLandingCatalog = resolvedParts.some(
        (part, idx) => part === "apps" && resolvedParts[idx + 1] === "landing",
      );
      const skipRegisterLocales = isLandingCatalog
        ? new Set(["et"])
        : new Set<string>();
      const violations = findViolations({
        source,
        target,
        locale,
        rules,
        skipRegisterLocales,
      });

      const reported: string[] = [];
      for (const category of CATEGORIES) {
        for (const key of violations[category]) {
          const entry = {
            source: source[key] ?? "",
            target: target[key] ?? "",
          };
          if (writeBaseline) {
            const byLocale =
              next[category].get(key) ?? new Map<string, BaselineEntry>();
            byLocale.set(locale, entry);
            next[category].set(key, byLocale);
          } else if (
            !isSuppressed({
              baseline,
              category,
              key,
              locale,
              entry,
            })
          ) {
            const guidance =
              category === "terminology"
                ? [
                    ...findForbiddenGuidance({
                      source: entry.source,
                      target: entry.target,
                      locale,
                      rules,
                      key,
                    }),
                    ...(hasEmDash(entry.target) ? [EM_DASH_GUIDANCE] : []),
                    ...(hasAsciiEllipsis(entry.target)
                      ? [ASCII_ELLIPSIS_GUIDANCE]
                      : []),
                    ...(hasInflectedStella(entry.target, locale) ||
                    hasBareUngrammaticalStella(entry.target, locale)
                      ? [INFLECTED_STELLA_GUIDANCE]
                      : []),
                    ...(hasFirstPersonAppVoice(entry.target, locale)
                      ? [FIRST_PERSON_APP_VOICE_GUIDANCE]
                      : []),
                    ...(!skipRegisterLocales.has(locale) &&
                    hasRegisterDrift(entry.target, locale)
                      ? [REGISTER_DRIFT_GUIDANCE]
                      : []),
                  ]
                : [];
            const suffix =
              guidance.length > 0 ? ` (${guidance.join("; ")})` : "";
            reported.push(`  ${category}: ${key}${suffix}`);
          }
        }
      }

      if (reported.length > 0) {
        hasIssues = true;
        console.log(`\n${path.resolve(langsDir, file)}:`);
        for (const line of reported.toSorted()) {
          console.log(line);
        }
      }
    }

    // The en source must be valid ICU: a malformed source throws at render for
    // English users. This is a hard invariant, never grandfathered.
    if (!writeBaseline) {
      const sourceErrors = Object.entries(source)
        .filter(([, value]) => findIcuError(value) !== null)
        .map(([key]) => key)
        .toSorted();
      if (sourceErrors.length > 0) {
        hasIssues = true;
        console.log(`\n${path.resolve(langsDir, "en.json")}:`);
        for (const key of sourceErrors) {
          console.log(`  icu (source): ${key}`);
        }
      }

      // A bare failure message is never grandfathered either.
      const bare = findBareErrors(source);
      if (bare.length > 0) {
        hasIssues = true;
        console.log(`\n${path.resolve(langsDir, "en.json")}:`);
        for (const key of bare) {
          console.log(
            `  bare-error (source): ${key} says only that something failed; say what to do next`,
          );
        }
      }
      // Never grandfathered either: a raw id in front of a user is never right.
      const idArguments = Object.entries(source)
        .map(([key, value]) => [key, findInternalIdArguments(value)] as const)
        .filter(([, names]) => names.length > 0)
        .toSorted(([a], [b]) => a.localeCompare(b));
      if (idArguments.length > 0) {
        hasIssues = true;
        console.log(`\n${path.resolve(langsDir, "en.json")}:`);
        for (const [key, names] of idArguments) {
          console.log(
            `  internal id (source): ${key} interpolates ${names.join(", ")}; describe the thing instead`,
          );
        }
      }
    }

    if (writeBaseline) {
      const sortRecord = (
        record: Map<string, Map<string, BaselineEntry>>,
      ): Record<string, Record<string, BaselineEntry>> =>
        Object.fromEntries(
          [...record]
            .toSorted(([a], [b]) => a.localeCompare(b))
            .map(([key, byLocale]) => [
              key,
              Object.fromEntries(
                [...byLocale].toSorted(([a], [b]) => a.localeCompare(b)),
              ),
            ]),
        );
      const serialized: LintBaseline = {
        placeholder: sortRecord(next.placeholder),
        icu: sortRecord(next.icu),
        plural: sortRecord(next.plural),
        terminology: sortRecord(next.terminology),
      };
      await Bun.write(baselinePath, `${JSON.stringify(serialized, null, 2)}\n`);
      const count = CATEGORIES.reduce(
        (sum, category) =>
          sum +
          [...next[category].values()].reduce(
            (n, byLocale) => n + byLocale.size,
            0,
          ),
        0,
      );
      console.log(
        `Wrote ${baselinePath}\n  ${count} grandfathered violations.`,
      );
    } else if (hasIssues) {
      console.log(
        "\nError: new i18n quality violations. Fix them, or grandfather with `i18n-lint <dir> --write-baseline`.",
      );
      process.exit(1);
    } else {
      console.log("No new i18n quality violations.");
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
