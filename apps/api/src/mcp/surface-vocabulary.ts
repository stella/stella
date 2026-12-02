import { panic } from "better-result";
import * as v from "valibot";

import ledger from "./surface-vocabulary.json";

/**
 * The names the tool surface settled on, and every place it does not meet its
 * own rules yet. `surface-consistency.test.ts` reads each table from here, so
 * a rule and its exceptions are not edited in one file: an exception is a
 * reviewed entry of `surface-vocabulary.json`, stated with its reason.
 *
 * Every table only shrinks. The test compares the file with the one the change
 * started from and refuses an entry that was not there, so a tool that does
 * not fit a rule is brought to the rule instead of being listed past it.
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

/** What a name of the vocabulary identifies: a noun phrase. */
const named = v.record(
  v.string(),
  v.pipe(
    v.string(),
    v.check((text) => wordsOf(text) >= 2, "Say what the name identifies"),
  ),
);

/**
 * An output subtree that is the next call's input, echoed so the caller
 * copies it rather than infers it. `tool` is the tool that takes the echo and
 * `at` the input it is passed as; without `at` the subtree is that tool's
 * whole arguments. `readOnly` names the keys the echo carries for the reader
 * that the receiving input does not take.
 */
const echoedSubtree = v.strictObject({
  tool: v.string(),
  at: v.optional(v.string()),
  readOnly: v.optional(v.array(v.string())),
  reason,
});

const surfaceVocabularySchema = v.strictObject({
  /**
   * Every id an input may be named, with the one thing it identifies. A
   * caller that read `document_id` on one tool passes `document_id` to the
   * next, so a second name for the same thing is a call that fails
   * validation.
   */
  idInputNames: named,
  /**
   * Capability inputs that keep a name the capabilities replaced, or a
   * snake_case one, or that mean something else by it.
   */
  capabilityInputNameExceptions: reasoned,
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
   * Inputs that keep a second name for something the surface names elsewhere,
   * each with the reason it is not the same thing.
   */
  inputNameExceptions: reasoned,
  /**
   * Ids a payload hands out that no input takes back, with what each
   * identifies. Every other output id is the camelCase of an input's name.
   */
  outputIdNames: named,
  /** Output ids still named apart from the input that takes them. */
  outputIdNameDebt: reasoned,
  /** Input-shaped output subtrees, which keep input casing. */
  echoedInputSubtrees: v.record(v.string(), echoedSubtree),
  /** Snake_case output keys still to be renamed. */
  snakeCaseOutputDebt: reasoned,
  /** Tools whose name is not a listed verb and what it acts on. */
  toolNameExceptions: reasoned,
});

export type SurfaceVocabulary = v.InferOutput<typeof surfaceVocabularySchema>;
export type EchoedInputSubtree = v.InferOutput<typeof echoedSubtree>;

/** A vocabulary file's tables, or what is wrong with the first bad entry. */
export const parseSurfaceVocabulary = (
  value: unknown,
): { ok: true; value: SurfaceVocabulary } | { ok: false; issue: string } => {
  const parsed = v.safeParse(surfaceVocabularySchema, value);
  if (parsed.success) {
    return { ok: true, value: parsed.output };
  }
  const [issue] = parsed.issues;
  const at = (issue.path ?? []).map((item) => String(item.key)).join(".");
  return { ok: false, issue: `${at}: ${issue.message}` };
};

const loaded = parseSurfaceVocabulary(ledger);

export const SURFACE_VOCABULARY: SurfaceVocabulary = loaded.ok
  ? loaded.value
  : panic(`surface-vocabulary.json is malformed at ${loaded.issue}`);

/** Where the tables live, from the repository root. */
export const SURFACE_VOCABULARY_PATH =
  "apps/api/src/mcp/surface-vocabulary.json";

/**
 * The entries of `current` that `base` does not hold, as `table.key`, and the
 * ceilings that rose. A reworded reason is the same entry and a new key is
 * growth. A table the base lacked is a rule that change starts to hold, so it
 * enters with the gaps that rule found.
 */
export const surfaceVocabularyGrowth = (
  current: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
  base: Readonly<Record<string, unknown>>,
): string[] =>
  Object.entries(current).flatMap(([table, entries]) => {
    const known: unknown = base[table];
    if (typeof known !== "object" || known === null) {
      return [];
    }
    const prior = new Map<string, unknown>(Object.entries(known));
    return Object.entries(entries).flatMap(([key, value]) => {
      if (!prior.has(key)) {
        return [`${table}.${key}`];
      }
      const before = prior.get(key);
      return typeof value === "number" &&
        typeof before === "number" &&
        value > before
        ? [`${table}.${key} (${String(before)} to ${String(value)})`]
        : [];
    });
  });
