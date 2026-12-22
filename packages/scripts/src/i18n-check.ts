#!/usr/bin/env bun
import { parse, TYPE } from "@formatjs/icu-messageformat-parser";
import type { MessageFormatElement } from "@formatjs/icu-messageformat-parser";
import { panic } from "better-result";
import path from "node:path";
/**
 * Compare locale files against en.json (the source of truth).
 * Reports missing/extra keys, untranslated values (same as en), and
 * feature keys that duplicate a common.* value.
 *
 * Also fails when en.json changed a value after its translations were last
 * accepted (see SourceLock).
 *
 * Usage: i18n-check <langs-dir> [--sync | --write-baseline | --accept <key> ...]
 *                    [--unused-in=<dir> ...]
 *
 * --sync             Fix structural mismatches: add missing keys
 *                    (English fallback) and remove extra keys, in the
 *                    locales and the source lock.
 * --accept <key>...  Record that every locale now translates the current
 *                    English of each key.
 * --write-baseline   Regenerate i18n-check-baseline.json, grandfathering
 *                    the current untranslated/duplicate debt so the gate
 *                    stays green while catching new regressions. Unused
 *                    keys are only ever dropped from it, never added.
 * --unused-in=<dir>  Also report en.json keys no .ts/.tsx file under <dir>
 *                    names (repeatable; see i18n-usage.ts).
 */

import { findUnusedKeys, unusedKeysBaselineAfter } from "./i18n-usage";
import type { SourceFile } from "./i18n-usage";

export type NestedMessages = {
  [key: string]: string | NestedMessages;
};

export const isPlainRecord = (
  value: unknown,
): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isNestedMessages = (value: unknown): value is NestedMessages =>
  isPlainRecord(value) &&
  Object.values(value).every(
    (entry) => typeof entry === "string" || isNestedMessages(entry),
  );

/** A locale file's messages; a file of any other shape stops the run. */
export const parseNestedMessages = (
  text: string,
  source: string,
): NestedMessages => {
  const parsed: unknown = JSON.parse(text);
  return isNestedMessages(parsed)
    ? parsed
    : panic(`${source} is not a nested map of message strings`);
};

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

const flattenKeys = (obj: NestedMessages, prefix = ""): string[] => {
  const keys: string[] = [];

  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;

    if (typeof value === "string") {
      keys.push(fullKey);
    } else {
      for (const item of flattenKeys(value, fullKey)) {
        keys.push(item);
      }
    }
  }

  return keys;
};

const getNestedValue = (
  obj: NestedMessages,
  keyPath: string,
): string | NestedMessages | undefined => {
  const parts = keyPath.split(".");
  let current: string | NestedMessages = obj;

  for (const part of parts) {
    if (typeof current === "string" || !(part in current)) {
      return undefined;
    }
    const next: string | NestedMessages | undefined = current[part];
    if (next === undefined) {
      return undefined;
    }
    current = next;
  }

  return current;
};

const setNestedValue = (
  obj: NestedMessages,
  keyPath: string,
  value: string | NestedMessages,
): NestedMessages => {
  if (!keyPath || keyPath.endsWith(".")) {
    return obj;
  }
  const [part, ...rest] = keyPath.split(".");
  if (part === undefined) {
    return panic("A message path must have a segment");
  }
  if (rest.length === 0) {
    return { ...obj, [part]: value };
  }
  const child = Object.hasOwn(obj, part) ? obj[part] : undefined;
  return {
    ...obj,
    [part]: setNestedValue(
      typeof child === "object" ? child : {},
      rest.join("."),
      value,
    ),
  };
};

const deleteNestedKey = (obj: NestedMessages, keyPath: string): void => {
  const parts = keyPath.split(".");
  const leaf = parts.at(-1);
  if (!leaf) {
    return;
  }

  const parents: { obj: NestedMessages; key: string }[] = [];
  let current: NestedMessages = obj;

  for (const part of parts.slice(0, -1)) {
    const next = current[part];
    if (next === undefined || typeof next === "string") {
      return;
    }
    parents.push({ obj: current, key: part });
    current = next;
  }

  Reflect.deleteProperty(current, leaf);

  // Clean up empty parent objects bottom-up
  for (let i = parents.length - 1; i >= 0; i--) {
    const entry = parents.at(i);
    if (!entry) {
      continue;
    }
    const nested = entry.obj[entry.key];
    if (typeof nested === "object" && Object.keys(nested).length === 0) {
      Reflect.deleteProperty(entry.obj, entry.key);
    }
  }
};

