import { panic } from "better-result";
import * as v from "valibot";

import ledger from "./surface-vocabulary.json";

/**
 * The names the tool surface settled on, and every place it does not meet its
 * own rules yet. `surface-consistency.test.ts` reads each table from here, so
 * a rule and its exceptions are not edited in one file.
 *
 * `surface-vocabulary.json` has two sections, and the section a table sits in
 * is what decides how it may change:
 *
 * - `vocabulary` is what the surface calls things. It grows with the surface:
 *   a new kind of record brings its id name, each stated with what it
 *   identifies.
 * - `exceptions` is where the surface does not meet a rule yet. It only
 *   shrinks: the test compares the section with the one the change started
 *   from and refuses an entry that was not there, or a ceiling that rose, so
 *   a tool that does not fit a rule is brought to the rule instead of being
 *   listed past it.
 */

const wordsOf = (text: string): number =>
  text.split(/\s+/u).filter((word) => word !== "").length;

/** Why an entry is there. A reason is a sentence, not a placeholder. */
const reason = v.pipe(
  v.string(),
  v.check(
    (text) => wordsOf(text) >= REASON_WORDS,
    "A reason states why in a sentence",
  ),
);
const REASON_WORDS = 4;

const reasoned = v.record(v.string(), reason);

/** What a name of the vocabulary stands for: a phrase, not a placeholder. */
const named = v.record(
  v.string(),
  v.pipe(
    v.string(),
    v.check((text) => wordsOf(text) >= 2, "Say what the name stands for"),
  ),
);

/**
 * An output subtree that is the next call's input, echoed so the caller
 * copies it rather than infers it. `tool` is the tool that takes the echo and
 * `at` the input it is passed as; without `at` the subtree is that tool's
 * whole arguments. Every value the subtree may hold has to be one that input
 * takes; `looserThanInput` names the places inside it whose output schema
 * does not say so yet, each with the one keyword of the input excused there.
 */
const echoedSubtree = v.strictObject({
  tool: v.string(),
  at: v.optional(v.string()),
  looserThanInput: v.optional(
    v.array(v.strictObject({ at: v.string(), keyword: v.string() })),
  ),
  reason,
});

const vocabularySchema = v.strictObject({
  /**
   * Every id an input may be named, with the one thing it identifies. A
   * caller that read `document_id` on one tool passes `document_id` to the
   * next, so a second name for the same thing is a call that fails
   * validation.
   */
  idInputNames: named,
  /**
   * Ids a payload hands out that no input takes back, with what each
   * identifies. Every other output id is the camelCase of an input's name.
   */
  outputIdNames: named,
  /**
   * Inputs whose name the filter and paging rules would read as a replaced
   * spelling, but that mean something else: a page of a document rather than
   * of results, a legal system rather than a country. Keyed by tool or
   * capability and path, each with what the name means there. A new tool
   * with such an input states its meaning here.
   */
  semanticNames: reasoned,
  /**
   * What a tool may do, as the first word of its name, with what the verb
   * means here. A caller picks a tool by its verb, so a new tool takes the
   * verb the surface already uses for that act instead of a synonym.
   */
  toolVerbs: named,
});

const exceptionsSchema = v.strictObject({
  /**
   * Capability inputs that keep a name the capabilities replaced, or a
   * snake_case one, or that mean something else by it.
   */
  capabilityInputNameExceptions: reasoned,
  /**
   * Capability inputs named like a date that are not a plain ISO calendar
   * date. Every other one declares `format: "date"`.
   */
  capabilityDateInputsThatAreNotACalendarDate: reasoned,
  /**
   * The most a model is handed when a client connects to the default
   * audience: how many tools, and their estimated tokens. A ceiling is a
   * measurement, so it moves down with the surface and never up.
   */
  connectBudgetCeilings: v.strictObject({
    modelVisibleTools: v.pipe(v.number(), v.integer()),
    modelVisibleTokens: v.pipe(v.number(), v.integer()),
  }),
  /**
   * Date inputs that are not a plain ISO calendar date. Everything else named
   * like a date declares `format: "date"`.
   */
  dateInputsThatAreNotACalendarDate: reasoned,
  /**
   * Inputs that still carry a name the surface replaced, until they are
   * renamed. An input that means something else by the name is not listed
   * here but under the vocabulary's `semanticNames`.
   */
  inputNameExceptions: reasoned,
  /**
   * How many objects in each capability's request take keys they do not
   * declare. A route's schema drops such keys rather than refusing them, so
   * nearly every request object is one; the count per capability keeps a
   * new one from arriving unnoticed and falls as requests are closed.
   */
  openCapabilityInputObjects: v.record(
    v.string(),
    v.pipe(v.number(), v.integer()),
  ),
  /** Output ids still named apart from the input that takes them. */
  outputIdNameDebt: reasoned,
  /** Input-shaped output subtrees, which keep input casing. */
  echoedInputSubtrees: v.record(v.string(), echoedSubtree),
  /** Snake_case output keys still to be renamed. */
  snakeCaseOutputDebt: reasoned,
  /** Tools whose name is not a listed verb and what it acts on. */
  toolNameExceptions: reasoned,
  /**
   * Places a schema does not describe, keyed `path (what is missing)`: a
   * value of any shape, an object of any keys, a reference to nothing. The
   * naming rules read declared keys, so whatever travels through one of
   * these is outside every one of them.
   */
  unreadSchemaPlaces: reasoned,
});

