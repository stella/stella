/**
 * A provision path in an EU regulation or directive: a root (an article, a
 * recital or an annex) with its printed label, and the ordered typed
 * children below it. One provision has one path: each label is stored
 * without its level word or marks (`(a)` is `a`, `Annex IV` is `IV`), the
 * same in every language expression, and each level follows only a parent
 * the closed table below allows.
 *
 * Conventions, decided once for every EU path:
 * - A letter under a numbered point is a `point` nested in that point
 *   (`article 14 / point 1 / point a`), never a separate sub-point level:
 *   EU acts stack points (`point (c)(i)`) and call a point whose parent is
 *   a point a subpoint. The level comes from the reader's evidence, never
 *   from the glyph.
 * - An article's label is whole, its suffix included (`369za`).
 * - An annex keeps the label it is printed with (`I`, `IV`, `IA`), never
 *   turned into a number. An annex printed without a label has no path.
 * - The sentence a citation names is the selection's `sentence`, not a
 *   child level.
 */
import { Result } from "better-result";
import * as v from "valibot";

import { provisionDesignatorSchema } from "@stll/legal-ast/provision-reference";

export const EU_PATH_ROOTS = ["article", "recital", "annex"] as const;
export type EuPathRoot = (typeof EU_PATH_ROOTS)[number];

export const EU_PATH_LEVELS = [
  "part",
  "title",
  "chapter",
  "section",
  "article",
  "paragraph",
  "subparagraph",
  "point",
  "indent",
  "appendix",
  "table",
] as const;
export type EuPathLevel = (typeof EU_PATH_LEVELS)[number];

/** The divisions of an annex, outermost first: each holds only those after it. */
const ANNEX_DIVISIONS = ["part", "title", "chapter", "section"] as const;

/** What an article holds, in an act or in an annex. */
const ARTICLE_CHILDREN = [
  "paragraph",
  "subparagraph",
  "point",
  "indent",
] as const satisfies readonly EuPathLevel[];

/** What an annex, an appendix or a division of one holds besides divisions. */
const ANNEX_CONTENT = [
  "article",
  "paragraph",
  "subparagraph",
  "point",
  "indent",
  "table",
] as const satisfies readonly EuPathLevel[];

/**
 * The closed table of what each root and level may hold directly. A path
 * that steps outside it is refused on encode and decode alike.
 */
const CHILDREN: Readonly<
  Record<EuPathRoot | EuPathLevel, readonly EuPathLevel[]>
> = {
  article: ARTICLE_CHILDREN,
  recital: ["point"],
  annex: [...ANNEX_DIVISIONS, ...ANNEX_CONTENT, "appendix"],
  appendix: [...ANNEX_DIVISIONS, ...ANNEX_CONTENT],
  part: [...ANNEX_DIVISIONS.slice(1), ...ANNEX_CONTENT],
  title: [...ANNEX_DIVISIONS.slice(2), ...ANNEX_CONTENT],
  chapter: [...ANNEX_DIVISIONS.slice(3), ...ANNEX_CONTENT],
  section: ANNEX_CONTENT,
  paragraph: ["subparagraph", "point", "indent"],
  subparagraph: ["point", "indent"],
  point: ["point", "subparagraph", "indent"],
  indent: [],
  table: [],
};

/** At most this many levels below a root, and this many points nested. */
export const MAX_EU_PATH_DEPTH = 8;
const MAX_NESTED_POINTS = 4;

/** An article's label: its number and any suffix (`5`, `1a`, `369za`). */
const ARTICLE_LABEL = /^[1-9]\d{0,3}[a-z]{0,3}$/u;
/** A number as printed for a recital, a paragraph or an ordinal. */
const NUMBER_LABEL = /^[1-9]\d{0,3}$/u;
/** A paragraph's number, with a suffix an amendment inserted (`1a`). */
const PARAGRAPH_LABEL = /^[1-9]\d{0,2}[a-z]{0,2}$/u;
/** A point's label: a number, lower-case letters or a lower-case Roman numeral. */
const POINT_LABEL = /^(?:[1-9]\d{0,2}[a-z]{0,2}|[a-z]{1,4})$/u;
/**
 * A label kept as printed (an annex, an appendix, a division, a table):
 * letters, digits and inner periods, never the separator of an anchor.
 */