/** Check whether all keys are sorted alphabetically (recursive). */
export const isSorted = (obj: NestedMessages): boolean => {
  const keys = Object.keys(obj);
  for (let i = 1; i < keys.length; i++) {
    const prev = keys[i - 1];
    const curr = keys[i];
    if (prev === undefined || curr === undefined) {
      continue;
    }
    if (prev > curr) {
      return false;
    }
  }
  return Object.values(obj).every((v) => typeof v === "string" || isSorted(v));
};

/** Recursively sort object keys alphabetically. */
export const sortKeys = (obj: NestedMessages): NestedMessages =>
  Object.fromEntries(
    Object.keys(obj)
      .toSorted()
      .flatMap((key) => {
        const value = obj[key];
        return value === undefined
          ? []
          : [[key, typeof value === "string" ? value : sortKeys(value)]];
      }),
  );

/**
 * Sync a locale object against the source (en) object.
 * Returns a new object with missing keys added (English
 * fallback), extra keys removed, and all keys sorted
 * alphabetically. Existing translations are preserved.
 */
export const syncMessages = (
  source: NestedMessages,
  target: NestedMessages,
): NestedMessages => {
  let result: NestedMessages = structuredClone(target);

  const sourceKeys = new Set(flattenKeys(source));
  const targetKeys = new Set(flattenKeys(result));

  for (const key of targetKeys) {
    if (!sourceKeys.has(key)) {
      deleteNestedKey(result, key);
    }
  }

  for (const key of sourceKeys) {
    if (!targetKeys.has(key)) {
      const value = getNestedValue(source, key);
      if (value !== undefined) {
        result = setNestedValue(result, key, value);
      }
    }
  }

  return sortKeys(result);
};

// --- value-level validation ---

/**
 * Baseline that grandfathers known debt so the gate stays green while
 * catching NEW regressions. `identicalToSource` maps a key to the locales
 * allowed to hold the English value; `duplicatesCommon` lists feature keys
 * allowed to repeat a `common.*` value; `duplicateValues` lists feature keys
 * allowed to share a value with another feature key (instead of hoisting the
 * term to `common.*`). `unusedKeys` lists keys the source does not name
 * that are not deleted yet; it only ever shrinks. Burn these down over time.
 */
export type CheckBaseline = {
  identicalToSource: Record<string, string[]>;
  duplicatesCommon: string[];
  duplicateValues: string[];
  unusedKeys: string[];
};

const isCheckBaselinePart = (
  value: unknown,
): value is Partial<CheckBaseline> => {
  if (!isPlainRecord(value)) {
    return false;
  }
  const identical = value["identicalToSource"];
  const common = value["duplicatesCommon"];
  const duplicates = value["duplicateValues"];
  const unused = value["unusedKeys"];
  return (
    (identical === undefined ||
      (isPlainRecord(identical) &&
        Object.values(identical).every(isStringArray))) &&
    (common === undefined || isStringArray(common)) &&
    (duplicates === undefined || isStringArray(duplicates)) &&
    (unused === undefined || isStringArray(unused))
  );
};

export const emptyBaseline = (): CheckBaseline => ({
  identicalToSource: {},
  duplicatesCommon: [],
  duplicateValues: [],
  unusedKeys: [],
});

const HAS_LETTER = /\p{L}/u;

// Strings that are universally identical across languages: acronyms, format /
// standard tokens, proper-noun product names, and identifiers a national
// register or court system prints verbatim (IČO, Sp. zn.). Extend sparingly — a common
// word that has real translations (e.g. "Free" -> "Gratis") does NOT belong
// here; scope intentional brand labels (e.g. DeepL "Free"/"Pro" tiers) per-key
// via the baseline instead.
const ALLOWED_IDENTICAL = new Set<string>([
  "OK",
  "API",
  "PDF",
  "CSV",
  "JSON",
  "HTML",
  "DOCX",
  "URL",
  "IBAN",
  "LEDES",
  "MCP",
  "OAuth",
  "SSO",
  "ID",
  "AI",
  "UI",
  "S3",
  "DeepL",
  "stella",
  "AVT",
  "GitHub",
  "Google",
  "Microsoft",
  "Word",
  "Excel",
  "Markdown",
  "OAuth 2.0",
  "BIC/SWIFT",
  "CLI & MCP",
  "Kanban",
  "Flexoki",
  "Nord",
  "InfoSoud",
  "IČO",
  "Sp. zn.",
]);

