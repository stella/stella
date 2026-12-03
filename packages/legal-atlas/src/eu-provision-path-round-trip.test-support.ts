/**
 * The round-trip self-check over a registered path structure: every root
 * shape it can spell, enumerated from its closed table with sample labels,
 * prints an anchor that reads back as the same selection, and stores bytes
 * that decode to it. A path in the shape EU anchors have always had prints
 * exactly the anchor it always had, and any other anchor reads as nothing
 * under the old parser rather than as another provision.
 */
import { isDeepStrictEqual } from "node:util";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import type { ProvisionReference } from "@stll/legal-ast/provision-reference";

import {
  euProvisionAnchor,
  parseEuProvisionAnchor,
} from "./eu-provision-citations";
import {
  euPathAnchor,
  type EuPathLevel,
  type EuPathRoot,
  type EuSelectionData,
  parseEuPathAnchor,
  type ProvisionPathStructure,
} from "./eu-provision-path";
import {
  decodeEuSelectionWire,
  encodeEuSelectionWire,
} from "./provision-path-schema";

/**
 * Labels each root and level is printed with, the first used below depth
 * one; the last numbers are the largest an EU citation identity has held.
 */
export const SAMPLE_LABELS: Readonly<
  Record<string, Readonly<Record<EuPathRoot | EuPathLevel, readonly string[]>>>
> = {
  EU: {
    article: ["1", "5a", "369za", "99999"],
    recital: ["1", "12"],
    annex: ["I", "IV", "IA"],
    appendix: ["1", "A"],
    part: ["I", "A"],
    title: ["II"],
    chapter: ["1"],
    section: ["2"],
    table: ["1"],
    paragraph: ["1", "2a", "9999"],
    subparagraph: ["2"],
    indent: ["3"],
    point: ["1", "a", "iv", "9999"],
  },
};

/** How many levels below a root the enumeration reaches. */
const DEPTH = 3;

type Child = { level: EuPathLevel; label: string };

/** Every path of a structure to `DEPTH`, all labels at depth one, the first below. */
const enumerate = (
  structure: ProvisionPathStructure,
  samples: Readonly<Record<EuPathRoot | EuPathLevel, readonly string[]>>,
): EuSelectionData[] => {
  const paths: EuSelectionData[] = [];
  const walk = (
    root: EuPathRoot,
    label: string,
    parent: EuPathRoot | EuPathLevel,
    children: Child[],
  ) => {
    paths.push({ root, label, children, sentence: null, openEnded: false });
    if (children.length === DEPTH) {
      return;
    }
    for (const level of structure.children[parent]) {
      const labels =
        children.length === 0 ? samples[level] : samples[level].slice(0, 1);
      for (const child of labels) {
        walk(root, label, level, [...children, { level, label: child }]);
      }
    }
  };
  for (const root of structure.roots) {
    for (const label of samples[root]) {
      walk(root, label, root, []);
    }
  }
  return paths;
};

const DIGITS = /^\d+$/u;
const LETTER = /^[a-z]$/u;

/** Which part of the old anchor a child is, if any. */
const legacyKindOf = (
  level: EuPathLevel,
  label: string,
): "paragraph" | "letter" | "number" | null => {
  if (level === "paragraph") {
    return DIGITS.test(label) ? "paragraph" : null;
  }
  if (level !== "point") {
    return null;
  }
  if (LETTER.test(label)) {
    return "letter";
  }
  return DIGITS.test(label) ? "number" : null;
};

/**
 * The reference an EU anchor has always named, for a path in that shape:
 * an article with at most one suffix letter, then optionally a numbered
 * paragraph, a lettered point, and a numbered point (under the lettered
 * one when both are printed); `null` for any other path.
 */
const legacyReferenceOf = (
  selection: EuSelectionData,
): ProvisionReference | null => {
  const article = /^(?<number>\d+)(?<suffix>[a-z]?)$/u.exec(selection.label);
  const groups = article?.groups;
  const section = parseIntegerToken(groups?.["number"], { sign: "unsigned" });
  if (selection.root !== "article" || groups === undefined || section.isErr()) {
    return null;
  }
  const reference: ProvisionReference = {
    unit: "article",
    section: section.value,
    sectionSuffix: groups["suffix"] || null,
    subsection: null,
    letter: null,
    point: null,
    sentence: null,
    openEnded: false,
  };
  const order = ["paragraph", "letter", "number"] as const;
  let reached = -1;
  for (const { level, label } of selection.children) {
    const kind = legacyKindOf(level, label);
    const at = kind === null ? -1 : order.indexOf(kind);
    if (kind === null || at <= reached) {
      return null;
    }
    reached = at;
    if (kind === "paragraph") {
      reference.subsection = label;
    } else if (kind === "letter") {
      reference.letter = label;
    } else {
      reference.point = label;
    }
  }
  return selection.sentence === null ? reference : null;
};

type PathRoundTripFailure = {
  selection: EuSelectionData;
  problem: string;
};

export type PathRoundTripReport = {
  checked: number;
  legacy: number;
  failures: PathRoundTripFailure[];
};

const failureOf = (selection: EuSelectionData): string | null => {
  const anchor = euPathAnchor(selection);
  if (anchor.isErr()) {
    return `unprintable: ${anchor.error.reason}`;
  }
  const read = parseEuPathAnchor(anchor.value);
  if (read.isErr() || !isDeepStrictEqual(read.value, selection)) {
    return `anchor ${anchor.value} does not read back`;
  }
  const stored = encodeEuSelectionWire(selection);
  if (stored.isErr()) {
    return `unencodable: ${stored.error.problem.reason}`;
  }
  const decoded = decodeEuSelectionWire(stored.value);
  if (decoded.isErr() || !isDeepStrictEqual(decoded.value, selection)) {
    return "stored bytes do not decode to it";
  }
  const legacy = legacyReferenceOf(selection);
  if (legacy !== null && euProvisionAnchor(legacy) !== anchor.value) {
    return `legacy anchor ${euProvisionAnchor(legacy)} became ${anchor.value}`;
  }
  if (legacy === null && parseEuProvisionAnchor(anchor.value) !== null) {
    return `the old parser reads ${anchor.value} as another provision`;
  }
  return null;
};

/** The self-check over one registered structure. */
export const pathRoundTripReport = (
  structure: ProvisionPathStructure,
  samples: Readonly<Record<EuPathRoot | EuPathLevel, readonly string[]>>,
): PathRoundTripReport => {
  const failures: PathRoundTripFailure[] = [];
  let legacy = 0;
  const paths = enumerate(structure, samples);
  for (const plain of paths) {
    for (const selection of [plain, { ...plain, sentence: "2" }]) {
      const problem = failureOf(selection);
      if (problem !== null) {
        failures.push({ selection, problem });
      }
      if (legacyReferenceOf(selection) !== null) {
        legacy += 1;
      }
    }
  }
  return { checked: paths.length * 2, legacy, failures };
};
