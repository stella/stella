// parser-output-unchanged: no parser writes the added kinds of missing text, so every parsed document keeps its output.
// parser-output-unchanged: [case-law-citations] no parser writes the added kinds of missing text, so every parsed document keeps its output.
// parser-output-unchanged: signed indices leave recorded decision fixtures unchanged and the law projection is opt-in.
// parser-output-unchanged: [case-law-citations] fixture citation text and offsets retain their rendered axis.
// parser-output-unchanged: [case-law-citations] list traversal preserves citation order and numeric bounds.
import * as v from "valibot";

// parser-output-unchanged: list operations retain element order, numeric bounds and predicate ordering.
// parser-output-unchanged: [case-law-citations] Only BOE emits the new image marker. Existing citation text and offsets are unchanged.
// parser-output-unchanged: Only the new BOE parser emits inline image markers. Existing text nodes have no kind.
// parser-output-unchanged: the citation target identifier bound keeps its value 32 under its own name.
// parser-output-unchanged: a statute's text may mark a place where words are missing; no parser writes the kind yet and decisions refuse it, so stored output is unchanged.
// parser-output-unchanged: [case-law-citations] the gap kind is written for statutes only; citation extraction reads decisions, which refuse it.
// parser-output-unchanged: [case-law-citations] citation extraction reads the search and rendered texts, which take their own path; only the law reading changed.
// parser-output-unchanged: [cz-uohs] the reader supplies fulltext and every block plainText directly; its stored footnote inlines and replay fixture fields are unchanged.
// parser-output-unchanged: [pl-nsa] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-courts] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-vfgh] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-vwgh] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-bvwg] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-lvwg] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-asylgh] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-ubas] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-uvs] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-verg] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-umse] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-bks] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [cz-ns] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [cz-nss] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [cz-us] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [cz-regional] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [sk-courts] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [sk-us] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [at-findok] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [hu-bhgy] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [uk-fcl] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [pl-kis] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [pl-uokik] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: [us-courtlistener] registered replay fixture fields are unchanged by numeric index normalization.
// parser-output-unchanged: Citation tuples state their existing one-item minimum for schema publication; accepted values are identical.
// parser-output-unchanged: Legislation citations are a new inline variant that no decision parser writes; existing citations validate as before.
// parser-output-unchanged: Only the law reading joins or parts numbers raised in pieces; the stored search text takes its own path as before.
import { pushEach } from "@stll/collections";
import {
  normalizeNumericIndices,
  numericIndicesWithOffsets,
} from "@stll/text-normalize";

import {
  decisionIdentifierSchema,
  reporterCitationIdentifierSchema,
} from "./decision-identifier.js";
import type {
  DecisionIdentifiers,
  ReporterCitationIdentifier,
} from "./decision-identifier.js";

/**
 * The one character that stands where something the text cannot carry is
 * printed: a picture, or words that are missing (`InlineTextGap`).
 */
export const OBJECT_SIGN = "\uFFFC";

/** One object replacement character keeps search offsets independent of the reader locale. */
export const IMAGE_PLACEHOLDER = {
  type: "text",
  kind: "image",
  text: OBJECT_SIGN,
} as const;

/**
 * What is missing at a gap in a statute's text. A closed list: a reader says
 * its own sentence for each kind, in its own language, and no sentence is
 * ever stored. A stored kind this reader does not know reads as `other`, so
 * a gap is never lost to an older reader.
 */
export const TEXT_GAP_KINDS = [
  /** A figure, formula or table the source prints as a picture. */
  "picture",
  /** A table that could not be read reliably. */
  "table",
  /** A formula that plain text cannot show correctly. */
  "formula",
  /** Characters of the source file that cannot be read. */
  "characters",
  /** An article whose beginning or end is not certain. */
  "unclear-boundary",
  /** A part the source offers only as a file of its own. */
  "separate-file",
  /** A part the source states that it does not print. */
  "left-out",
  /** Words that only changed another act, left out by the source. */
  "amends-other-act",
  /** A part the source refers to another publication for. */
  "printed-elsewhere",
  /** The source prints a note in place of the text. */
  "note-only",
  /** The source prints a name and no text, without a reason. */
  "nothing-printed",
  /** The source holds only the title page of the whole act. */
  "title-page-only",
  /** Words the official text itself lacks, in the language it is read in. */
  "missing-in-source",
  /** The same, somewhere in the part the mark stands at: where is not known. */
  "missing-in-source-part",
  /** Words the official text itself lacks, more than half of the act; stands once, before its title. */
  "most-of-act",
  "other",
] as const;

export type TextGapKind = (typeof TEXT_GAP_KINDS)[number];

const isTextGapKind = (kind: string): kind is TextGapKind =>
  TEXT_GAP_KINDS.some((known) => known === kind);

/** The kind a reader shows for one it was handed: its own, or `other`. */
export const readableTextGapKind = (kind: string): TextGapKind =>
  isTextGapKind(kind) ? kind : "other";

export type InlineText = {
  kind?: typeof IMAGE_PLACEHOLDER.kind | undefined;
  type: "text";
  text: string;
  /** True when this text was anonymized by the publishing authority. */
  anonymized?: true | undefined;
};

export type InlineBold = { type: "bold"; children: Inline[] };
export type InlineItalic = { type: "italic"; children: Inline[] };
export type InlineUnderline = { type: "underline"; children: Inline[] };
// parser-output-unchanged: existing parsers emit no declared note marks.
// parser-output-unchanged: [case-law-citations] unmarked superscripts keep their text and offsets.
const superscriptRole = v.optional(v.literal("note-mark"));
export type InlineSuperscript = {
  type: "superscript";
  role?: v.InferOutput<typeof superscriptRole>;
  children: Inline[];
};
export type InlineSubscript = { type: "subscript"; children: Inline[] };
export type InlineLink = { type: "link"; href: string; children: Inline[] };
export type InlineLineBreak = { type: "line-break" };

