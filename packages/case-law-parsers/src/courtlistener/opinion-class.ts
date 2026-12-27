/**
 * What class of text an opinion's body is, from the row's type and the
 * publisher's own opinion element. Only an explicit dissent is `dissent`; the AST
 * has no distinct concurrence role, so its body remains unclassified.
 */

import type { OpinionType } from "@stll/case-law-parsers/courtlistener/vocabulary";
// parser-output-unchanged: imports the document AST from its package owner
import type { ParagraphRole } from "@stll/legal-ast/document-ast";

type BodyClass = Extract<
  ParagraphRole,
  "argumentation" | "dissent" | "unknown"
>;

type ClassDeclaration = {
  /** `unknown` where the type proves no class. */
  readonly body: BodyClass;
  /** A separate opinion beside the court's, not the principal text. */
  readonly separate: boolean;
};

const ARGUMENTATION = { body: "argumentation", separate: false } as const;
const CONCURRENCE = { body: "unknown", separate: true } as const;
const SEPARATE_DISSENT = { body: "dissent", separate: true } as const;
const PROCEDURAL = { body: "unknown", separate: true } as const;
const UNPROVEN = { body: "unknown", separate: false } as const;

/** Total over the row types. `010combined` holds what the publisher could not split. */
export const ROW_CLASS = {
  "010combined": UNPROVEN,
  "015unamimous": ARGUMENTATION,
  "020lead": ARGUMENTATION,
  "025plurality": ARGUMENTATION,
  "030concurrence": CONCURRENCE,
  "035concurrenceinpart": CONCURRENCE,
  "040dissent": SEPARATE_DISSENT,
  "050addendum": UNPROVEN,
  "060remittitur": PROCEDURAL,
  "070rehearing": PROCEDURAL,
  "080onthemerits": ARGUMENTATION,
  "090onmotiontostrike": UNPROVEN,
  "100trialcourt": UNPROVEN,
} as const satisfies Record<OpinionType, ClassDeclaration>;

/**
 * The opinion-element type values that state a class: Harvard's
 * `<opinion type>` and the anonymized HTML's `opiniontype`. The generic
 * `opinion` proves no class; an undeclared value is an explicit conflict.
 */
export const DOM_OPINION_TYPES = [
  "majority",
  "plurality",
  "unanimous",
  "on-the-merits",
  "concur",
  "concurrence",
  "concurring-in-part-and-dissenting-in-part",
  "dissent",
  "rehearing",
  "remittitur",
  "opinion",
] as const;
type DomOpinionType = (typeof DOM_OPINION_TYPES)[number];
const isDomOpinionType = (value: string): value is DomOpinionType =>
  DOM_OPINION_TYPES.some((known) => known === value);

const DOM_CLASS = {
  majority: ARGUMENTATION,
  plurality: ARGUMENTATION,
  unanimous: ARGUMENTATION,
  "on-the-merits": ARGUMENTATION,
  concur: CONCURRENCE,
  concurrence: CONCURRENCE,
  "concurring-in-part-and-dissenting-in-part": CONCURRENCE,
  dissent: SEPARATE_DISSENT,
  rehearing: PROCEDURAL,
  remittitur: PROCEDURAL,
  opinion: UNPROVEN,
} as const satisfies Record<DomOpinionType, ClassDeclaration>;

export const unrecognizedOpinionType = (
  domType: string | null,
): string | null =>
  domType !== null && !isDomOpinionType(domType) ? domType : null;

const domClass = (domType: string | null): ClassDeclaration | null =>
  domType !== null && isDomOpinionType(domType) ? DOM_CLASS[domType] : null;

type UnitClass = {
  readonly body: BodyClass;
  /** Row and element state different classes. */
  readonly conflict: boolean;
  /** The unit may be read as the principal text, not a separate opinion. */
  readonly principal: boolean;
};

/** The row's first root, a nested opinion, or an additional HTML root wrapper. */
export type UnitPosition = "row" | "nested" | "sibling";

/**
 * A separate declaration excludes court reasoning in every position.
 * A further wrapper cannot establish a second principal opinion.
 */
export const unitClass = (
  rowType: OpinionType,
  domType: string | null,
  position: UnitPosition,
): UnitClass => {
  const dom = domClass(domType);
  const row = ROW_CLASS[rowType];
  if (unrecognizedOpinionType(domType) !== null || position === "sibling") {
    return {
      body: dom?.separate ? dom.body : "unknown",
      conflict: true,
      principal: false,
    };
  }
  if (row.separate && dom === ARGUMENTATION) {
    return { body: "unknown", conflict: true, principal: false };
  }
  if (position === "nested") {
    return {
      body: dom?.body ?? "unknown",
      conflict: false,
      principal: false,
    };
  }
  if (dom === null) {
    return {
      body: row.body,
      conflict: false,
      principal: !row.separate,
    };
  }
  if (row === PROCEDURAL) {
    const expected = rowType === "060remittitur" ? "remittitur" : "rehearing";
    return {
      body: dom.body,
      conflict: domType !== expected && domType !== "opinion",
      principal: false,
    };
  }
  const conflict = row !== UNPROVEN && row !== dom;
  return {
    body: dom.body,
    conflict,
    principal: !conflict && !dom.separate,
  };
};

/**
 * A combined row whose own element states no class has no proven opinion
 * boundary: its blocks are scoped one by one, so no short form resolves
 * across a boundary nobody established.
 */
export const hasUnprovenBoundaries = (
  rowType: OpinionType,
  domType: string | null,
  position: UnitPosition,
): boolean =>
  unrecognizedOpinionType(domType) !== null ||
  position === "sibling" ||
  ((ROW_CLASS[rowType] === PROCEDURAL || domClass(domType) === PROCEDURAL) &&
    unitClass(rowType, domType, position).conflict) ||
  (position === "row" &&
    rowType === "010combined" &&
    (domType === null || domType === "opinion"));