// Parsing ICU is on the isTriviallyIdentical hot path, so memoize: every
// unique string is parsed at most once. A parse failure (invalid ICU; already
// reported separately by i18n-lint) is cached as null.
const icuParseCache = new Map<string, MessageFormatElement[] | null>();
const safeParseIcu = (value: string): MessageFormatElement[] | null => {
  const cached = icuParseCache.get(value);
  if (cached !== undefined) {
    return cached;
  }
  let result: MessageFormatElement[] | null;
  try {
    result = parse(value);
  } catch {
    result = null;
  }
  icuParseCache.set(value, result);
  return result;
};

/**
 * Literal, human-translatable text from an ICU MessageFormat AST: plain text
 * and select/plural BRANCH TEXT count (e.g. "New " in
 * `{layoutType, select, other {New {layout}}}`), since that text is real
 * language content a translator must render. Argument placeholders
 * (`{n}`, `{date, date, short}`), the select/plural variable name and
 * category keywords (`other`, `one`, ...), and `#` are control syntax, not
 * translatable text, and are dropped.
 */
const extractLiteralText = (elements: MessageFormatElement[]): string => {
  let text = "";

  for (const element of elements) {
    switch (element.type) {
      case TYPE.literal:
        text += element.value;
        break;
      case TYPE.select:
      case TYPE.plural:
        for (const option of Object.values(element.options)) {
          text += extractLiteralText(option.value);
        }
        break;
      case TYPE.tag:
        text += extractLiteralText(element.children);
        break;
      case TYPE.argument:
      case TYPE.number:
      case TYPE.date:
      case TYPE.time:
      case TYPE.pound:
        // Interpolated/control syntax, not translatable text.
        break;
    }
  }

  return text;
};

/**
 * Strip ICU MessageFormat control syntax from a value, keeping literal text
 * (including select/plural branch text) so it can be checked for real
 * language content. Falls back to the raw value when it does not parse as
 * valid ICU (a syntax error there is reported separately by i18n-lint).
 */
const stripIcuPlaceholders = (value: string): string => {
  const elements = safeParseIcu(value);
  return elements === null ? value : extractLiteralText(elements);
};

/** A value that is expected to read identically in every language. */
const isTriviallyIdentical = (value: string): boolean => {
  const trimmed = value.trim();
  // Ignore ICU placeholders so "{n}" / "{value}%" count as letter-free.
  const literal = stripIcuPlaceholders(trimmed);
  // Exempt only language-neutral content: no letters (numbers, punctuation,
  // placeholder-only) or an explicit allowed token. Do NOT blanket-exempt by
  // length — short words like "To"/"as" are translatable.
  return !HAS_LETTER.test(literal) || ALLOWED_IDENTICAL.has(trimmed);
};

/**
 * Keys whose locale value byte-equals the English source (untranslated),
 * excluding trivially-identical strings and baseline-grandfathered debt.
 */
export const findUntranslated = (
  source: NestedMessages,
  target: NestedMessages,
  locale: string,
  baseline: CheckBaseline,
): string[] => {
  const offenders: string[] = [];
  const identicalToSourceLocales = new Map(
    Object.entries(baseline.identicalToSource).map(([key, locales]) => [
      key,
      new Set(locales),
    ]),
  );

  for (const key of flattenKeys(source)) {
    const sourceValue = getNestedValue(source, key);
    const targetValue = getNestedValue(target, key);
    if (typeof sourceValue !== "string" || sourceValue !== targetValue) {
      continue;
    }
    if (isTriviallyIdentical(sourceValue)) {
      continue;
    }
    if (identicalToSourceLocales.get(key)?.has(locale)) {
      continue;
    }
    offenders.push(key);
  }

  return offenders;
};