/** Why the text alone does not settle which decision a reference names. */
export const CITATION_UNRESOLVED_REASONS = [
  "missing-antecedent",
  "ambiguous-antecedent",
  "ambiguous-reporter",
  "authority-barrier",
  "scope-unknown",
  "conflicting-parallels",
] as const;

export type CitationUnresolvedReason =
  (typeof CITATION_UNRESOLVED_REASONS)[number];

/**
 * Which decision a printed reference names, as read from the text alone.
 *
 * `identified` is the reference's own identity, never a database match. An
 * `unresolved` reference says why the text did not settle it, and carries no
 * identifiers, so a reader never links it on a guess.
 */
export type InlineCitationTarget =
  | { status: "identified"; identifiers: DecisionIdentifiers }
  | { status: "unresolved"; reason: CitationUnresolvedReason };

/**
 * One place a pin points at. Endpoints are the digits as printed: a range
 * printed `495–97` ends at `97`, not at a page worked out from it.
 */
export type InlineCitationPinPart = {
  kind: "page" | "paragraph" | "footnote";
  start: string;
  end?: string | undefined;
};

/** Where inside the cited decision a reference points; never its identity. */
export type InlineCitationPin = {
  raw: string;
  parts: readonly [InlineCitationPinPart, ...InlineCitationPinPart[]];
  /** The reporter the pages belong to, when the text establishes one. */
  reporter?: ReporterCitationIdentifier | undefined;
};

/**
 * The legislation series an act is numbered in. EU acts share one series per
 * form, numbered within a year; a Czech act is numbered within its year in
 * the Collection of Laws (Sbírka zákonů) whatever its form.
 */
export const LEGISLATION_SERIES = [
  "eu-regulation",
  "eu-directive",
  "eu-decision",
  "cz-sb",
] as const;

export type LegislationSeries = (typeof LEGISLATION_SERIES)[number];

/**
 * Which act a printed reference names, as read from the text or its link.
 *
 * Year and number are the act's own numbering, never a database id, so a
 * reader resolves them against the legislation corpus rather than trusting a
 * guess. `appliedVersion` is the date of the consolidated version the
 * reference names, and is present only when the reference states one (a
 * consolidated CELEX, an ELI or a Collection link carrying a date); a bare
 * act number says nothing about which version the author read.
 */
export type InlineLegislationTarget = {
  status: "legislation";
  series: LegislationSeries;
  year: number;
  number: number;
  appliedVersion?: { date: string } | undefined;
};

type InlineCitationFields = {
  type: "citation";
  cite: string;
  href?: string | undefined;
  children: Inline[];
};

/**
 * A reference to another authority, as the publisher printed it.
 *
 * `cite` is the printed citation itself, kept out of the character axis
 * exactly like a page anchor's label: the words a reader sees are the
 * children, and the citator reads `cite` from the rendered element. A
 * `href` is present only when the publisher linked the reference.
 */
export type InlineDecisionCitation = InlineCitationFields & {
  target?: InlineCitationTarget | undefined;
  pin?: InlineCitationPin | undefined;
};

/**
 * A reference to an act. It carries no `pin`: a pin locates pages and
 * paragraphs of a decision, and an act's provisions are not either.
 */
export type InlineLegislationCitation = InlineCitationFields & {
  target: InlineLegislationTarget;
  pin?: undefined;
};

export type InlineCitation = InlineDecisionCitation | InlineLegislationCitation;

/**
 * A reporter page boundary at this exact point in the text. Contributes
 * ZERO characters to the plain-text axis: the published page break is
 * typography, not content — it may fall mid-word, and the word must stay
 * whole for search, offsets and copying. Renderers show the label as
 * out-of-band chrome (a margin marker, a tick).
 */
export type InlinePageAnchor = {
  type: "page-anchor";
  /** The page number as printed ("495"). */
  label: string;
  /** Link to the official page scan, when one exists. */
  href?: string | undefined;
};

/** What is known about words missing at one place of a statute's text. */
export type TextGap = {
  kind: TextGapKind;
  /**
   * The address of the missing part itself, where it has one of its own. The
   * act's official text is the document's address and is not repeated here,
   * with one exception: a part on a known page of that PDF is linked to the
   * page (`#page=390`), which the document's address does not name.
   */
  file?: string | undefined;
  /** The page of the official file the missing part stands on. */
  page?: number | undefined;
};

/**
 * A place where a statute's text lacks words its source has.
 *
 * It nests exactly one {@link OBJECT_SIGN}, so the gap takes one character on
 * every text axis in every language, the words on either side are never
 * joined across it, and a reader that does not declare the kind still keeps
 * the sign. Build one with `textGapInline` (`text-gap.ts`).
 */
export type InlineTextGap = TextGap & { type: "gap"; children: Inline[] };

export type Inline =
  | InlineText
  | InlineBold
  | InlineItalic
  | InlineUnderline
  | InlineSuperscript
  | InlineSubscript
  | InlineLink
  | InlineCitation
  | InlineLineBreak
  | InlinePageAnchor
  | InlineTextGap;

/** The inline kinds that nest children. */
export type InlineWithChildren = Extract<Inline, { children: Inline[] }>;

/**
 * Whether an inline kind nests children, per kind.
 *
 * Total over `Inline["type"]`, so a kind added to the union without an
 * entry here is a type error rather than a container silently read as a
 * leaf — which would drop its whole subtree from every text projection.
 */
const INLINE_NESTS_CHILDREN = {
  text: false,
  "line-break": false,
  "page-anchor": false,
  bold: true,
  italic: true,
  underline: true,
  superscript: true,
  subscript: true,
  link: true,
  citation: true,
  gap: true,
} as const satisfies Record<Inline["type"], boolean>;

export const hasInlineChildren = (
  inline: Inline,
): inline is InlineWithChildren => INLINE_NESTS_CHILDREN[inline.type];

