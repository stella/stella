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
 * - `vocabulary` is what the surface calls things, and what a name or a
 *   place means on purpose where a rule would read it otherwise. It grows
 *   with the surface: a new kind of record brings its id name, each stated
 *   with what it identifies.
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
 * takes.
 */
const echoedSubtree = v.strictObject({
  tool: v.string(),
  at: v.optional(v.string()),
  reason,
});

/** A place inside an echo whose output schema is looser than the input's,
 *  with the one keyword of the input excused there. */
const looserPlace = v.strictObject({ at: v.string(), keyword: v.string() });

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
  /**
   * Tool names a connector shape fixes, so they carry no verb of the list:
   * a client built for that shape calls the tool by that name.
   */
  connectorToolNames: reasoned,
  /**
   * Inputs named like a date that mean another kind of time on purpose: a
   * birth date known only to its year or month, a range bound that is a
   * moment. Every other one declares `format: "date"`.
   */
  nonCalendarDateInputs: reasoned,
  /** The same, for capability inputs. */
  capabilityNonCalendarDateInputs: reasoned,
  /**
   * Input names that are dates beyond the ones the rule reads by itself
   * (`date`, `as_of`, `date_*`, `*_date`), each a whole name or `*` and the
   * end such names share, with what the name holds. Capability inputs read
   * them in camelCase.
   */
  dateNames: named,
  /**
   * Snake_case output keys spelled as the value they stand for, such as a
   * count keyed by the stored value it counts.
   */
  valueSpelledOutputKeys: reasoned,
  /** Input-shaped output subtrees, which keep input casing. */
  echoedInputSubtrees: v.record(v.string(), echoedSubtree),
  /**
   * Places whose keys are data: template values keyed by field path, headers
   * keyed by header name, metadata keyed as its owner chooses. Keyed
   * `path (what is missing)` like the unread places, since no rule can read
   * a key that is not a name.
   */
  keyedMaps: reasoned,
  /**
   * Places whose shape another party decides, so no schema here can state
   * it: a capability's own request and response, a registry's record, a
   * court's metadata. Keyed like the unread places.
   */
  valuesShapedElsewhere: reasoned,
  /**
   * Names added ahead of the tool that first uses them, keyed
   * `<table>.<name>` with that tool. A name lands apart from the tools that
   * use it, so until its first tool lands it is used by none; listed here, it
   * is not read as one no tool uses any more. The change that first uses it
   * removes the row.
   */
  awaitingFirstUse: reasoned,
});

