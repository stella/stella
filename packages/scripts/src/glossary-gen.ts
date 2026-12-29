#!/usr/bin/env bun
import { panic } from "better-result";
import path from "node:path";

/**
 * Generates the canonical term tables in TERMINOLOGY.md from the
 * machine-readable term base glossary.json (the source of truth).
 * Tables are spliced between `<!-- glossary-gen:<id> start -->` and
 * `<!-- glossary-gen:<id> end -->` markers. Surrounding prose is preserved,
 * and the complete document is formatted. The same glossary.json feeds glossary injection into
 * machine translation and terminology linting downstream.
 *
 * Usage: glossary-gen <i18n-dir> [--check]
 *
 * --check  Verify the on-disk TERMINOLOGY.md matches what would be
 *          generated from glossary.json. Exits non-zero on drift
 *          without writing.
 */
import type { UiLocale } from "@stll/locales";
import { normalizeUnicode } from "@stll/text-normalize";

import { formattedLikeRepository } from "./generated-artifact-format";

const TERMINOLOGY_FILE = "TERMINOLOGY.md";
export const CI_MARKDOWN_READER_INPUTS = [path.join("**", TERMINOLOGY_FILE)];

// All 13 non-English locales.
export type Locale = Exclude<UiLocale, "en">;

const LOCALE_VALUES = [
  "ar",
  "cs",
  "sk",
  "pl",
  "de",
  "et",
  "hu",
  "lt",
  "lv",
  "es",
  "fr",
  "it",
  "pt-BR",
] as const satisfies readonly Locale[];

type MissingLocale = Exclude<Locale, (typeof LOCALE_VALUES)[number]>;

true satisfies MissingLocale extends never ? true : never;

export const LOCALES = LOCALE_VALUES;

const LOCALE_SET: ReadonlySet<string> = new Set(LOCALES);

// Column groupings keep each Markdown table narrow enough to read.
type LocaleGroup = "slavic-baltic" | "romance" | "arabic";

const LOCALE_GROUP = {
  ar: "arabic",
  cs: "slavic-baltic",
  sk: "slavic-baltic",
  pl: "slavic-baltic",
  de: "slavic-baltic",
  et: "slavic-baltic",
  hu: "slavic-baltic",
  lt: "slavic-baltic",
  lv: "slavic-baltic",
  es: "romance",
  fr: "romance",
  it: "romance",
  "pt-BR": "romance",
} as const satisfies Record<Locale, LocaleGroup>;

const GROUP_SLAVIC_BALTIC = LOCALES.filter(
  (locale) => LOCALE_GROUP[locale] === "slavic-baltic",
);
const GROUP_ROMANCE = LOCALES.filter(
  (locale) => LOCALE_GROUP[locale] === "romance",
);
// Arabic is rendered in its own table: it is RTL and a different script.
const GROUP_ARABIC = LOCALES.filter(
  (locale) => LOCALE_GROUP[locale] === "arabic",
);

const LOCALE_LABEL: Record<Locale, string> = {
  ar: "Arabic",
  cs: "Czech",
  sk: "Slovak",
  pl: "Polish",
  de: "German",
  et: "Estonian",
  hu: "Hungarian",
  lt: "Lithuanian",
  lv: "Latvian",
  es: "Spanish",
  fr: "French",
  it: "Italian",
  "pt-BR": "Brazilian Portuguese",
};