/** Whether a stored `type` string names an inline kind this reader knows. */
export const isKnownInlineType = (type: string): boolean =>
  Object.hasOwn(INLINE_NESTS_CHILDREN, type);

/**
 * Declared once and shared by every container branch below: each `v.array`
 * plus `v.lazy` pair is a separate recursive instantiation, and the union
 * has enough container kinds for the duplication to cost real checker time.
 */
const inlineChildrenSchema = v.array(v.lazy(() => inlineSchema));

export const CITATION_PIN_RAW_MAX_LENGTH = 128;
export const CITATION_PIN_MAX_PARTS = 8;
const CITATION_PIN_ENDPOINT_MAX_LENGTH = 16;

/**
 * How many identifiers one citation target in a document may carry: the
 * parallel references a citing text prints for one cited decision, embedded
 * in the stored AST. Not how many identifiers a decision stores.
 */
export const CITATION_TARGET_IDENTIFIER_MAX_COUNT = 32;

const citationTargetSchema: v.GenericSchema<InlineCitationTarget> = v.variant(
  "status",
  [
    v.strictObject({
      status: v.literal("identified"),
      identifiers: v.pipe(
        v.tupleWithRest([decisionIdentifierSchema], decisionIdentifierSchema),
        v.minLength(1),
        v.maxLength(CITATION_TARGET_IDENTIFIER_MAX_COUNT),
      ),
    }),
    v.strictObject({
      status: v.literal("unresolved"),
      reason: v.picklist(CITATION_UNRESOLVED_REASONS),
    }),
  ],
);

const pinEndpointSchema = v.pipe(
  v.string(),
  v.maxLength(CITATION_PIN_ENDPOINT_MAX_LENGTH),
  v.regex(/^\*?\d+$/u),
);

const citationPinPartSchema = v.strictObject({
  kind: v.picklist(["page", "paragraph", "footnote"]),
  start: pinEndpointSchema,
  end: v.optional(pinEndpointSchema),
});

const citationPinSchema: v.GenericSchema<InlineCitationPin> = v.strictObject({
  raw: v.pipe(
    v.string(),
    v.nonEmpty(),
    v.maxLength(CITATION_PIN_RAW_MAX_LENGTH),
  ),
  parts: v.pipe(
    v.tupleWithRest([citationPinPartSchema], citationPinPartSchema),
    v.minLength(1),
    v.maxLength(CITATION_PIN_MAX_PARTS),
  ),
  reporter: v.optional(reporterCitationIdentifierSchema),
});

/**
 * The citation fields both readers share. Strict inside the structured
 * fields, so a malformed target or pin fails the parse instead of being
 * stripped; the outer object keeps the tolerant shape every inline has.
 */
const citationFieldEntries = {
  type: v.literal("citation"),
  cite: v.pipe(v.string(), v.nonEmpty()),
  href: v.optional(v.string()),
  target: v.optional(citationTargetSchema),
  pin: v.optional(citationPinSchema),
};

const actNumberSchema = v.pipe(v.number(), v.integer(), v.minValue(1));

const legislationTargetSchema: v.GenericSchema<InlineLegislationTarget> =
  v.strictObject({
    status: v.literal("legislation"),
    series: v.picklist(LEGISLATION_SERIES),
    year: v.pipe(v.number(), v.integer(), v.minValue(1000), v.maxValue(9999)),
    number: actNumberSchema,
    appliedVersion: v.optional(
      v.strictObject({
        date: v.pipe(v.string(), v.regex(/^\d{4}-\d{2}-\d{2}$/u)),
      }),
    ),
  });

/**
 * A legislation citation's fields: its own variant entry rather than a
 * fourth decision target, because it declares no `pin`. Like every inline
 * object, the reader drops a key it does not declare, so a pin never reaches
 * a parsed legislation citation.
 */
const legislationCitationFieldEntries = {
  type: v.literal("citation"),
  cite: v.pipe(v.string(), v.nonEmpty()),
  href: v.optional(v.string()),
  target: legislationTargetSchema,
};

export const imagePlaceholderTextCheck = v.check(
  (node: InlineText) =>
    node.kind === undefined || node.text === IMAGE_PLACEHOLDER.text,
);
const textInlineSchema = v.pipe(
  v.object({
    type: v.literal("text"),
    text: v.string(),
    kind: v.optional(v.literal(IMAGE_PLACEHOLDER.kind)),
    anonymized: v.optional(v.literal(true)),
  }),
  imagePlaceholderTextCheck,
);

/** The single plain sign a gap nests; any other content is a writer's defect. */
const textGapChildrenSchema: v.GenericSchema<Inline[]> = v.strictTuple([
  v.object({ type: v.literal("text"), text: v.literal(OBJECT_SIGN) }),
]);

const textGapFieldEntries = {
  type: v.literal("gap"),
  // A pattern rather than a URL check, so the rule also reads in JSON Schema.
  file: v.optional(v.pipe(v.string(), v.regex(/^https:\/\/[^\s/]\S*$/u))),
  page: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
  children: textGapChildrenSchema,
};

/** Every inline kind but a gap, over the children a container may nest. */
const inlineBranches = (children: v.GenericSchema<Inline[]>) =>
  [
    textInlineSchema,
    v.object({ type: v.literal("bold"), children }),
    v.object({ type: v.literal("italic"), children }),
    v.object({ type: v.literal("underline"), children }),
    v.object({
      type: v.literal("superscript"),
      role: superscriptRole,
      children,
    }),
    v.object({ type: v.literal("subscript"), children }),
    v.object({
      type: v.literal("link"),
      href: v.string(),
      children,
    }),
    v.object({ ...citationFieldEntries, children }),
    v.object({
      ...legislationCitationFieldEntries,
      children,
    }),
    v.object({ type: v.literal("line-break") }),
    v.object({
      type: v.literal("page-anchor"),
      label: v.string(),
      href: v.optional(v.string()),
    }),
  ] as const;