const PRINTED_LABEL = /^[\p{L}\p{N}](?:[\p{L}\p{N}.]{0,14}[\p{L}\p{N}])?$/u;

const LABELS: Readonly<Record<EuPathRoot | EuPathLevel, RegExp>> = {
  article: ARTICLE_LABEL,
  recital: NUMBER_LABEL,
  annex: PRINTED_LABEL,
  appendix: PRINTED_LABEL,
  part: PRINTED_LABEL,
  title: PRINTED_LABEL,
  chapter: PRINTED_LABEL,
  section: PRINTED_LABEL,
  table: PRINTED_LABEL,
  paragraph: PARAGRAPH_LABEL,
  subparagraph: NUMBER_LABEL,
  indent: NUMBER_LABEL,
  point: POINT_LABEL,
};

const labelSchema = v.pipe(provisionDesignatorSchema, v.maxLength(16));

const childSchema = v.strictObject({
  level: v.picklist(EU_PATH_LEVELS),
  label: labelSchema,
});

/** An EU path as stored, before its labels and steps are checked. */
export const euPathSchema = v.strictObject({
  root: v.picklist(EU_PATH_ROOTS),
  // Empty only where the publisher prints none: an anonymous annex, refused
  // with its own reason rather than as a damaged path.
  label: v.union([v.literal(""), labelSchema]),
  children: v.pipe(v.array(childSchema), v.maxLength(MAX_EU_PATH_DEPTH)),
});

/** An EU path with what a citation adds: the sentence it names and `and following`. */
export const euSelectionSchema = v.strictObject({
  ...euPathSchema.entries,
  sentence: v.nullable(v.pipe(v.string(), v.regex(NUMBER_LABEL))),
  openEnded: v.boolean(),
});

export type EuPathData = v.InferOutput<typeof euPathSchema>;
export type EuSelectionData = v.InferOutput<typeof euSelectionSchema>;

/** Why a value is no EU path. */
export type EuPathProblem =
  /** Not a path of this shape: a missing, unknown or out-of-range part. */
  | { reason: "schema" }
  /** An annex printed without a label: it has no legal path. */
  | { reason: "anonymous-annex" }
  /** A label its level does not print in this form. */
  | { reason: "label"; level: EuPathRoot | EuPathLevel; label: string }
  /** A level its parent cannot hold. */
  | { reason: "step"; parent: EuPathRoot | EuPathLevel; level: EuPathLevel }
  /** More points nested than any act prints. */
  | { reason: "nesting" };

const labelProblem = (
  level: EuPathRoot | EuPathLevel,
  label: string,
): EuPathProblem | null =>
  LABELS[level].test(label) ? null : { reason: "label", level, label };

/** The one check every reader and writer of an EU path makes. */
export const checkEuSelection = (
  input: unknown,
): Result<EuSelectionData, EuPathProblem> => {
  const parsed = v.safeParse(euSelectionSchema, input);
  if (!parsed.success) {
    return Result.err({ reason: "schema" });
  }
  const selection = parsed.output;
  if (selection.label === "") {
    return Result.err(
      selection.root === "annex"
        ? { reason: "anonymous-annex" }
        : { reason: "schema" },
    );
  }
  const rootLabel = labelProblem(selection.root, selection.label);
  if (rootLabel !== null) {
    return Result.err(rootLabel);
  }
  let parent: EuPathRoot | EuPathLevel = selection.root;
  let points = 0;
  for (const { level, label } of selection.children) {
    if (!CHILDREN[parent].includes(level)) {
      return Result.err({ reason: "step", parent, level });
    }
    const problem = labelProblem(level, label);
    if (problem !== null) {
      return Result.err(problem);
    }
    points = level === "point" ? points + 1 : 0;
    if (points > MAX_NESTED_POINTS) {
      return Result.err({ reason: "nesting" });
    }
    parent = level;
  }
  return Result.ok(selection);
};