export type Term = {
  id: string;
  en: string;
  note?: string;
  // Actionable copy guidance printed when this term's ban fires. Keep the
  // policy beside its glossary rule rather than duplicating it in the linter.
  guidance?: string;
  // Renderings banned wherever the concept is mentioned (English source
  // contains the trigger word, or a key matches `keyTriggers`).
  forbidden?: Record<string, string[]>;
  // Renderings banned in every string, with no concept gate. Reserve this for
  // wording that is wrong wherever it appears — internal jargon that leaked
  // into user-facing copy, say — because a concept-gated ban cannot catch a
  // translation whose English source no longer names the concept.
  forbiddenAlways?: Record<string, string[]>;
  // Renderings banned on `keyTriggers`-matched keys, and on the English word
  // trigger unless the source matches `sourceExempt`. Use for forms too
  // ambiguous to ban unconditionally (e.g. Slavic "organizace"/"organizáciu",
  // which also mean the act of organizing).
  forbiddenOnKey?: Record<string, string[]>;
  // Lowercased substrings; when the English source contains one, the word
  // trigger does NOT enforce `forbiddenOnKey` (the banned form legitimately
  // renders a different English word in the same string, e.g. "organize…team"
  // → a Slavic "organiz-" form translates "organize", not "team"). Key-trigger
  // hits ignore this guard and always enforce.
  sourceExempt?: string[];
  // Substrings matched against the flattened translation key. When a key
  // matches, the terminology lint enforces this concept's bans on that key
  // regardless of whether the English source contains the trigger word, so
  // banned wording is caught even where English never names the concept (e.g.
  // a `*.scopeTeam` label written as "...organisation").
  keyTriggers?: string[];
  // Substrings matched against the flattened translation key. When a key
  // matches, this concept's bans do not apply to it. For keys that echo an
  // outside vocabulary stella does not own — a label naming a field Microsoft
  // Word wrote, say — where the house rendering would misname the thing the
  // user is looking at in the other application.
  keyExempt?: string[];
  translations: Record<Locale, string>;
};

export type PtBrTerm = {
  en: string;
  "pt-BR": string;
  note: string;
};

export type Glossary = {
  verbs: Term[];
  legalConcepts: Term[];
  // UI nouns that exist only to carry terminology rules (e.g. a `forbidden`
  // rendering); not tabulated in TERMINOLOGY.md, consumed by i18n-lint only.
  nouns: Term[];
  ptBR: PtBrTerm[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Shared parser for `forbidden` and `forbiddenOnKey`. "en" is accepted as a
// key (but never in `translations`): it lets a concept ban wording in the
// English source itself. Returns undefined when the field is absent.
const parseForbidden = (
  raw: unknown,
  field: string,
  where: string,
  id: string,
): Record<string, string[]> | undefined => {
  if (raw === undefined) {
    return undefined;
  }
  if (!isRecord(raw)) {
    return panic(
      `${where} (${id}): \`${field}\` must be an object keyed by locale`,
    );
  }
  return Object.fromEntries(
    Object.entries(raw).map(([locale, words]) => {
      if (locale !== "en" && !LOCALE_SET.has(locale)) {
        return panic(
          `${where} (${id}): unknown locale "${locale}" in \`${field}\``,
        );
      }
      if (!Array.isArray(words) || words.some((w) => typeof w !== "string")) {
        return panic(
          `${where} (${id}): \`${field}.${locale}\` must be an array of strings`,
        );
      }
      return [locale, words];
    }),
  );
};

const parseTerm = (value: unknown, where: string): Term => {
  if (!isRecord(value) || typeof value["id"] !== "string") {
    return panic(`${where}: each term needs a string \`id\``);
  }
  const id = value["id"];
  if (typeof value["en"] !== "string") {
    return panic(`${where} (${id}): missing \`en\``);
  }
  const rawTranslations = value["translations"];
  if (!isRecord(rawTranslations)) {
    return panic(`${where} (${id}): missing \`translations\``);
  }

  const translations: Record<string, string> = Object.fromEntries(
    LOCALES.map((locale) => {
      const translated = rawTranslations[locale];
      if (typeof translated !== "string") {
        return panic(`${where} (${id}): missing translation for "${locale}"`);
      }
      return [locale, translated];
    }),
  );
  for (const key of Object.keys(rawTranslations)) {
    if (!LOCALE_SET.has(key)) {
      return panic(`${where} (${id}): unknown locale "${key}" in translations`);
    }
  }

  const term: Term = { id, en: value["en"], translations };
  const note = value["note"];
  if (typeof note === "string") {
    term.note = note;
  }
  const guidance = value["guidance"];
  if (guidance !== undefined && typeof guidance !== "string") {
    return panic(`${where} (${id}): \`guidance\` must be a string`);
  }
  if (guidance) {
    term.guidance = guidance;
  }
  const forbidden = parseForbidden(value["forbidden"], "forbidden", where, id);
  if (forbidden) {
    term.forbidden = forbidden;
  }
  const forbiddenAlways = parseForbidden(
    value["forbiddenAlways"],
    "forbiddenAlways",
    where,
    id,
  );
  if (forbiddenAlways) {
    term.forbiddenAlways = forbiddenAlways;
  }
  const forbiddenOnKey = parseForbidden(
    value["forbiddenOnKey"],
    "forbiddenOnKey",
    where,
    id,
  );
  if (forbiddenOnKey) {
    term.forbiddenOnKey = forbiddenOnKey;
  }
  const keyTriggers = parseStringArray(
    value["keyTriggers"],
    "keyTriggers",
    where,
    id,
  );
  if (keyTriggers) {
    term.keyTriggers = keyTriggers;
  }
  const keyExempt = parseStringArray(
    value["keyExempt"],
    "keyExempt",
    where,
    id,
  );
  if (keyExempt) {
    term.keyExempt = keyExempt;
  }
  const sourceExempt = parseStringArray(
    value["sourceExempt"],
    "sourceExempt",
    where,
    id,
  );
  if (sourceExempt) {
    term.sourceExempt = sourceExempt;
  }
  return term;
};

const parseStringArray = (
  raw: unknown,
  field: string,
  where: string,
  id: string,
): string[] | undefined => {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw) || raw.some((t) => typeof t !== "string")) {
    return panic(`${where} (${id}): \`${field}\` must be an array of strings`);
  }
  return raw;
};