export const inlineSchema: v.GenericSchema<Inline> = v.variant("type", [
  ...inlineBranches(inlineChildrenSchema),
  v.object({ ...textGapFieldEntries, kind: v.picklist(TEXT_GAP_KINDS) }),
]);

/**
 * An inline of a text that marks no missing words: a decision, a book. Only a
 * statute's stored document may hold a gap, so no other contract declares one.
 */
export const gaplessInlineSchema: v.GenericSchema<Inline> = v.variant("type", [
  ...inlineBranches(v.array(v.lazy(() => gaplessInlineSchema))),
]);

const inlineArraySchema = v.array(v.lazy(() => inlineSchema));

export const isInlineArray = (val: unknown): val is Inline[] =>
  v.is(inlineArraySchema, val);

export const isInline = (val: unknown): val is Inline =>
  v.is(inlineSchema, val);

// A publisher can wrap a recognized call in another raised, styled run.
// A sibling makes the outer run a separate expression.
const isNoteMark = (inline: Inline): boolean => {
  if (inline.type === "superscript" && inline.role === "note-mark") {
    return true;
  }
  if (!hasInlineChildren(inline) || inline.children.length !== 1) {
    return false;
  }
  const child = inline.children.at(0);
  return child !== undefined && isNoteMark(child);
};

/** Characters without width: the law reading prints on over them. */
const INVISIBLE = /\u200B|\u200C|\u200D|\u2060|\uFEFF/gu;
const withoutInvisible = (text: string): string =>
  text.replaceAll(INVISIBLE, "");

/** What may stand between a number and the sign raised behind it. */
const SKIPPED_BEFORE_SCRIPT = {
  law: /[^\S\n\v\f\r\u2028\u2029]|\u200B|\u200C|\u200D|\u2060/u,
  search: /[ \t\r\f]/u,
} as const;

/** Any end of a line: what follows it has no base, and it is never dropped. */
const LINE_BREAK = /[\n\v\f\r\u2028\u2029]/u;

const WHOLE_NUMBER = /^(?:[+⁺\p{Dash}]\s*)?\p{Nd}+$/u;
const DECIMAL = /^\p{Nd}+[.,]\p{Nd}+$/u;
/** A sign, the spaces some publishers print after it, and its number. */
const SIGNED_NUMBER = /^([+⁺\p{Dash}])(\s*)(\p{Nd}+(?:[.,]\p{Nd}+)?)$/u;

/** A decimal below one: no note has the number 0. */
const FRACTION = /^0[.,]/u;
/** The text before a raised number that its base is looked for in. */
const BASE_LENGTH = 120;

const endOf = (parts: readonly string[]): string => {
  let end = "";
  for (let index = parts.length - 1; index >= 0; index--) {
    end = (parts[index] ?? "") + end;
    if (end.length >= BASE_LENGTH) {
      break;
    }
  }
  return withoutInvisible(end.slice(-BASE_LENGTH));
};

/** Ends in a one-letter symbol, or in a word or a bracket holding a digit. */
const endsInNumericBase = (parts: readonly string[]): boolean => {
  const base = endOf(parts).replace(/\s$/u, "");
  const held = /\p{Pe}$/u.test(base)
    ? base
        .split(/\p{Ps}/u)
        .slice(1)
        .at(-1)
    : base.split(/[^\p{L}\p{M}\p{Nd}]/u).at(-1);
  return held !== undefined && (/\p{Nd}/u.test(held) || /^\p{L}$/u.test(held));
};

/**
 * Whether a number raised after a letter or a bracket is a power. "m2" is how
 * a unit is written, and a whole number after a bracket may call a note. A
 * sign makes it a power. "2,6" after a word calls two notes; it is a power of
 * a symbol or of a base that holds a number.
 */
const isPowerOfWord = (before: readonly string[], value: string): boolean =>
  SIGNED_NUMBER.test(value) ||
  (DECIMAL.test(value) && (FRACTION.test(value) || endsInNumericBase(before)));

/**
 * A raised piece that opens with a sign and its number: the number of a power,
 * whatever the piece says behind it ("-0,3 · P", "-1(3e)"). A bracket that
 * closes right behind the number belongs to a note's own number ("-1)").
 */
const OPENS_WITH_SIGNED_NUMBER =
  /^[+⁺\p{Dash}][^\S\n\v\f\r\u2028\u2029]*\p{Nd}(?![\p{Nd}.,]*\s*\))/u;

/** A sign on the line, directly behind a digit: "10-" before a raised "3,5". */
const ENDS_IN_SIGNED_BASE = /\p{Nd}[+⁺\p{Dash}]$/u;
const OPENS_WITH_NUMBER = /^\p{Nd}+(?:[.,]\p{Nd}+)?(?:\s|$)/u;

/**
 * The units whose powers the law prints. A raised digit behind such a power
 * calls a note: "m" with a raised "2" and "1" is a square metre and note 1.
 */
const UNITS_WITH_POWERS: ReadonlySet<string> = new Set([
  "nm",
  "\u00B5m",
  "\u03BCm",
  "mm",
  "cm",
  "dm",
  "m",
  "km",
  "s",
]);
/** The sign and the spaces behind it of a raised number the text goes on after. */
const SIGN_AND_SPACES = /^([+⁺\p{Dash}])(\s*)(\p{Nd}.*)$/su;

/**
 * Whether a number raised behind a printed character is a power by its sign,
 * raised with it or left on the line. Space or a line's start is no base. A
 * sign on the line is the power's behind a digit alone: behind a letter it may
 * be a dash before a note.
 */
const isPowerBySign = (before: readonly string[], text: string): boolean => {
  const base = endOf(before);
  return (
    (/\S$/u.test(base) && OPENS_WITH_SIGNED_NUMBER.test(text)) ||
    (ENDS_IN_SIGNED_BASE.test(base) && OPENS_WITH_NUMBER.test(text))
  );
};

/**
 * Whether a number raised where no digit stands is a power: by its sign behind
 * any character of its line, or behind a letter or a closing bracket, with or
 * without space before it.
 */