/** Map of each `common.*` value to the first `common.*` key that holds it. */
export const buildCommonValueMap = (
  source: NestedMessages,
): Map<string, string> => {
  const map = new Map<string, string>();

  for (const key of flattenKeys(source)) {
    if (!key.startsWith("common.")) {
      continue;
    }
    const value = getNestedValue(source, key);
    if (typeof value === "string" && !map.has(value)) {
      map.set(value, key);
    }
  }

  return map;
};

/**
 * Non-`common` en.json keys whose value duplicates an existing `common.*`
 * value (and so should reuse it). Baseline grandfathers known duplicates.
 */
export const findCommonDuplicates = (
  source: NestedMessages,
  baseline: CheckBaseline,
): { key: string; reuse: string }[] => {
  const commonByValue = buildCommonValueMap(source);
  const allow = new Set(baseline.duplicatesCommon);
  const offenders: { key: string; reuse: string }[] = [];

  for (const key of flattenKeys(source)) {
    if (key.startsWith("common.") || allow.has(key)) {
      continue;
    }
    const value = getNestedValue(source, key);
    if (typeof value !== "string") {
      continue;
    }
    const reuse = commonByValue.get(value);
    if (reuse) {
      offenders.push({ key, reuse });
    }
  }

  return offenders.toSorted((a, b) => a.key.localeCompare(b.key));
};

/**
 * Non-`common` en.json keys whose value is shared by two or more feature keys
 * in DIFFERENT top-level namespaces (and is not already a `common.*` value,
 * which `findCommonDuplicates` covers). A term repeated across feature
 * namespaces usually belongs in `common.*` so it stays consistent and is
 * translated once; this flags the duplication so it can be hoisted and reused.
 * A value repeated only within one namespace is that feature's own concern and
 * is left alone. Each offender carries the other keys it shares with. Baseline
 * grandfathers values that are intentionally duplicated.
 */
export const findSharedValueDuplicates = (
  source: NestedMessages,
  baseline: CheckBaseline,
): { key: string; shares: string[] }[] => {
  const commonByValue = buildCommonValueMap(source);
  const keysByValue = new Map<string, string[]>();

  for (const key of flattenKeys(source)) {
    if (key.startsWith("common.")) {
      continue;
    }
    const value = getNestedValue(source, key);
    if (
      typeof value !== "string" ||
      isTriviallyIdentical(value) ||
      commonByValue.has(value)
    ) {
      continue;
    }
    const group = keysByValue.get(value);
    if (group) {
      group.push(key);
    } else {
      keysByValue.set(value, [key]);
    }
  }

  const allow = new Set(baseline.duplicateValues);
  const offenders: { key: string; shares: string[] }[] = [];

  for (const keys of keysByValue.values()) {
    if (keys.length < 2) {
      continue;
    }
    // Only flag values shared ACROSS feature namespaces (the "hoist to common.*"
    // signal). A value repeated within a single top-level namespace is that
    // feature's own business — hoisting it to common.* would not make sense — so
    // skip groups that do not span at least two namespaces.
    const namespaces = new Set(keys.map((key) => key.split(".")[0]));
    if (namespaces.size < 2) {
      continue;
    }
    const sorted = keys.toSorted((a, b) => a.localeCompare(b));
    for (const key of sorted) {
      if (allow.has(key)) {
        continue;
      }
      offenders.push({ key, shares: sorted.filter((other) => other !== key) });
    }
  }

  return offenders.toSorted((a, b) => a.key.localeCompare(b.key));
};

type FindStaleBaselineEntriesOptions = {
  source: NestedMessages;
  /** Target catalogs keyed by locale code. */
  locales: ReadonlyMap<string, NestedMessages>;
  baseline: CheckBaseline;
};

/**
 * Baseline entries the current catalogs no longer need: the translation
 * landed, the key was removed, or the duplicate was consolidated. Failing on
 * them keeps the baseline shrinking; otherwise a resolved entry lingers and
 * silently re-permits the regression it once grandfathered.
 */
