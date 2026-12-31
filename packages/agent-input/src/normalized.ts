/**
 * One shape for every value an agent spells its own way.
 *
 * Models copy examples, translate, and reach for the notation their training
 * data used most: a date arrives as `1. 10. 2026`, a number as `4 000`, a
 * boolean as `ano`, a locale as `cs_CZ`. Each kind in this directory reads the
 * spellings that carry one meaning and asks for a fix when a spelling carries
 * two, so no call site grows its own parser or its own wording.
 *
 * `ok: true` is the canonical value, with `note` set when the input had to be
 * read rather than taken verbatim (surface it as a warning, never as an
 * error). `ok: false` is the single ask-for-a-fix shape: `expected` names the
 * canonical form and `hint` names the one call to make. Callers render those
 * two rather than composing wording of their own, which is what keeps one kind
 * answering the same way on every surface.
 */

/**
 * Why a value was asked about, as one closed word per refusal. The `hint`
 * is for the model; this is for the operator: it carries no part of the
 * input, so a surface can log it beside the field name, and every surface
 * names the same refusal the same way.
 */
export const AGENT_INPUT_REFUSAL_REASON = {
  /** No reading: the spelling names nothing of this kind. */
  unrecognized: "unrecognized",
  /** Two or more readings, and the input does not say which. */
  ambiguous: "ambiguous",
  /** A reading, outside the bounds the field allows. */
  outOfRange: "out_of_range",
  /** A reading the surface does not hold or accept. */
  notAdmitted: "not_admitted",
  /** A required value that was not sent, or sent as a placeholder. */
  missing: "missing",
  /** A JSON type the field cannot hold in any spelling. */
  wrongType: "wrong_type",
  /** Longer than the field holds. */
  tooLong: "too_long",
  /** A property the input does not declare. */
  unknownParameter: "unknown_parameter",
  /** Readable on its own, refused together with another input. */
  conflict: "conflict",
  /** A cursor that does not decode: invented, or cut short. */
  malformedCursor: "malformed_cursor",
  /** A cursor that decodes but was issued for another call. */
  foreignCursor: "foreign_cursor",
  /** A cursor ours, for a state that no longer exists. */
  expiredCursor: "expired_cursor",
} as const;

export type AgentInputRefusalReason =
  (typeof AGENT_INPUT_REFUSAL_REASON)[keyof typeof AGENT_INPUT_REFUSAL_REASON];

const REFUSAL_REASONS: ReadonlySet<string> = new Set(
  Object.values(AGENT_INPUT_REFUSAL_REASON),
);

/** Whether a string read off the wire is one of the closed reasons. */
export const isAgentInputRefusalReason = (
  value: unknown,
): value is AgentInputRefusalReason =>
  typeof value === "string" && REFUSAL_REASONS.has(value);

/** The one ask-for-a-fix shape. */
export type NormalizedAsk = {
  ok: false;
  /** Why, as a closed word an operator can count. */
  reason: AgentInputRefusalReason;
  /** The input as the agent sent it, quoted and bounded. */
  received: string;
  /** The canonical form as a noun phrase: "a calendar date". */
  expected: string;
  /** The corrective call, spelled out. */
  hint: string;
};

export type Normalized<TValue> =
  { ok: true; value: TValue; note?: string } | NormalizedAsk;

/** Wire values carry matter content and personal data, so an echo back to the
 *  model is bounded to the length of a spelling. */
const MAX_RECEIVED_CHARS = 80;

/** The input as one quoted token: what the agent sent, ready to drop into a
 *  sentence once `excerpt` has bounded it. */
const spellInput = (input: unknown): string => {
  // A function or a symbol has no JSON spelling, so it is named by its type
  // rather than stringified into "[object Object]".
  const spelled =
    typeof input === "function" || typeof input === "symbol"
      ? undefined
      : JSON.stringify(input);
  return input === undefined ? "undefined" : (spelled ?? `a ${typeof input}`);
};

/** Half of a surrogate pair that a cut left at either end. */
const CUT_CHARACTER = /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu;

const excerpt = (spelling: string, from = 0): string => {
  const end = from + MAX_RECEIVED_CHARS;
  const shown = spelling.slice(from, end).replace(CUT_CHARACTER, "");
  return `${from > 0 ? "…" : ""}${shown}${end < spelling.length ? "…" : ""}`;
};

const describeInput = (input: unknown): string => excerpt(spellInput(input));

/** Where an excerpt of two different spellings starts so that it shows where
 *  they part: at the beginning if that is near enough. */
const differenceStart = (one: string, other: string): number => {
  let index = 0;
  while (index < one.length && one[index] === other[index]) {
    index += 1;
  }
  return index < MAX_RECEIVED_CHARS ? 0 : index - MAX_RECEIVED_CHARS / 2;
};

export const readValue = <TValue>(value: TValue): Normalized<TValue> => ({
  ok: true,
  value,
});

/**
 * The canonical value, plus the "read X as Y" note when the agent's spelling
 * was not already the canonical one. That sentence is spelled here alone, so
 * every kind reports a coercion the same way. `canonical` overrides how the
 * result is rendered in the note, for a kind whose canonical spelling is not
 * the JSON form of its value.
 */
export const readValueAs = <TValue>(
  input: unknown,
  value: TValue,
  canonical: string = spellInput(value),
): Normalized<TValue> => {
  const received = spellInput(input);
  if (received === canonical) {
    return { ok: true, value };
  }
  const from = differenceStart(received, canonical);
  return {
    ok: true,
    value,
    note: `Read ${excerpt(received, from)} as ${excerpt(canonical, from)}.`,
  };
};

export const askForFix = ({
  input,
  expected,
  hint,
  reason,
}: {
  input: unknown;
  expected: string;
  hint: string;
  reason: AgentInputRefusalReason;
}): NormalizedAsk => ({
  ok: false,
  reason,
  received: describeInput(input),
  expected,
  hint,
});

/** The ask as one sentence, for a caller whose issue shape carries a message
 *  beside the hint. */
export const askSentence = (ask: NormalizedAsk): string =>
  `${ask.received} is not ${ask.expected}.`;

/**
 * The input read as no value at all.
 *
 * An optional filter the agent is not setting still arrives filled in: `"any"`,
 * `"-"`, the nil uuid, `9999-12-31` as an open bound. Each of those means "not
 * filtering", and asking about it would send the model back to delete a value
 * it only wrote because the schema had a slot. Only a reader that can see a
 * placeholder returns this, and only on inputs the caller marked optional; the
 * caller drops the property and surfaces `note` as a warning.
 */
export type NormalizedAbsent = {
  ok: "absent";
  /** The input as the agent sent it, quoted and bounded. */
  received: string;
  note: string;
};

/** A reader's outcome on an optional input, where a placeholder is no value. */
export type NormalizedOptional<TValue> = Normalized<TValue> | NormalizedAbsent;

/** The absent outcome, with the one "read X as no value" sentence every kind
 *  reports it with. `reason` says why, when the spelling alone does not. */
export const readAsAbsent = (
  input: unknown,
  reason?: string,
): NormalizedAbsent => {
  const received = describeInput(input);
  return {
    ok: "absent",
    received,
    note:
      reason === undefined
        ? `Read ${received} as no value.`
        : `Read ${received} as no value: ${reason}.`,
  };
};