const isRaisedPower = (
  before: readonly string[],
  precedingCharacter: string,
  value: string,
): boolean =>
  isPowerBySign(before, value) ||
  (/[\p{L}\p{M}\p{Pe}]/u.test(precedingCharacter) &&
    isPowerOfWord(before, value));

/** A raised or lowered text by its sign, the spaces behind it and the rest. */
const splitSign = (value: string, isLaw: boolean) => {
  const signed =
    SIGNED_NUMBER.exec(value) ??
    (isLaw && OPENS_WITH_SIGNED_NUMBER.test(value)
      ? SIGN_AND_SPACES.exec(value)
      : null);
  const [, sign = "", spaces = "", number = value] = signed ?? [];
  // A break of the line behind the sign is printed, so nothing is taken out.
  return isLaw && LINE_BREAK.test(spaces)
    ? { sign: "", spaces: "", number: value }
    : { sign, spaces, number };
};

/** Whether a raised text is a power by its sign, behind a character on the line. */
const isPowerOnLine = (before: readonly string[], value: string): boolean =>
  !(before.at(-1) ?? "").startsWith("^") && isPowerBySign(before, value);

/** Where a delimiter was put, and how many spaces its number's sign lost. */
type ScriptDelimiter = { at: number; spacesAfterSign: number };

/** A link to a note of the same document calls it, whatever wraps it. */
const isNoteLink = (inline: Inline): boolean =>
  inline.type === "link" && /#note-[^#]*$/u.test(inline.href);

/**
 * The line, or one raised or lowered piece of it. `level` spells the scripts
 * it stands in from the outermost in: "" on the line, "^" raised, "^_"
 * lowered within raised.
 */
type PrintedPiece = { level: string; isOpened: boolean };

const SCRIPT_LEVELS = { superscript: "^", subscript: "_" } as const;

const isEmphasis = (
  inline: Inline,
): inline is Extract<Inline, { type: "bold" | "italic" | "underline" }> =>
  inline.type === "bold" ||
  inline.type === "italic" ||
  inline.type === "underline";

const holdsOnlyWords = (nodes: readonly Inline[]): boolean =>
  nodes.every(
    (node) =>
      node.type === "text" ||
      (isEmphasis(node) && holdsOnlyWords(node.children)),
  );

/** A raised number that is neither a note nor a link's text. */
const isRaisedNumber = (inline: Inline): boolean =>
  inline.type === "superscript" &&
  inline.role !== "note-mark" &&
  holdsOnlyWords(inline.children) &&
  /^\p{Nd}+$/u.test(
    withoutInvisible(flattenInlineText(inline.children, "rendered")),
  );

/** Every inline that prints nothing, each looked at once. */
const withoutPrint = (inlines: readonly Inline[]): ReadonlySet<Inline> => {
  const empty = new Set<Inline>();
  const visit = (inline: Inline): void => {
    if (inline.type === "text") {
      if (withoutInvisible(inline.text) === "") {
        empty.add(inline);
      }
      return;
    }
    if (!hasInlineChildren(inline)) {
      return;
    }
    for (const child of inline.children) {
      visit(child);
    }
    if (inline.children.every((child) => empty.has(child))) {
      empty.add(inline);
    }
  };
  for (const inline of inlines) {
    visit(inline);
  }
  return empty;
};

/**
 * The raised numbers that go on from the one before: "477" and a raised "1"
 * and "4", however many pieces there are, with nothing between them. A link
 * of its own makes a number the call of a note, which stays apart.
 */
const continuedRaisedNumbersOf = (
  inlines: readonly Inline[],
): ReadonlySet<Inline> => {
  const continued = new Set<Inline>();
  const empty = withoutPrint(inlines);
  let isBehindNumber = false;
  const visit = (nodes: readonly Inline[]): void => {
    for (const inline of nodes) {
      if (empty.has(inline)) {
        continue;
      }
      if (isRaisedNumber(inline)) {
        if (isBehindNumber) {
          continued.add(inline);
        }
        isBehindNumber = true;
      } else if (isEmphasis(inline)) {
        visit(inline.children);
      } else {
        isBehindNumber = false;
        if (hasInlineChildren(inline)) {
          visit(inline.children);
          isBehindNumber = false;
        }
      }
    }
  };
  visit(inlines);
  return continued;
};

/** What the end of a run says of the piece behind it. */
type RunEnd = {
  /** The first signs of the run without its spaces, as many as a power needs. */
  opening: string;
  /** Spaces left aside, the last sign is a digit. */
  isDigit: boolean;
  /** Spaces left aside, the run ends with a bracket around words. */
  isWholeBracket: boolean;
  hasOpenBracket: boolean;
};

const OPENING_LENGTH = 3;
const NEW_RUN: Readonly<RunEnd> = {
  opening: "",
  isDigit: false,
  isWholeBracket: false,
  hasOpenBracket: false,
};

/** The end of a run that goes on with `text`, read without the run before it. */
const runEndAfter = (end: Readonly<RunEnd>, text: string): RunEnd => {
  const next = { ...end };
  for (const sign of withoutInvisible(text).replaceAll(/\s/gu, "")) {
    if (next.opening.length < OPENING_LENGTH) {
      next.opening += sign;
    }
    next.isDigit = /\p{Nd}/u.test(sign);
    next.isWholeBracket = next.hasOpenBracket && /\p{Pe}/u.test(sign);
    next.hasOpenBracket =
      /\p{Ps}/u.test(sign) || (next.hasOpenBracket && !/\p{Pe}/u.test(sign));
  }
  return next;
};

const OPENS_WITH_BRACKET = /^\s*\p{Ps}[^\p{Ps}\p{Pe}]*\p{Pe}/u;

/**
 * Whether two pieces at one height are one number. Where a digit meets a
 * digit, only a piece that opens with its decimal sign is surely unfinished:
 * a raised ",0" and "2" are one. Raised numbers with nothing between them are
 * joined before (`continuedRaisedNumbersOf`); any other number beside a number
 * stays apart, and so does one behind a space or beside a bracket. A piece that opens with a
 * sign and its number is a second value: "m" with a raised "2" and "-1".
 */