export const findStaleBaselineEntries = ({
  source,
  locales,
  baseline,
}: FindStaleBaselineEntriesOptions): string[] => {
  const stale: string[] = [];

  const untranslatedByLocale = new Map(
    [...locales].map(([locale, target]) => [
      locale,
      new Set(findUntranslated(source, target, locale, emptyBaseline())),
    ]),
  );
  for (const [key, entryLocales] of Object.entries(
    baseline.identicalToSource,
  )) {
    for (const locale of entryLocales) {
      if (!untranslatedByLocale.get(locale)?.has(key)) {
        stale.push(`identicalToSource: ${key} (${locale})`);
      }
    }
  }

  const commonDuplicates = new Set(
    findCommonDuplicates(source, emptyBaseline()).map(({ key }) => key),
  );
  for (const key of baseline.duplicatesCommon) {
    if (!commonDuplicates.has(key)) {
      stale.push(`duplicatesCommon: ${key}`);
    }
  }

  const sharedValues = new Set(
    findSharedValueDuplicates(source, emptyBaseline()).map(({ key }) => key),
  );
  for (const key of baseline.duplicateValues) {
    if (!sharedValues.has(key)) {
      stale.push(`duplicateValues: ${key}`);
    }
  }

  return stale;
};

// --- source lock ---

/** Each leaf key's message, in catalog order. */
export const flattenMessages = (
  messages: NestedMessages,
): Map<string, string> => {
  const flat = new Map<string, string>();
  for (const key of flattenKeys(messages)) {
    const value = getNestedValue(messages, key);
    if (typeof value === "string") {
      flat.set(key, value);
    }
  }
  return flat;
};

/**
 * The English each key's translations were written against. A key whose
 * English no longer matches its entry has translations that may say something
 * else; `--accept` records that every locale was brought up to date. `--sync`
 * adds new keys and drops removed ones but never moves an existing entry, so a
 * reworded source cannot pass unnoticed.
 */
export type SourceLock = ReadonlyMap<string, string>;

const SOURCE_LOCK_FILE = "i18n-source-lock.json";

export const parseSourceLock = (text: string, source: string): SourceLock => {
  const parsed: unknown = JSON.parse(text);
  const invalid = `${source} is not a map of message keys to English values`;
  if (!isPlainRecord(parsed)) {
    return panic(invalid);
  }
  const lock = new Map<string, string>();
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== "string") {
      return panic(invalid);
    }
    lock.set(key, value);
  }
  return lock;
};

export const serializeSourceLock = (lock: SourceLock): string =>
  `${JSON.stringify(Object.fromEntries(lock), null, 2)}\n`;

/** The lock with every source key present and no other: new keys lock to their current English. */
export const syncSourceLock = (
  source: NestedMessages,
  lock: SourceLock,
): SourceLock =>
  new Map(
    [...flattenMessages(source)].map(([key, value]) => [
      key,
      lock.get(key) ?? value,
    ]),
  );

type SourceChange = {
  key: string;
  /** The English the translations were written against. */
  locked: string;
  current: string;
};

/** Keys whose English changed since their translations were last accepted. */
export const findSourceChanges = (
  source: NestedMessages,
  lock: SourceLock,
): SourceChange[] => {
  const changes: SourceChange[] = [];
  for (const [key, current] of flattenMessages(source)) {
    const locked = lock.get(key);
    if (locked !== undefined && locked !== current) {
      changes.push({ key, locked, current });
    }
  }
  return changes;
};

type AcceptSourceChangesOptions = {
  source: NestedMessages;
  lock: SourceLock;
  keys: readonly string[];
};

/** The lock with each named key moved to its current English. */
export const acceptSourceChanges = ({
  source,
  lock,
  keys,
}: AcceptSourceChangesOptions): SourceLock => {
  const flat = flattenMessages(source);
  const next = new Map(lock);
  for (const key of keys) {
    next.set(key, flat.get(key) ?? panic(`${key} is not in en.json`));
  }
  return next;
};

/** The lock beside a langs dir, or null when the catalog has none yet. */
export const readSourceLock = async (
  langsDir: string,
): Promise<SourceLock | null> => {
  const lockPath = path.resolve(langsDir, "..", SOURCE_LOCK_FILE);
  const file = Bun.file(lockPath);
  return (await file.exists())
    ? parseSourceLock(await file.text(), lockPath)
    : null;
};

