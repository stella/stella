/**
 * What a stored legislation version is, and whether its publisher window can
 * answer a point-in-time read. One declaration for the database CHECKs, the
 * writer and every reader, so a value added here fails each consumer that has
 * not decided what to do with it.
 */

/** The identity contract selected before a source stores its first version. */
export const LEGISLATION_IDENTITY_MODES = {
  legacy: "legacy-window",
  publisher: "publisher-expression",
} as const;

/** The kind of text a stored version holds. */
export const LEGISLATION_EXPRESSION_KINDS = [
  /** A consolidated wording with a validity window. */
  "consolidation",
  /** The text as first published, next to the consolidations. */
  "promulgated",
  /**
   * The text as first published, of a publisher whose consolidations begin
   * only with the first change: until then this text is the one that applies.
   * It is no consolidation and is never labelled as one.
   */
  "as-published",
  /** A work the publisher keeps as one text with no version history. */
  "unversioned",
] as const;

export type LegislationExpressionKind =
  (typeof LEGISLATION_EXPRESSION_KINDS)[number];

/**
 * Whether the text of a version is the legally binding one, as its source
 * states. An official gazette text can bind while a consolidation of the same
 * act, issued by a public body for information, does not. A source that says
 * nothing is `not-stated`: silence is never read as either answer.
 */
export const LEGISLATION_BINDING_STATUSES = [
  "binding",
  "non-binding",
  "not-stated",
] as const;

export type LegislationBindingStatus =
  (typeof LEGISLATION_BINDING_STATUSES)[number];

/** What a version carries when its source makes no statement. */
export const LEGISLATION_BINDING_NOT_STATED =
  "not-stated" satisfies LegislationBindingStatus;

/**
 * Whether the publisher's window places the version in time. `withdrawn` is a
 * tombstone: a version the publisher no longer lists keeps its row and id, is
 * never read as in force, and is restored in place if it is listed again.
 */
export const LEGISLATION_WINDOW_DISPOSITIONS = [
  "effective",
  "never-in-force",
  "invalid-window",
  "withdrawn",
] as const;

export type LegislationWindowDisposition =
  (typeof LEGISLATION_WINDOW_DISPOSITIONS)[number];

/**
 * Why a version that is not effective carries its disposition. An effective
 * version carries no basis: its window is the publisher's, never inferred.
 * `missing-end` is a version its source says has ended, without the day.
 */
export const LEGISLATION_WINDOW_DISPOSITION_BASES = {
  "never-in-force": ["publisher-flag", "replaced-same-day"],
  "invalid-window": [
    "zero-length-window",
    "reversed",
    "missing-start",
    "missing-end",
  ],
  withdrawn: [
    "publisher-unlisted",
    "listed-not-stored",
    "deferred-promulgated",
    "taken-down",
  ],
} as const satisfies Record<
  Exclude<LegislationWindowDisposition, "effective">,
  readonly string[]
>;

export type LegislationWindowDispositionBasis =
  (typeof LEGISLATION_WINDOW_DISPOSITION_BASES)[keyof typeof LEGISLATION_WINDOW_DISPOSITION_BASES][number];

/**
 * Every basis as one tuple. Schema builders need a tuple to keep the literal
 * union; a flattened array widens it. Totality is checked in the test.
 */
export const LEGISLATION_WINDOW_DISPOSITION_BASIS_VALUES = [
  ...LEGISLATION_WINDOW_DISPOSITION_BASES["never-in-force"],
  ...LEGISLATION_WINDOW_DISPOSITION_BASES["invalid-window"],
  ...LEGISLATION_WINDOW_DISPOSITION_BASES.withdrawn,
] as const satisfies readonly LegislationWindowDispositionBasis[];

export const STATED_UNTIL = "stated-until" as const;

/**
 * What every raw end of a version says beside its value. It covers a window
 * that ended and a source's claim that stops, so it asserts no repeal.
 */
export const EXCLUSIVE_END_DESCRIPTION = "exclusive: first day not covered";

/** The same words for a tool's description, which reaches every model. */
export const EXCLUSIVE_END_NOTE = `\`versionValidTo\`, \`windowEnd.on\` are ${EXCLUSIVE_END_DESCRIPTION}.`;

/** The source vouches for the open wording only before this day. */
export type StatedUntil = { type: typeof STATED_UNTIL; on: string };

/** What a version's window says of its end. */
export type LegislationWindowEnd =
  /** Nothing ends it so far. */
  | { type: "open" }
  /** It ends before this day. */
  | { type: "ended"; on: string }
  /** It has ended, on a day its source does not state. */
  | { type: "not-stated" }
  | StatedUntil;