const isOneRun = (
  run: Readonly<RunEnd>,
  last: string,
  after: string,
): boolean => {
  const before = withoutInvisible(last);
  const next = withoutInvisible(after);
  if (run.isWholeBracket || OPENS_WITH_BRACKET.test(next)) {
    return false;
  }
  if (!run.isDigit) {
    return true;
  }
  return (
    !/^\s*(?:[+⁺\p{Dash}]\s*)?\p{Nd}/u.test(next) ||
    (/^[.,]/u.test(before) && /\S$/u.test(before) && /^\p{Nd}/u.test(next))
  );
};

const UNIT_POWER = /^[2-4]$/u;

/**
 * A unit stands by itself: at the start of its text, or behind a number, a
 * slash, a multiplication sign or the dot of a product ("N.m"). The letter of
 * "písm. m" or "lit.m" is none.
 */
const UNIT_AT_END =
  /(?:^\s*|\p{Nd}\s*|[/·⋅×∙•*]\s*|(?:\p{Nd}|(?<!\p{L})\p{L}{1,2})\.)(?<unit>\p{L}{1,2})$/u;
const ONE_DIGIT = /^(?<sign>[+⁺\p{Dash}]?)(?<digit>\p{Nd})$/u;

/** What a raised digit may be the power of, by the text it stands behind. */
type PowerBase = "unit" | "letter" | "other";

const powerBaseOf = (
  base: string,
  { opening }: Readonly<RunEnd>,
): PowerBase => {
  const { digit, sign } = ONE_DIGIT.exec(opening)?.groups ?? {};
  if (digit === undefined) {
    return "other";
  }
  const unit = UNIT_AT_END.exec(base)?.groups?.["unit"] ?? "";
  if (UNITS_WITH_POWERS.has(unit) && (sign !== "" || UNIT_POWER.test(digit))) {
    return "unit";
  }
  return sign !== "" && /\p{L}\s*$/u.test(base) ? "letter" : "other";
};

/** Whether a raised sign opens with a number, bare or in a whole bracket. */
const opensWithNumber = (inline: Inline): boolean =>
  inline.type === "superscript" &&
  holdsOnlyWords(inline.children) &&
  /^(?:\p{Nd}|\p{Ps}\p{Nd}.*\p{Pe})/su.test(
    withoutInvisible(flattenInlineText(inline.children, "rendered")),
  );

type PrintedRunsOptions = {
  /** The text printed so far; only ever added to. */
  parts: readonly string[];
  line: PrintedPiece;
  appendText: (text: string, script?: ScriptDelimiter) => void;
  appendScript: (text: string, raised: boolean) => void;
};

/** Gathers what is printed at one height before it is written as one number. */
const printedRuns = ({
  appendScript,
  appendText,
  line,
  parts,
}: PrintedRunsOptions) => {
  const pending = {
    piece: line,
    text: "",
    end: NEW_RUN,
    lastText: "",
    isContinued: true,
  };
  /** Where the last script and the last note ended, and the link around it. */
  const last: { scriptEnd: number; noteEnd: number; noteLink: Inline | null } =
    { scriptEnd: 0, noteEnd: 0, noteLink: null };
  const appendSpace = (): void => {
    appendText(" ", { at: 0, spacesAfterSign: 0 });
  };
  const endsInDigit = (): boolean => /\p{Nd}$/u.test(endOf(parts));
  const appendInvisible = (text: string): void => {
    if (pending.text.length > 0) {
      pending.text += text;
      return;
    }
    const isBehindNote = last.noteEnd === parts.length;
    appendText(text);
    last.noteEnd = isBehindNote ? parts.length : last.noteEnd;
  };
  const flushRun = (): void => {
    const { isContinued, piece, text } = pending;
    if (text.length === 0) {
      return;
    }
    pending.text = "";
    pending.end = NEW_RUN;
    const isNumber = /^\p{Nd}/u.test(withoutInvisible(text));
    if (isContinued) {
      // Back from a script or a note: its number ends where this one begins.
      if (isNumber && endsInDigit()) {
        appendSpace();
      }
      appendText(text);
      return;
    }
    if (
      isNumber &&
      last.scriptEnd === parts.length &&
      /\p{Pe}$/u.test(endOf(parts))
    ) {
      appendSpace();
    }
    appendScript(text, piece.level.endsWith(SCRIPT_LEVELS.superscript));
    last.scriptEnd = parts.length;
  };
  const print = (text: string, piece: PrintedPiece): void => {
    if (withoutInvisible(text).length === 0) {
      appendInvisible(text);
      return;
    }
    const isSameRun =
      pending.text.length > 0 &&
      (pending.piece === piece ||
        (pending.piece.level === piece.level &&
          isOneRun(pending.end, pending.lastText, text)));
    if (!isSameRun) {
      flushRun();
      pending.isContinued = piece.isOpened;
    }
    if (!isSameRun || pending.piece !== piece) {
      pending.lastText = "";
    }
    pending.piece = piece;
    piece.isOpened = true;
    pending.text += text;
    pending.end = runEndAfter(pending.end, text);
    pending.lastText += text;
  };
  const printNote = (text: string, link: Inline | null): void => {
    if (withoutInvisible(text).length === 0) {
      appendInvisible(text);
      return;
    }
    flushRun();
    // One link to a note calls one note, in however many pieces it is raised.
    const isContinued =
      link !== null && last.noteLink === link && last.noteEnd === parts.length;
    if (!isContinued && endsInDigit() && /^\S/u.test(text)) {
      appendSpace();
    }
    appendText(text);
    last.noteLink = link;
    last.noteEnd = parts.length;
  };
  return {
    flushRun,
    print,
    printNote,
    /** Prints on in the piece printed last. */
    printOn: (): PrintedPiece => pending.piece,
    /** What the raised number printed last, and not yet written, belongs to. */
    lastPowerBase: (): PowerBase =>
      pending.piece.level === SCRIPT_LEVELS.superscript
        ? powerBaseOf(endOf(parts), pending.end)
        : "other",
  };
};