/** The check baseline beside a langs dir; empty when the catalog has none. */
export const readCheckBaseline = async (
  langsDir: string,
): Promise<CheckBaseline> => {
  const baselinePath = path.resolve(langsDir, "..", "i18n-check-baseline.json");
  const file = Bun.file(baselinePath);
  if (!(await file.exists())) {
    return emptyBaseline();
  }
  const parsed: unknown = JSON.parse(await file.text());
  if (!isCheckBaselinePart(parsed)) {
    return panic(`${baselinePath} is not an i18n-check baseline`);
  }
  return { ...emptyBaseline(), ...parsed };
};

type ReadUsageSourcesOptions = {
  dirs: readonly string[];
  langsDir: string;
};

const USAGE_SOURCE_GLOB = new Bun.Glob("**/*.{ts,tsx,astro}");

/** The source files under `dirs` that can name a message key: not the catalog itself, not generated code. */
export const readUsageSources = async ({
  dirs,
  langsDir,
}: ReadUsageSourcesOptions): Promise<SourceFile[]> => {
  const langsPath = path.resolve(langsDir);
  const sources: SourceFile[] = [];
  for (const dir of dirs) {
    for (const file of USAGE_SOURCE_GLOB.scanSync(dir)) {
      const filePath = path.resolve(dir, file);
      if (
        filePath.startsWith(`${langsPath}${path.sep}`) ||
        file.endsWith(".gen.ts")
      ) {
        continue;
      }
      sources.push({
        path: path.join(dir, file),
        text: await Bun.file(filePath).text(),
      });
    }
  }
  return sources;
};

// --- CLI ---