const surfaceVocabularySchema = v.strictObject({
  vocabulary: vocabularySchema,
  exceptions: exceptionsSchema,
});

type SurfaceVocabularyFile = v.InferOutput<typeof surfaceVocabularySchema>;

/** A vocabulary file's sections, or what is wrong with the first bad entry. */
export const parseSurfaceVocabulary = (
  value: unknown,
):
  { ok: true; value: SurfaceVocabularyFile } | { ok: false; issue: string } => {
  const parsed = v.safeParse(surfaceVocabularySchema, value);
  if (parsed.success) {
    return { ok: true, value: parsed.output };
  }
  const [issue] = parsed.issues;
  const at = (issue.path ?? []).map((item) => String(item.key)).join(".");
  return { ok: false, issue: `${at}: ${issue.message}` };
};

const loaded = parseSurfaceVocabulary(ledger);

const file: SurfaceVocabularyFile = loaded.ok
  ? loaded.value
  : panic(`surface-vocabulary.json is malformed at ${loaded.issue}`);

/** What the surface calls things. Grows with the surface. */
export const SURFACE_VOCABULARY = file.vocabulary;

/** Where the surface does not meet a rule yet. Only shrinks. */
export const SURFACE_EXCEPTIONS = file.exceptions;

/** Where the tables live, from the repository root. */
export const SURFACE_VOCABULARY_PATH =
  "apps/api/src/mcp/surface-vocabulary.json";

/** The section of the file that only shrinks. */
const SHRINK_ONLY_SECTION = "exceptions";

const tablesOf = (value: unknown): Map<string, unknown> =>
  new Map(
    typeof value === "object" && value !== null ? Object.entries(value) : [],
  );

/**
 * What the shrink-only section of `current` holds that the same section of
 * `base` does not, as `table.key`, and the ceilings that rose. Both are a
 * whole file as parsed JSON, so the section decides what is compared and no
 * table is named here.
 *
 * A reworded reason is the same entry and a new key is growth. So is every
 * entry of a table the base lacks: a new rule is brought in with the
 * catalogue already meeting it, and the tables an exception may sit in are
 * the closed set this module's schema names.
 *
 * `base` is `null` only where the revision has no file at all, which is the
 * one change that introduces it: nothing is compared there.
 */
export const surfaceExceptionGrowth = (
  current: unknown,
  base: unknown,
): string[] => {
  if (base === null) {
    return [];
  }
  const baseTables = tablesOf(tablesOf(base).get(SHRINK_ONLY_SECTION));
  const tables = tablesOf(tablesOf(current).get(SHRINK_ONLY_SECTION));
  return [...tables].flatMap(([table, entries]) => {
    const prior = tablesOf(baseTables.get(table));
    return [...tablesOf(entries)].flatMap(([key, value]) =>
      prior.has(key)
        ? entryGrowth(`${table}.${key}`, value, prior.get(key))
        : [`${table}.${key}`],
    );
  });
};

/** The field of a structured entry that may be reworded freely. */
const REASON_FIELD = "reason";

const listOf = (value: unknown): readonly unknown[] =>
  Array.isArray(value) ? value : [];

/**
 * What makes a list member the same member in both revisions: a string as
 * it is, a structured member by its fields in one order, so writing them in
 * another is not a new member.
 */
const memberKey = (item: unknown): string =>
  typeof item === "string"
    ? item
    : [...tablesOf(item)]
        .toSorted(([left], [right]) => (left < right ? -1 : 1))
        .map(([field, value]) => `${field}=${JSON.stringify(value)}`)
        .join(",");

/**
 * How an entry both revisions hold has widened. A reason is prose and may be
 * reworded; a ceiling may fall. Every other part of an entry says what it
 * excuses, so it is compared field by field: a list may lose members and
 * gain none, and anything else stays as it was, since pointing an entry at
 * something new excuses something new under the old key.
 */
const entryGrowth = (at: string, value: unknown, before: unknown): string[] => {
  if (typeof value === "string" && typeof before === "string") {
    return [];
  }
  if (typeof value === "number" && typeof before === "number") {
    return value > before
      ? [`${at} (${String(before)} to ${String(value)})`]
      : [];
  }
  const fields = tablesOf(value);
  const priorFields = tablesOf(before);
  if (
    typeof value !== "object" ||
    value === null ||
    typeof before !== "object" ||
    before === null
  ) {
    return [`${at} (changed kind)`];
  }
  const names = new Set([...fields.keys(), ...priorFields.keys()]);
  names.delete(REASON_FIELD);
  return [...names].flatMap((name) => {
    const now = fields.get(name);
    const then = priorFields.get(name);
    if (Array.isArray(now) || Array.isArray(then)) {
      const known = new Set(listOf(then).map(memberKey));
      return listOf(now)
        .filter((item) => !known.has(memberKey(item)))
        .map((item) => `${at}.${name}.${memberKey(item)}`);
    }
    return JSON.stringify(now) === JSON.stringify(then)
      ? []
      : [`${at}.${name} (${String(then)} to ${String(now)})`];
  });
};