const exceptionsSchema = v.strictObject({
  /**
   * Capability inputs that still carry a name the capabilities replaced, or
   * a snake_case one, until their route renames them. One that means
   * something else by the name is listed under the vocabulary's
   * `semanticNames`.
   */
  capabilityInputNameExceptions: reasoned,
  /**
   * Capability inputs named like a date that are not a plain ISO calendar
   * date. Every other one declares `format: "date"`.
   */
  capabilityDateInputsThatAreNotACalendarDate: reasoned,
  /**
   * What a client is handed when it connects to the default audience: how
   * many tools a model sees and their estimated tokens, and the characters of
   * every definition together and of the largest one. Each ceiling equals
   * today's measurement, so it moves down with the surface and never up.
   */
  connectBudgetCeilings: v.strictObject({
    modelVisibleTools: v.pipe(v.number(), v.integer()),
    modelVisibleTokens: v.pipe(v.number(), v.integer()),
    totalConnectCharacters: v.pipe(v.number(), v.integer()),
    perToolConnectCharacters: v.pipe(v.number(), v.integer()),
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
  /**
   * The places inside an echo whose output schema does not yet say every
   * value is one its input takes. Keyed `echo -> tool.input`, so pointing an
   * echo at another input lists its places anew.
   */
  echoesLooserThanInput: v.record(v.string(), v.array(looserPlace)),
  /** Snake_case output keys still to be renamed. */
  snakeCaseOutputDebt: reasoned,
  /** Tools whose name is not a listed verb and what it acts on. */
  toolNameExceptions: reasoned,
  /**
   * Places a schema does not yet describe, keyed `path (what is missing)`: a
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
  const at = v.getDotPath(issue) ?? "";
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

/** The key an echo's looser places are listed under. */
export const echoLooserKey = (
  echo: string,
  { tool, at }: { tool: string; at?: string | undefined },
): string => `${echo} -> ${tool}${at === undefined ? "" : `.${at}`}`;

/** Each echo, with the places its output schema is still looser than the input. */
export const SURFACE_ECHOES: Readonly<
  Record<
    string,
    v.InferOutput<typeof echoedSubtree> & {
      looserThanInput: v.InferOutput<typeof looserPlace>[];
    }
  >
> = (() => {
  const stated = Object.entries(file.exceptions.echoesLooserThanInput);
  const echoKeys = new Set<string>();
  const echoes = Object.fromEntries(
    Object.entries(file.vocabulary.echoedInputSubtrees).map(([echo, entry]) => {
      const key = echoLooserKey(echo, entry);
      echoKeys.add(key);
      // The places stated for this echo; one stated for none is as tight as
      // its input.
      const looserThanInput = stated
        .filter(([statedKey]) => statedKey === key)
        .flatMap(([, places]) => places);
      return [echo, { ...entry, looserThanInput }];
    }),
  );
  const orphan = stated
    .map(([statedKey]) => statedKey)
    .find((statedKey) => !echoKeys.has(statedKey));
  return orphan === undefined
    ? echoes
    : panic(
        `echoesLooserThanInput.${orphan} names no echo of the vocabulary; list it under the echo and the input it is passed as`,
      );
})();

/** The tables a name may wait in for its first use. */
export const AWAITING_FIRST_USE_TABLES = [
  "idInputNames",
  "outputIdNames",
  "toolVerbs",
] as const;

type AwaitingFirstUseTable = (typeof AWAITING_FIRST_USE_TABLES)[number];

type AwaitingFirstUseVocabulary = Pick<
  SurfaceVocabularyFile["vocabulary"],
  AwaitingFirstUseTable | "awaitingFirstUse"
>;

/**
 * The names of `table` that the surface uses nowhere and that do not await
 * their first use: names it no longer uses, to be removed.
 */
export const unusedVocabularyNames = ({
  vocabulary,
  table,
  used,
}: {
  vocabulary: AwaitingFirstUseVocabulary;
  table: AwaitingFirstUseTable;
  used: ReadonlySet<string>;
}): string[] =>
  Object.keys(vocabulary[table]).filter(
    (name) =>
      !used.has(name) &&
      !Object.hasOwn(vocabulary.awaitingFirstUse, `${table}.${name}`),
  );

/**
 * The entries of `table` a rule may rely on: all but the names awaiting
 * their first use, which excuse nothing until a tool uses them.
 */
export const activeVocabularyNames = ({
  vocabulary,
  table,
}: {
  vocabulary: AwaitingFirstUseVocabulary;
  table: AwaitingFirstUseTable;
}): Record<string, string> =>
  Object.fromEntries(
    Object.entries(vocabulary[table]).filter(
      ([name]) =>
        !Object.hasOwn(vocabulary.awaitingFirstUse, `${table}.${name}`),
    ),
  );

const isAwaitingFirstUseTable = (
  table: string,
): table is AwaitingFirstUseTable =>
  AWAITING_FIRST_USE_TABLES.some((listed) => listed === table);

/**
 * The `awaitingFirstUse` rows to remove: one whose name a tool now uses, and
 * one that names no entry of a table a name may wait in.
 */
export const settledAwaitingFirstUse = ({
  vocabulary,
  used,
}: {
  vocabulary: AwaitingFirstUseVocabulary;
  used: Readonly<Record<AwaitingFirstUseTable, ReadonlySet<string>>>;
}): string[] =>
  Object.keys(vocabulary.awaitingFirstUse).flatMap((row) => {
    const dot = row.indexOf(".");
    const table = dot > 0 ? row.slice(0, dot) : "";
    const name = row.slice(dot + 1);
    if (
      !isAwaitingFirstUseTable(table) ||
      !Object.hasOwn(vocabulary[table], name)
    ) {
      return [`${row} (names no entry)`];
    }
    return used[table].has(name) ? [`${row} (used)`] : [];
  });

/** Where the tables live, from the repository root. */
export const SURFACE_VOCABULARY_PATH =
  "apps/api/src/mcp/surface-vocabulary.json";

/** The section of the file that only shrinks. */
const SHRINK_ONLY_SECTION = "exceptions";

/** The section of the file that names what the surface may say. */
const VOCABULARY_SECTION = "vocabulary";

/**
 * The committed files that state the MCP tool surface: every tool's name,
 * description, annotations, input schema and output schema digest in each
 * mode and each tool family's output schema digest (the registry snapshot),
 * and the tools the CLI is generated from. A change to a tool or its schemas
 * shows in one of them. Capability inputs are generated at build time and
 * committed nowhere, so they are not read here.
 */
export const TOOL_SURFACE_PATHS = [
  "apps/api/src/mcp/__snapshots__/registry-quality.test.ts.snap",
  "packages/cli/src/generated/registry-snapshot.json",
] as const;

const tablesOf = (value: unknown): Map<string, unknown> =>
  new Map(
    typeof value === "object" && value !== null ? Object.entries(value) : [],
  );

/**
 * What one section of `current` holds that the same section of `base` does
 * not, as `table.key`, and the ceilings that rose. Both are a whole file as
 * parsed JSON, so the section decides what is compared and no table is named
 * here.
 *
 * A reworded reason is the same entry and a new key is growth. So is every
 * entry of a table the base lacks.
 *
 * `base` is `null` only where the revision has no file at all, which is the
 * one change that introduces it: nothing is compared there.
 */
const sectionGrowth =
  (section: string) =>
  (current: unknown, base: unknown): string[] => {
    if (base === null) {
      return [];
    }
    const baseTables = tablesOf(tablesOf(base).get(section));
    const tables = tablesOf(tablesOf(current).get(section));
    return [...tables].flatMap(([table, entries]) => {
      const prior = tablesOf(baseTables.get(table));
      return [...tablesOf(entries)].flatMap(([key, value]) =>
        prior.has(key)
          ? entryGrowth(`${table}.${key}`, value, prior.get(key))
          : [`${table}.${key}`],
      );
    });
  };

/**
 * What the shrink-only section gained. A new rule is brought in with the
 * catalogue already meeting it, and the tables an exception may sit in are
 * the closed set this module's schema names, so a table the base lacks is
 * growth entry by entry.
 */
export const surfaceExceptionGrowth = sectionGrowth(SHRINK_ONLY_SECTION);

/**
 * What the vocabulary gained. A name the vocabulary settles is reviewed on
 * its own, apart from the tools that would use it, so a change that adds one
 * changes no tool.
 */
export const surfaceVocabularyGrowth = sectionGrowth(VOCABULARY_SECTION);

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

/** The members a list gained: it may lose members and gain none. */
const listGrowth = (
  at: string,
  now: readonly unknown[],
  then: readonly unknown[],
): string[] => {
  const known = new Set(then.map(memberKey));
  return now
    .filter((item) => !known.has(memberKey(item)))
    .map((item) => `${at}.${memberKey(item)}`);
};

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
  if (Array.isArray(value) && Array.isArray(before)) {
    return listGrowth(at, value, before);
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
      return listGrowth(`${at}.${name}`, listOf(now), listOf(then));
    }
    return JSON.stringify(now) === JSON.stringify(then)
      ? []
      : [`${at}.${name} (${String(then)} to ${String(now)})`];
  });
};