/** The rendered axis keeps offsets; search text marks numeric superscripts. */
export const flattenInlineText = (
  inlines: readonly Inline[],
  projection: "law" | "search" | "rendered" | "validation" = "search",
  renderedOffsets?: number[],
): string => {
  const searchable = projection === "search" || projection === "law";
  const parts: string[] = [];
  let precedingCharacter = "";
  let adjacentNumericSuperscript = false;
  // Only a comparison needs each projected character's rendered position.
  const positions: number[] = [];
  let renderedLength = 0;
  let delimiters = 0;
  const appendText = (text: string, script?: ScriptDelimiter): void => {
    if (text.length === 0) {
      return;
    }
    if (renderedOffsets !== undefined) {
      const spaces = script?.spacesAfterSign ?? 0;
      for (let index = 0; index < text.length; index += 1) {
        let position = index;
        if (script !== undefined && index > script.at) {
          // The delimiter points at its glyph; the sign follows it.
          position += (index > script.at + 1 ? spaces : 0) - 1;
        }
        positions.push(renderedLength + position);
      }
      renderedLength += text.length + (script === undefined ? 0 : spaces - 1);
      delimiters += script === undefined ? 0 : 1;
    }
    parts.push(text);
    if (!searchable) {
      return;
    }
    adjacentNumericSuperscript = false;
    for (let index = text.length - 1; index >= 0; index--) {
      const character = text.charAt(index);
      if (
        SKIPPED_BEFORE_SCRIPT[projection === "law" ? "law" : "search"].test(
          character,
        )
      ) {
        continue;
      }
      precedingCharacter = character;
      return;
    }
  };
  const appendScript = (text: string, raised: boolean) => {
    const value = text.trim();
    const at = text.indexOf(value);
    const before = text.slice(0, at);
    const after = text.slice(at + value.length);
    const law = projection === "law";
    /** Set at the start of a line: no base stands in front of it. */
    const isOnNewLine = law && LINE_BREAK.test(before);

    const shown = law ? withoutInvisible(value) : value;
    const numeric = WHOLE_NUMBER.test(shown);
    let glyph = value;
    let delimited = false;
    if (isOnNewLine) {
      // Written as printed, whatever the line above ends with.
    } else if (
      law &&
      raised &&
      precedingCharacter === "." &&
      /^[oa]$/u.test(value) &&
      /\d\.$/u.test(parts.slice(-2).join("").trimEnd())
    ) {
      glyph = value === "o" ? "º" : "ª";
    } else if (/\p{Nd}/u.test(precedingCharacter) && shown.length > 0) {
      if (law && raised && value === "o") {
        glyph = "°";
      } else {
        delimited =
          (numeric || law) &&
          !(raised && adjacentNumericSuperscript && numeric) &&
          !(raised && /^(?:er|re|e|ème|st|nd|rd|th|º|ª|°)$/iu.test(value));
      }
    } else if (law && raised) {
      delimited = isRaisedPower(parts, precedingCharacter, shown);
    }
    if (delimited) {
      const { sign, spaces, number } = splitSign(value, law);
      // A space raised in front of a power parts nothing on the line; in front
      // of what may be a note it stays: "2024 (1)", "15 2".
      const opening =
        law && raised && isPowerOnLine(parts, shown) ? "" : before;
      renderedLength += before.length - opening.length;
      appendText(`${opening}${raised ? "^" : "_"}${sign}${number}${after}`, {
        at: opening.length,
        spacesAfterSign: spaces.length,
      });
    } else {
      appendText(before + glyph + after);
    }
    // Law text arrives in whole runs: a number beside this one is its own.
    adjacentNumericSuperscript = raised && numeric && !law;
  };
  const line: PrintedPiece = { level: "", isOpened: true };
  const continuedNumbers =
    projection === "law"
      ? continuedRaisedNumbersOf(inlines)
      : new Set<Inline>();
  // Law text reads a number raised in pieces, however they are wrapped, as one.
  const runs = printedRuns({ appendScript, appendText, line, parts });
  const print = (text: string, piece: PrintedPiece): void => {
    if (projection === "law") {
      runs.print(text, piece);
      return;
    }
    appendText(text);
  };
  const walk = (
    nodes: readonly Inline[],
    noteLink: Inline | null = null,
    piece = line,
  ): void => {
    for (const inline of nodes) {
      if (inline.type === "text") {
        print(inline.text, piece);
        continue;
      }
      if (inline.type === "line-break") {
        print(projection === "validation" ? " " : "\n", piece);
        continue;
      }
      if (inline.type === "page-anchor") {
        continue;
      }
      const isNote =
        inline.type === "superscript"
          ? isNoteMark(inline) || (projection === "law" && noteLink !== null)
          : piece !== line && isNoteLink(inline);
      if (searchable && isNote) {
        const text = flattenInlineText(inline.children, "rendered");
        if (projection === "law") {
          runs.printNote(text, noteLink);
          continue;
        }
        if (/\p{Nd}$/u.test(parts.at(-1) ?? "") && /^\S/u.test(text)) {
          appendText(" ", { at: 0, spacesAfterSign: 0 });
        }
        appendText(text);
        continue;
      }
      if (inline.type === "superscript" && projection === "search") {
        appendScript(flattenInlineText(inline.children, "rendered"), true);
        continue;
      }
      const powerBase =
        projection === "law" && piece === line && opensWithNumber(inline)
          ? runs.lastPowerBase()
          : "other";
      if (powerBase === "unit") {
        runs.printNote(flattenInlineText(inline.children, "rendered"), null);
        continue;
      }
      if (powerBase === "other" && continuedNumbers.has(inline)) {
        walk(inline.children, noteLink, runs.printOn());
        continue;
      }
      const isScript =
        inline.type === "superscript" || inline.type === "subscript";
      walk(
        inline.children,
        isNoteLink(inline) ? inline : noteLink,
        isScript && projection === "law"
          ? {
              level: piece.level + SCRIPT_LEVELS[inline.type],
              isOpened: false,
            }
          : piece,
      );
    }
  };
  walk(inlines);
  runs.flushRun();
  const text = parts.join("");
  if (!searchable) {
    return text;
  }
  if (renderedOffsets === undefined) {
    return normalizeNumericIndices(text);
  }
  // Unicode folding inserts carets on the already projected axis. Translate
  // those first, then the AST delimiters. A delimiter points at its glyph.
  const normalized = numericIndicesWithOffsets(text);
  if (delimiters > 0 || normalized.text.length !== text.length) {
    for (let index = 0; index < normalized.text.length; index += 1) {
      const projected = normalized.original(index);
      renderedOffsets.push(positions[projected] ?? projected);
    }
  }
  return normalized.text;
};

