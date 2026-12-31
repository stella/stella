import {
  documentTypesNamed,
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
  dependencies: readonly {
    dependsOnPropertyId: string;
    condition: ConditionNode | null;
  }[];
  contents: ReadonlyMap<string, FieldContent>;
  /** Null when no gate can ask for a type. */
  documentTypes: DocumentTypeColumn | null;
};

/**
 * Whether a document gets a column: every condition the column waits for holds.
 * A name in a condition gives the column to every document of its type,
 * whichever of the type's names the document was given.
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
        : inDocumentsWords({
            condition,
            types: documentTypes.types,
            contents,
          }),
      contents,
    ),
  );

/**
 * Whether nobody can say if a closed column is for the document: the two have
 * different names, and one of the names means no type. It may have meant the
 * type of the other one before that type was deleted, so an answer the
 * document has in the column stays.
 */
export const isColumnUndecided = (gates: ColumnGates): boolean => {
  const { dependencies, contents, documentTypes } = gates;
  if (!documentTypes?.propertyId) {
    return false;
  }
  const { propertyId, types } = documentTypes;
  const content = contents.get(propertyId);
  if (content?.type !== "single-select" || !content.value) {
    return false;
  }
  const documentName = content.value;
  const meansNoType = (name: string): boolean =>
    documentTypesNamed(types, name).length === 0;
  return (
    dependencies.some(
      ({ condition }) =>
        condition !== null &&
        foldCondition<boolean>(condition, {
          leaf: (node) =>
            namesComparedWith(node, propertyId).some(
              (name) =>
                name !== documentName &&
                (meansNoType(documentName) || meansNoType(name)),
            ),
          group: (_node, children) => children.includes(true),
        }) === true,
    ) && !areColumnGatesOpen(gates)
  );
};

/** The whole names this part of a condition compares the column with. */
const namesComparedWith = (
  node: CompareNode | PredicateNode,
  propertyId: string,
): string[] => {
  const isColumn = (operand: Operand): boolean =>
    operand.type === "property" && operand.propertyId === propertyId;
  const isText = (value: unknown) => typeof value === "string";
  if (node.type === "predicate") {
    return node.op === "in" && isColumn(node.operand)
      ? [node.value].flat().filter(isText)
      : [];
  }
  return (node.op === "eq" || node.op === "neq") &&
    (isColumn(node.left) || isColumn(node.right))
    ? [node.left, node.right]
        .flatMap((operand) =>
          operand.type === "literal" ? [operand.value] : [],
        )
        .filter(isText)
    : [];
};

/** What a match of the condition does to the column: gives it, or keeps it
 *  from the document. */
type Match = "gives" | "excludes";

const OPPOSITE = {
  gives: "excludes",
  excludes: "gives",
} as const satisfies Record<Match, Match>;

/**
 * The condition with each name that gives a column written as the document has
 * it, where both mean one type. Only operators that compare whole names are
 * rewritten; the others read the text as it is.
 *
 * A name that keeps a document from the column stays as it was written. Read
 * as a type, it would close columns when the type takes another name, and a
 * column a document no longer gets loses the answer it has.
 *
 * Any single-select column is read so: it may have been the document type
 * column when the condition was written.
 */
const inDocumentsWords = ({
  condition,
  types,
  contents,
}: {
  condition: ConditionNode;
  types: readonly NamedDocumentType[];
  contents: ColumnGates["contents"];
}): ConditionNode => {
  const nameIn = (operand: Operand): string | null => {
    const content =
      operand.type === "property"
        ? contents.get(operand.propertyId)
        : undefined;
    return content?.type === "single-select" ? content.value : null;
  };
  const reword = (names: string[], documentName: string): string[] =>
    names.some((name) => isSameDocumentType(types, name, documentName))
      ? [documentName]
      : names;
  const rewordOperand = (operand: Operand, documentName: string): Operand =>
    operand.type === "literal" && typeof operand.value === "string"
      ? {
          type: "literal",
          value: reword([operand.value], documentName).at(0) ?? operand.value,
        }
      : operand;

  const rewordLeaf = (
    node: CompareNode | PredicateNode,
    match: Match,
  ): ConditionNode => {
    if (node.type === "predicate") {
      const documentName = nameIn(node.operand);
      return node.op === "in" &&
        match === "gives" &&
        documentName !== null &&
        node.value !== undefined
        ? { ...node, value: reword([node.value].flat(), documentName) }
        : node;
    }
    const documentName = nameIn(node.left) ?? nameIn(node.right);
    const gives =
      (node.op === "eq" && match === "gives") ||
      (node.op === "neq" && match === "excludes");
    return gives && documentName !== null
      ? {
          ...node,
          left: rewordOperand(node.left, documentName),
          right: rewordOperand(node.right, documentName),
        }
      : node;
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
