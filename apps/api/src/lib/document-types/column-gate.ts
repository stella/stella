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
 *  it mean. The matter can have no such column any more: people may fill in by
 *  hand the one other columns still wait for. */
export type DocumentTypeColumn = {
  propertyId: string | null;
  types: readonly NamedDocumentType[];
};

type ColumnGates = {
  dependencies: readonly { condition: ConditionNode | null }[];
  contents: ReadonlyMap<string, FieldContent>;
  /** Null when no gate can ask for a type. */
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
}: ColumnGates): boolean =>
  dependencies.every(({ condition }) =>
    evaluateGatingCondition(
      condition === null || documentTypes === null
        ? condition
        : inDocumentsWords({ condition, documentTypes, contents }),
      contents,
    ),
  );

/** What a match of the condition does to the column: gives it, or keeps it
 *  from the document. */
type Match = "gives" | "excludes";

const OPPOSITE = {
  gives: "excludes",
  excludes: "gives",
} as const satisfies Record<Match, Match>;

/** What a document has in the column a comparison reads. */
type Answer = { name: string; isDocumentType: boolean };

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
 *
 * Any other single-select column may have been the document type column when
 * the condition was written. There a shared type only gives a column; it never
 * keeps a document from one.
 */
const inDocumentsWords = ({
  condition,
  documentTypes,
  contents,
}: {
  condition: ConditionNode;
  documentTypes: DocumentTypeColumn;
  contents: ColumnGates["contents"];
}): ConditionNode => {
  const { types } = documentTypes;
  const answerIn = (operand: Operand): Answer | null => {
    if (operand.type !== "property") {
      return null;
    }
    const content = contents.get(operand.propertyId);
    return content?.type === "single-select" && content.value
      ? {
          name: content.value,
          isDocumentType: operand.propertyId === documentTypes.propertyId,
        }
      : null;
  };
  const reword = (names: string[], answer: Answer, match: Match): string[] => {
    const isMeant =
      match === "gives"
        ? names.some((name) => isSameDocumentType(types, name, answer.name))
        : answer.isDocumentType &&
          isOnlyAmongDocumentTypes(types, answer.name, names);
    return isMeant ? [answer.name] : names;
  };
  const rewordOperand = (
    operand: Operand,
    answer: Answer,
    match: Match,
  ): Operand =>
    operand.type === "literal" && typeof operand.value === "string"
      ? {
          type: "literal",
          value: reword([operand.value], answer, match).at(0) ?? operand.value,
        }
      : operand;

  const rewordLeaf = (
    node: CompareNode | PredicateNode,
    match: Match,
  ): ConditionNode => {
    if (node.type === "predicate") {
      const answer = answerIn(node.operand);
      return node.op === "in" && answer !== null && node.value !== undefined
        ? { ...node, value: reword([node.value].flat(), answer, match) }
        : node;
    }
    const answer = answerIn(node.left) ?? answerIn(node.right);
    if ((node.op !== "eq" && node.op !== "neq") || answer === null) {
      return node;
    }
    const named = node.op === "eq" ? match : OPPOSITE[match];
    return {
      ...node,
      left: rewordOperand(node.left, answer, named),
      right: rewordOperand(node.right, answer, named),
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