/**
 * An inline the persisted reader could not recognise, once degraded.
 * `null` means it carried nothing to keep and is dropped.
 */
type DegradedInline = Inline | null;

/**
 * The persisted counterpart of `inlineSchema`, tolerant of an inline
 * kind this reader does not declare.
 *
 * Same doctrine as a block role: a stored kind this reader does not know
 * is either a newer writer's or a row written past the ingestion
 * boundary, and it names presentation, not content. Failing the whole
 * document over it would take the text down with the presentation, so
 * the reader keeps the characters and loses only the kind — an unknown
 * container collapses to the flattened text of its (recursively read)
 * children, an unknown leaf carrying a string `text` collapses to that
 * text, and anything with neither is dropped. The canonical
 * `inlineSchema` stays strict, so a writer still cannot persist a kind
 * it does not declare, and `persistedAstDegradations` reports what was
 * degraded so a row needing repair stays visible.
 *
 * A kind this reader DOES declare is not tolerated: a malformed `bold`
 * is a defect in what was written, and the parse must still fail.
 */
const degradedInlineSchema: v.GenericSchema<unknown, DegradedInline> = v.pipe(
  v.object({
    type: v.pipe(
      v.string(),
      v.check((type) => !isKnownInlineType(type)),
    ),
    text: v.optional(v.unknown()),
    children: v.optional(v.unknown()),
  }),
  v.transform(({ children, text }): DegradedInline => {
    const nested = v.safeParse(persistedInlineArraySchema, children);
    if (nested.success) {
      return { type: "text", text: flattenInlineText(nested.output) };
    }
    return typeof text === "string" ? { type: "text", text } : null;
  }),
);

const persistedInlineSchema: v.GenericSchema<unknown, DegradedInline> = v.union(
  [
    v.variant("type", [
      textInlineSchema,
      v.object({
        type: v.literal("bold"),
        children: v.lazy(() => persistedInlineArraySchema),
      }),
      v.object({
        type: v.literal("italic"),
        children: v.lazy(() => persistedInlineArraySchema),
      }),
      v.object({
        type: v.literal("underline"),
        children: v.lazy(() => persistedInlineArraySchema),
      }),
      v.object({
        type: v.literal("superscript"),
        role: superscriptRole,
        children: v.lazy(() => persistedInlineArraySchema),
      }),
      v.object({
        type: v.literal("subscript"),
        children: v.lazy(() => persistedInlineArraySchema),
      }),
      v.object({
        type: v.literal("link"),
        href: v.string(),
        children: v.lazy(() => persistedInlineArraySchema),
      }),
      v.object({
        ...citationFieldEntries,
        children: v.lazy(() => persistedInlineArraySchema),
      }),
      v.object({
        ...legislationCitationFieldEntries,
        children: v.lazy(() => persistedInlineArraySchema),
      }),
      v.object({ type: v.literal("line-break") }),
      v.object({
        type: v.literal("page-anchor"),
        label: v.string(),
        href: v.optional(v.string()),
      }),
      v.object({
        ...textGapFieldEntries,
        // A newer writer's kind still says that words are missing.
        kind: v.pipe(
          v.string(),
          v.transform((kind): TextGapKind => readableTextGapKind(kind)),
        ),
      }),
    ]),
    degradedInlineSchema,
  ],
);

/**
 * An inline run read from storage, with every unreadable kind degraded
 * and every empty degradation dropped.
 */
export const persistedInlineArraySchema: v.GenericSchema<unknown, Inline[]> =
  v.pipe(
    v.array(persistedInlineSchema),
    v.transform((inlines) => inlines.filter((inline) => inline !== null)),
  );

/**
 * Every `type` string a raw stored inline run carries, in document order,
 * including nested ones.
 *
 * Reads the raw value rather than the parsed run, because parsing is
 * where an unrecognised kind stops being visible.
 */
const rawInlineShape = v.object({
  type: v.string(),
  kind: v.optional(v.unknown()),
  children: v.optional(v.unknown()),
});

/**
 * The type a raw inline is reported by when this reader does not read it as
 * written: its `type`, or `gap-<kind>` for a gap of an undeclared kind.
 */
const rawInlineType = ({
  kind,
  type,
}: v.InferOutput<typeof rawInlineShape>): string =>
  type === "gap" && typeof kind === "string" && !isTextGapKind(kind)
    ? `${type}-${kind}`
    : type;

export const rawInlineTypes = (raw: unknown): string[] => {
  const nodes = v.safeParse(v.array(v.unknown()), raw);
  if (!nodes.success) {
    return [];
  }
  const types: string[] = [];
  for (const candidate of nodes.output) {
    const node = v.safeParse(rawInlineShape, candidate);
    if (!node.success) {
      continue;
    }
    pushEach(types, [
      rawInlineType(node.output),
      ...rawInlineTypes(node.output.children),
    ]);
  }
  return types;
};
