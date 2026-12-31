import {
  isOnlyAmongDocumentTypes,
  isSameDocumentType,
} from "@stll/api-contract/document-type-names";
import type { NamedDocumentType } from "@stll/api-contract/document-type-names";
import { foldCondition } from "@stll/conditions";
import type {
  CompareNode,
  ConditionNode,
  Operand,
  PredicateNode,
} from "@stll/conditions";

import type { FieldContent } from "@/api/db/schema-validators";
import { evaluateGatingCondition } from "@/api/lib/workflow/utils";

/** The matter's column that says each document's type, and what the names in
 *  it mean. */
export type DocumentTypeColumn = {
  propertyId: string;
  types: readonly NamedDocumentType[];
};

type ColumnGates = {
  dependencies: readonly { condition: ConditionNode | null }[];
  contents: ReadonlyMap<string, FieldContent>;
  /** Null when the matter has no such column, or no gate can ask for it. */
  documentTypes: DocumentTypeColumn | null;
};

/**
 * Whether a document gets a column: every condition the column waits for holds.
 * A condition on the document type means the type, whichever of its names the
 * condition and the document were given.
 */
export const areColumnGatesOpen = ({
  dependencies,
  contents,
  documentTypes,
}: ColumnGates): boolean => {
  const answer =
    documentTypes === null ? undefined : contents.get(documentTypes.propertyId);
  const documentName =
    answer?.type === "single-select" ? answer.value : undefined;
  return dependencies.every(({ condition }) =>
    evaluateGatingCondition(
      condition === null || documentTypes === null || !documentName
        ? condition
        : inDocumentsWords({ condition, documentTypes, documentName }),
      contents,
    ),
  );
};

/** What a match of the condition does to the column: gives it, or keeps it
 *  from the document. */
type Match = "gives" | "excludes";

const OPPOSITE = {
  gives: "excludes",
  excludes: "gives",
} as const satisfies Record<Match, Match>;

/**
 * The condition with each name of the document's type written as the document
 * has it. Only operators that compare whole names are rewritten; the others
 * read the text as it is.
 *
 * A document whose name two types shared may be of either. It gets a column
 * for each of them, and one comparison keeps it from a column only if it
 * excludes both: a column it does not get loses the answer it has. Each
 * comparison is read by itself, so two that exclude one type each still let
 * the document in.
 */
const inDocumentsWords = ({
  condition,
  documentTypes,
  documentName,
}: {
  condition: ConditionNode;
  documentTypes: DocumentTypeColumn;
  documentName: string;
}): ConditionNode => {
  const { types } = documentTypes;
  const reword = (names: string[], match: Match): string[] => {
    const isMeant =
      match === "gives"
        ? names.some((name) => isSameDocumentType(types, name, documentName))
        : isOnlyAmongDocumentTypes(types, documentName, names);
    return isMeant ? [documentName] : names;
  };
  const isTypeColumn = (operand: Operand): boolean =>
    operand.type === "property" &&
    operand.propertyId === documentTypes.propertyId;
  const rewordOperand = (operand: Operand, match: Match): Operand =>
    operand.type === "literal" && typeof operand.value === "string"
      ? {
          type: "literal",
          value: reword([operand.value], match).at(0) ?? operand.value,
        }
      : operand;

  const rewordLeaf = (
    node: CompareNode | PredicateNode,
    match: Match,
  ): ConditionNode => {
    if (node.type === "predicate") {
      return node.op === "in" &&
        isTypeColumn(node.operand) &&
        node.value !== undefined
        ? { ...node, value: reword([node.value].flat(), match) }
        : node;
    }
    if (
      (node.op !== "eq" && node.op !== "neq") ||
      !(isTypeColumn(node.left) || isTypeColumn(node.right))
    ) {
      return node;
    }
    const named = node.op === "eq" ? match : OPPOSITE[match];
    return {
      ...node,
      left: rewordOperand(node.left, named),
      right: rewordOperand(node.right, named),
    };
  };
  // What a match does is known only from the groups around a name, so each
  // part waits to be told.
  const reworded = foldCondition<(match: Match) => ConditionNode>(condition, {
    leaf: (node) => (match) => rewordLeaf(node, match),
    group: (node, children) => (match) => {
      const inside = node.negated === true ? OPPOSITE[match] : match;
      return { ...node, children: children.map((child) => child(inside)) };
    },
  });
  return reworded === null ? condition : reworded("gives");
};