/**
 * The segment each root and level prints in an anchor. A point prints
 * `num_` for a number and `pt_` for anything else, so every path in the
 * shape the EU anchors have had (`art_5-par_1-pt_a-num_1`) prints exactly
 * that anchor, and a parent's anchor is a prefix of its child's.
 */
const SEGMENTS: Readonly<
  Record<Exclude<EuPathRoot | EuPathLevel, "point">, string>
> = {
  article: "art",
  recital: "rec",
  annex: "anx",
  appendix: "apx",
  part: "prt",
  title: "tit",
  chapter: "chp",
  section: "sec",
  table: "tbl",
  paragraph: "par",
  subparagraph: "sub",
  indent: "ind",
};

const SEPARATOR = "-";
const NUMBER = /^\d+$/u;

const segmentOf = (level: EuPathRoot | EuPathLevel, label: string): string =>
  level === "point"
    ? `${NUMBER.test(label) ? "num" : "pt"}_${label}`
    : `${SEGMENTS[level]}_${label}`;

/**
 * The citation identity of an EU selection, or why it has none. The
 * sentence it names closes the anchor (`sen_2`); `and following` is not
 * part of it, as it never was.
 */
export const euPathAnchor = (input: unknown): Result<string, EuPathProblem> =>
  checkEuSelection(input).map((selection) =>
    [
      segmentOf(selection.root, selection.label),
      ...selection.children.map(({ level, label }) => segmentOf(level, label)),
      ...(selection.sentence === null ? [] : [`sen_${selection.sentence}`]),
    ].join(SEPARATOR),
  );

const LEVEL_OF_SEGMENT: ReadonlyMap<string, EuPathLevel> = new Map([
  ...EU_PATH_LEVELS.flatMap((level): [string, EuPathLevel][] =>
    level === "point" ? [] : [[SEGMENTS[level], level]],
  ),
  ["num", "point"],
  ["pt", "point"],
]);

const ROOT_OF_SEGMENT: ReadonlyMap<string, EuPathRoot> = new Map([
  ["art", "article"],
  ["rec", "recital"],
  ["anx", "annex"],
]);

/**
 * The selection an anchor names, read back exactly: an anchor that is not
 * the one its selection prints is none (`openEnded` is false, since the
 * anchor never carries it).
 */
export const parseEuPathAnchor = (raw: string): EuSelectionData | null => {
  const segments = raw.split(SEPARATOR).map((segment) => {
    const at = segment.indexOf("_");
    return at < 1
      ? null
      : { name: segment.slice(0, at), label: segment.slice(at + 1) };
  });
  const [first, ...rest] = segments;
  const root = first ? ROOT_OF_SEGMENT.get(first.name) : undefined;
  if (!first || root === undefined) {
    return null;
  }
  const last = rest.at(-1);
  const sentence = last?.name === "sen" ? last.label : null;
  const children: { level: EuPathLevel; label: string }[] = [];
  for (const segment of sentence === null ? rest : rest.slice(0, -1)) {
    const level =
      segment === null ? undefined : LEVEL_OF_SEGMENT.get(segment.name);
    if (segment === null || level === undefined) {
      return null;
    }
    children.push({ level, label: segment.label });
  }
  const selection = {
    root,
    label: first.label,
    children,
    sentence,
    openEnded: false,
  };
  const printed = euPathAnchor(selection);
  return printed.isOk() && printed.value === raw ? selection : null;
};

/** A path structure the per-profile self-check enumerates: its roots and its closed table. */
export type ProvisionPathStructure = {
  roots: readonly EuPathRoot[];
  children: Readonly<Record<EuPathRoot | EuPathLevel, readonly EuPathLevel[]>>;
};

/**
 * Every registered path structure, so the required round-trip test reads
 * each root shape back without anyone adding it there.
 */
export const PROVISION_PATH_STRUCTURES = {
  EU: { roots: EU_PATH_ROOTS, children: CHILDREN },
} as const satisfies Record<string, ProvisionPathStructure>;