const parsePtBrTerm = (value: unknown): PtBrTerm => {
  if (
    !isRecord(value) ||
    typeof value["en"] !== "string" ||
    typeof value["pt-BR"] !== "string" ||
    typeof value["note"] !== "string"
  ) {
    return panic("ptBR: each entry needs string `en`, `pt-BR`, and `note`");
  }
  return { en: value["en"], "pt-BR": value["pt-BR"], note: value["note"] };
};

export const parseGlossary = (json: string): Glossary => {
  const parsed: unknown = JSON.parse(json);
  if (
    !isRecord(parsed) ||
    !Array.isArray(parsed["verbs"]) ||
    !Array.isArray(parsed["legalConcepts"]) ||
    !Array.isArray(parsed["ptBR"])
  ) {
    return panic("glossary.json must have `verbs`, `legalConcepts`, `ptBR`");
  }

  // `nouns` is optional, but a present-yet-malformed value must fail loudly
  // rather than silently disabling its terminology rules.
  const rawNouns = parsed["nouns"];
  if (rawNouns !== undefined && !Array.isArray(rawNouns)) {
    return panic("glossary.json: `nouns` must be an array when present");
  }

  const glossary = {
    verbs: parsed["verbs"].map((v: unknown) => parseTerm(v, "verbs")),
    legalConcepts: parsed["legalConcepts"].map((v: unknown) =>
      parseTerm(v, "legalConcepts"),
    ),
    nouns: (rawNouns ?? []).map((v: unknown) => parseTerm(v, "nouns")),
    ptBR: parsed["ptBR"].map((v: unknown) => parsePtBrTerm(v)),
  };
  const labels = new Map<string, string>();
  const concepts = new Map<string, string>();
  for (const { id, en } of [
    ...glossary.verbs,
    ...glossary.legalConcepts,
    ...glossary.nouns,
  ]) {
    const label = normalizeUnicode(en.trim(), "NFC").toLowerCase();
    const previous = labels.get(id);
    if (previous !== undefined) {
      return panic(
        `glossary.json: concept "${id}" already has English label "${previous}", found "${en}"`,
      );
    }
    const owner = concepts.get(label);
    if (owner !== undefined) {
      return panic(
        `glossary.json: English label "${en}" belongs to both "${owner}" and "${id}"`,
      );
    }
    labels.set(id, en);
    concepts.set(label, id);
  }
  return glossary;
};