if (import.meta.main) {
  const args = process.argv.slice(2);
  const [langsDir, ...acceptKeys] = args.filter((a) => !a.startsWith("--"));
  const shouldSync = args.includes("--sync");
  const shouldWriteBaseline = args.includes("--write-baseline");
  const shouldAccept = args.includes("--accept");
  const USAGE_DIR_FLAG = "--unused-in=";
  const usageDirs = args
    .filter((a) => a.startsWith(USAGE_DIR_FLAG))
    .map((a) => a.slice(USAGE_DIR_FLAG.length));

  if (!langsDir || (!shouldAccept && acceptKeys.length > 0)) {
    console.error(
      "Usage: i18n-check <langs-dir> [--sync | --write-baseline | --accept <key> ...] [--unused-in=<dir> ...]",
    );
    process.exit(1);
  }

  const readLang = async (filename: string): Promise<NestedMessages> => {
    const content = await Bun.file(path.resolve(langsDir, filename)).text();
    return parseNestedMessages(content, filename);
  };

  const enRaw = await readLang("en.json");
  const enMessages = sortKeys(enRaw);
  const enKeys = new Set(flattenKeys(enMessages));

  // Baseline and source lock live beside the langs dir so the *.json glob
  // does not treat them as locales.
  const baselinePath = path.resolve(langsDir, "..", "i18n-check-baseline.json");
  const baseline = await readCheckBaseline(langsDir);
  const lockPath = path.resolve(langsDir, "..", SOURCE_LOCK_FILE);
  const lock = await readSourceLock(langsDir);

  if (shouldAccept) {
    if (acceptKeys.length === 0) {
      console.error("Usage: i18n-check <langs-dir> --accept <key> [<key> ...]");
      process.exit(1);
    }
    const accepted = acceptSourceChanges({
      source: enMessages,
      lock: lock ?? panic(`${lockPath} is missing; run i18n:sync first`),
      keys: acceptKeys,
    });
    await Bun.write(lockPath, serializeSourceLock(accepted));
    console.log(`Accepted the current English for ${acceptKeys.join(", ")}`);
    process.exit(0);
  }

  // Keys no source file names, or null when no usage directory was given.
  const unusedKeys =
    usageDirs.length === 0
      ? null
      : findUnusedKeys(
          [...enKeys],
          (await readUsageSources({ dirs: usageDirs, langsDir })).map(
            ({ text }) => text,
          ),
        );

  const localeFiles = [...new Bun.Glob("*.json").scanSync(langsDir)]
    .filter((f) => f !== "en.json")
    .toSorted();

  // Seed/refresh the baseline from the current state, then exit.
  if (shouldWriteBaseline) {
    const identicalToSource = new Map<string, string[]>();
    const baselineLocaleMessages = await Promise.all(
      localeFiles.map(async (file) => ({
        file,
        messages: await readLang(file),
      })),
    );
    for (const { file, messages } of baselineLocaleMessages) {
      const locale = file.replace(/\.json$/u, "");
      for (const key of findUntranslated(
        enMessages,
        messages,
        locale,
        emptyBaseline(),
      )) {
        const locales = identicalToSource.get(key) ?? [];
        locales.push(locale);
        identicalToSource.set(key, locales);
      }
    }
    const duplicatesCommon = findCommonDuplicates(
      enMessages,
      emptyBaseline(),
    ).map((o) => o.key);
    const duplicateValues = findSharedValueDuplicates(
      enMessages,
      emptyBaseline(),
    ).map((o) => o.key);
    const next: CheckBaseline = {
      duplicatesCommon: duplicatesCommon.toSorted(),
      duplicateValues: duplicateValues.toSorted(),
      identicalToSource: Object.fromEntries(
        [...identicalToSource]
          .map(([k, v]) => [k, v.toSorted()] as const)
          .toSorted(([a], [b]) => a.localeCompare(b)),
      ),
      unusedKeys:
        unusedKeys === null
          ? baseline.unusedKeys
          : unusedKeysBaselineAfter({
              baseline: baseline.unusedKeys,
              unused: unusedKeys,
            }),
    };
    await Bun.write(baselinePath, `${JSON.stringify(next, null, 2)}\n`);
    const localeCount = [...identicalToSource.values()].reduce(
      (a, v) => a + v.length,
      0,
    );
    console.log(
      `Wrote ${baselinePath}\n  ${identicalToSource.size} untranslated keys (${localeCount} locale entries), ${duplicatesCommon.length} common-duplicate keys, ${duplicateValues.length} shared-value keys grandfathered.`,
    );
    process.exit(0);
  }

  let hasIssues = false;

  // Check and sort en.json
  if (!isSorted(enRaw)) {
    const enPath = path.resolve(langsDir, "en.json");
    console.log(`\n${enPath}:`);
    console.log("  ~ unsorted keys");
    hasIssues = true;

    if (shouldSync) {
      await Bun.write(enPath, `${JSON.stringify(enMessages, null, 2)}\n`);
      console.log("  ✓ sorted");
    }
  } else if (shouldSync) {
    // Already sorted; nothing to write
  }

  // en.json: feature keys that duplicate a common.* value (reuse it instead).
  if (!shouldSync) {
    const duplicates = findCommonDuplicates(enMessages, baseline);
    if (duplicates.length > 0) {
      hasIssues = true;
      console.log(`\n${path.resolve(langsDir, "en.json")}:`);
      for (const { key, reuse } of duplicates) {
        console.log(
          `  = duplicate of ${reuse}: ${key} (reuse it, or baseline it)`,
        );
      }
    }
  }

  // en.json: feature keys whose value is shared across feature namespaces.
  // A repeated term usually belongs in common.* so it is translated once.
  if (!shouldSync) {
    const shared = findSharedValueDuplicates(enMessages, baseline);
    if (shared.length > 0) {
      hasIssues = true;
      console.log(`\n${path.resolve(langsDir, "en.json")}:`);
      for (const { key, shares } of shared) {
        console.log(
          `  = shared value: ${key} (also ${shares.join(", ")}): consider moving the term to common.* and reusing it, or baseline it`,
        );
      }
    }
  }

  const localeMessages = await Promise.all(
    localeFiles.map(async (file) => ({
      file,
      messages: await readLang(file),
    })),
  );

  for (const { file, messages } of localeMessages) {
    const locale = file.replace(/\.json$/u, "");
    const langKeys = new Set(flattenKeys(messages));

    const missing = [...enKeys].filter((k) => !langKeys.has(k));
    const extra = [...langKeys].filter((k) => !enKeys.has(k));
    const unsorted = !isSorted(messages);
    const untranslated = shouldSync
      ? []
      : findUntranslated(enMessages, messages, locale, baseline);

    if (
      missing.length === 0 &&
      extra.length === 0 &&
      !unsorted &&
      untranslated.length === 0
    ) {
      continue;
    }

    hasIssues = true;
    const filePath = path.resolve(langsDir, file);
    console.log(`\n${filePath}:`);

    for (const key of missing) {
      console.log(`  + missing: ${key}`);
    }

    for (const key of extra) {
      console.log(`  - extra:   ${key}`);
    }

    for (const key of untranslated) {
      console.log(`  = untranslated (same as en): ${key}`);
    }

    if (unsorted) {
      console.log("  ~ unsorted keys");
    }

    if (shouldSync) {
      const synced = syncMessages(enMessages, messages);
      await Bun.write(filePath, `${JSON.stringify(synced, null, 2)}\n`);
      console.log("  ✓ synced");
    }
  }

  if (!shouldSync && unusedKeys !== null) {
    const grandfathered = new Set(baseline.unusedKeys);
    const unused = new Set(unusedKeys);
    const newlyUnused = unusedKeys.filter((key) => !grandfathered.has(key));
    const noLongerUnused = baseline.unusedKeys.filter(
      (key) => !unused.has(key),
    );
    if (newlyUnused.length > 0) {
      hasIssues = true;
      console.log(`\n${path.resolve(langsDir, "en.json")}:`);
      for (const key of newlyUnused) {
        console.log(`  - unused: ${key} (no source names it; delete it)`);
      }
    }
    if (noLongerUnused.length > 0) {
      hasIssues = true;
      console.log(`\n${baselinePath}:`);
      for (const key of noLongerUnused) {
        console.log(`  - stale baseline entry: unusedKeys: ${key} (remove it)`);
      }
    }
  }

  if (!shouldSync) {
    const stale = findStaleBaselineEntries({
      source: enMessages,
      locales: new Map(
        localeMessages.map(({ file, messages }) => [
          file.replace(/\.json$/u, ""),
          messages,
        ]),
      ),
      baseline,
    });
    if (stale.length > 0) {
      hasIssues = true;
      console.log(`\n${baselinePath}:`);
      for (const entry of stale) {
        console.log(`  - stale baseline entry: ${entry} (remove it)`);
      }
    }
  }

  const syncedLock = syncSourceLock(enMessages, lock ?? new Map());
  if (shouldSync) {
    if (
      lock === null ||
      serializeSourceLock(lock) !== serializeSourceLock(syncedLock)
    ) {
      await Bun.write(lockPath, serializeSourceLock(syncedLock));
      console.log(`\n${lockPath}:\n  ✓ synced`);
    }
  } else if (lock === null) {
    hasIssues = true;
    console.log(`\n${lockPath}:\n  + missing (run i18n:sync)`);
  } else {
    const unlocked = [...syncedLock.keys()].filter((key) => !lock.has(key));
    const removed = [...lock.keys()].filter((key) => !syncedLock.has(key));
    const changes = findSourceChanges(enMessages, lock);
    if (unlocked.length > 0 || removed.length > 0 || changes.length > 0) {
      hasIssues = true;
      console.log(`\n${lockPath}:`);
      for (const key of unlocked) {
        console.log(`  + missing: ${key} (run i18n:sync)`);
      }
      for (const key of removed) {
        console.log(`  - extra:   ${key} (run i18n:sync)`);
      }
      for (const { key, locked, current } of changes) {
        console.log(
          `  ! source changed: ${key}\n` +
            `      translations follow: ${JSON.stringify(locked)}\n` +
            `      en now:              ${JSON.stringify(current)}`,
        );
      }
      if (changes.length > 0) {
        console.log(
          "  Update every locale for each changed source (`i18n:brief` lists them per locale), then record it with `i18n:accept <key> ...`.",
        );
      }
    }
  }

  if (!hasIssues) {
    console.log("All locale files are in sync with en.json");
  } else if (!shouldSync) {
    console.log(
      "\nError: locale files are out of sync with en.json.\n" +
        "Run `bun run i18n:sync` in the app to add missing keys and regenerate typed messages (never edit the generated files), then translate the added values in every locale.\n" +
        "Untranslated/duplicate findings can be fixed, or grandfathered with `i18n-check <dir> --write-baseline`.",
    );
    process.exit(1);
  }
}