type ClaimWindow = {
  versionValidTo: string | null;
  claimCutoff: string | null;
};

export const openClaimCutoff = ({
  claimCutoff,
  versionValidTo,
}: ClaimWindow) => (versionValidTo === null ? claimCutoff : null);

/**
 * The end of a version's window. A stored end of null alone never says that a
 * version still runs, so whatever names or draws an end reads it from here.
 */
export const legislationWindowEnd = ({
  versionValidTo,
  claimCutoff,
  windowDispositionBasis,
}: ClaimWindow & {
  windowDispositionBasis: LegislationWindowDispositionBasis | null;
}): LegislationWindowEnd => {
  if (versionValidTo !== null) {
    return { type: "ended", on: versionValidTo };
  }
  if (windowDispositionBasis === "missing-end") {
    return { type: "not-stated" };
  }
  return claimCutoff === null
    ? { type: "open" }
    : { type: STATED_UNTIL, on: claimCutoff };
};

export const statedUntilFields = ({
  versionValidTo,
  claimCutoff = null,
  windowDispositionBasis = null,
}: {
  versionValidTo: string | null;
  claimCutoff?: string | null | undefined;
  windowDispositionBasis?: LegislationWindowDispositionBasis | null | undefined;
}) => {
  const windowEnd = legislationWindowEnd({
    versionValidTo,
    claimCutoff,
    windowDispositionBasis,
  });
  return windowEnd.type === STATED_UNTIL ? { windowEnd } : {};
};

export const claimFields = (
  version: ClaimWindow,
): { claimCutoff?: string | undefined } => {
  const claimCutoff = openClaimCutoff(version);
  return claimCutoff === null ? {} : { claimCutoff };
};

/**
 * Whether each kind's window can answer "which text applied then". Total over
 * the kinds, so a kind added above fails to compile here until someone
 * decides. A promulgated text sits next to the consolidation that opens the
 * same day and never answers for it; a text as published has no consolidation
 * beside it inside its own window, so it answers there.
 */
export const LEGISLATION_EXPRESSION_KIND_APPLIES = {
  consolidation: true,
  promulgated: false,
  "as-published": true,
  unversioned: true,
} as const satisfies Record<LegislationExpressionKind, boolean>;

/** The kinds decided applicable above, in declaration order. */
export const LEGISLATION_APPLICABLE_EXPRESSION_KINDS: readonly LegislationExpressionKind[] =
  LEGISLATION_EXPRESSION_KINDS.filter(
    (kind) => LEGISLATION_EXPRESSION_KIND_APPLIES[kind],
  );

/** The one disposition whose window can answer a point-in-time read. */
export const LEGISLATION_APPLICABLE_WINDOW_DISPOSITION =
  "effective" as const satisfies LegislationWindowDisposition;

/** The fields a version carries that decide whether it can apply at all. */
export type LegislationExpressionEligibility = {
  expressionKind: LegislationExpressionKind;
  windowDisposition: LegislationWindowDisposition;
};

/**
 * Whether a version can ever answer a point-in-time read: an effective window
 * of an applicable kind. Every applicability decision starts here; its SQL
 * twin in the API is built from the same declarations, so a date can never
 * be matched against a version this says cannot apply.
 */
export const isEligibleLegislationExpression = ({
  expressionKind,
  windowDisposition,
}: LegislationExpressionEligibility): boolean =>
  windowDisposition === LEGISLATION_APPLICABLE_WINDOW_DISPOSITION &&
  LEGISLATION_APPLICABLE_EXPRESSION_KINDS.includes(expressionKind);

/**
 * Why a point-in-time read has no answer although the Work exists and a
 * version of it opened by the date: that version's publisher window is
 * inconsistent (reversed, zero-length, or without a start or an end), so no
 * text can be said to apply. Distinct from a date the corpus simply does not cover.
 */
export const LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT =
  "publisher-data-inconsistent" as const;

/** The machine-readable code an HTTP read answers the gap with. */
export const LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT_CODE =
  "publisher_window_inconsistent" as const;

/** What every surface says about the gap, word for word. */
export const LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT_MESSAGE =
  "No in-force reading for this date: publisher data inconsistent";

/** One version whose inconsistent window leaves a date without an answer. */
export type LegislationInconsistentVersion = {
  id: string;
  language: string;
  /** The stored window, as the publisher stated it (half-open). */
  versionValidFrom: string | null;
  versionValidTo: string | null;
  claimCutoff: string | null;
  basis: LegislationWindowDispositionBasis | null;
};