// Code-point padding provides a readable table before the canonical formatter
// resolves display widths, including Arabic combining characters.
const width = (cell: string): number =>
  Array.from(normalizeUnicode(cell, "NFC")).length;

export const renderTable = (headers: string[], rows: string[][]): string => {
  const widths = headers.map((header, col) => {
    let widest = width(header);
    for (const row of rows) {
      widest = Math.max(widest, width(row[col] ?? ""));
    }
    return widest;
  });
  const renderRow = (cells: string[]): string =>
    `| ${cells
      .map((cell, col) => {
        const columnWidth = widths[col] ?? panic("Glossary cell has no header");
        const spaces = columnWidth - width(cell);
        return cell + " ".repeat(spaces);
      })
      .join(" | ")} |`;
  const separator = `| ${widths.map((w) => "-".repeat(w)).join(" | ")} |`;

  return [renderRow(headers), separator, ...rows.map(renderRow)].join("\n");
};

const termTable = (
  terms: Term[],
  firstHeader: string,
  group: Locale[],
): string =>
  renderTable(
    [firstHeader, ...group.map((locale) => LOCALE_LABEL[locale])],
    terms.map((term) => [
      `**${term.en}**`,
      ...group.map((locale) => term.translations[locale]),
    ]),
  );

const buildTables = (glossary: Glossary): Record<string, string> => ({
  "verbs-slavic-baltic": termTable(glossary.verbs, "Verb", GROUP_SLAVIC_BALTIC),
  "verbs-romance": termTable(glossary.verbs, "Verb", GROUP_ROMANCE),
  "legal-slavic-baltic": termTable(
    glossary.legalConcepts,
    "Concept",
    GROUP_SLAVIC_BALTIC,
  ),
  "legal-romance": termTable(glossary.legalConcepts, "Concept", GROUP_ROMANCE),
  "verbs-arabic": termTable(glossary.verbs, "Verb", GROUP_ARABIC),
  "legal-arabic": termTable(glossary.legalConcepts, "Concept", GROUP_ARABIC),
  "ptbr-special": renderTable(
    ["English", "pt-BR", "Notes"],
    glossary.ptBR.map((term) => [term.en, term["pt-BR"], term.note]),
  ),
});

export const generate = (terminology: string, glossary: Glossary): string => {
  let result = terminology;
  for (const [id, table] of Object.entries(buildTables(glossary))) {
    const startTag = `<!-- glossary-gen:${id} start -->`;
    const endTag = `<!-- glossary-gen:${id} end -->`;
    const start = result.indexOf(startTag);
    const end = result.indexOf(endTag);
    if (start === -1 || end === -1 || end < start) {
      return panic(
        `TERMINOLOGY.md is missing the \`${id}\` markers (${startTag} … ${endTag})`,
      );
    }
    // Separate comments and tables before the canonical formatting pass.
    result = `${result.slice(0, start + startTag.length)}\n\n${table}\n\n${result.slice(end)}`;
  }
  return result;
};

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    const i18nDir =
      args.find((a) => !a.startsWith("--")) ??
      panic("Usage: glossary-gen <i18n-dir> [--check]");
    const checkOnly = args.includes("--check");

    const glossaryPath = path.resolve(i18nDir, "glossary.json");
    const terminologyPath = path.resolve(i18nDir, TERMINOLOGY_FILE);

    const glossary = parseGlossary(await Bun.file(glossaryPath).text());
    const existing = await Bun.file(terminologyPath).text();
    const next = await formattedLikeRepository(
      generate(existing, glossary),
      "md",
      path.resolve(import.meta.dirname, "../../.."),
    );

    const termCount = glossary.verbs.length + glossary.legalConcepts.length;

    if (checkOnly) {
      if (existing !== next) {
        panic(
          `Error: ${terminologyPath} is out of sync with glossary.json. Run \`bun run i18n:sync\`.`,
        );
      }
      console.log(`${terminologyPath} is in sync (${termCount} terms)`);
    } else {
      await Bun.write(terminologyPath, next);
      console.log(`Generated ${terminologyPath} (${termCount} terms)`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
