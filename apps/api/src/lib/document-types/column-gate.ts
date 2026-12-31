import { panic } from "better-result";

import type { ConditionNode, Operand } from "@stll/conditions";

import type { FieldContent } from "@/api/db/schema-validators";
import { isSameDocumentType } from "@/api/lib/document-types/type-names";
import type { NamedDocumentType } from "@/api/lib/document-types/type-names";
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

/**
 * The condition with each name of the document's type written as the document
 * has it. Only operators that compare whole names are rewritten; the others
 * read the text as it is.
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
  const reword = (name: string): string =>
    isSameDocumentType(documentTypes.types, name, documentName)
      ? documentName
      : name;
  const isTypeColumn = (operand: Operand): boolean =>
    operand.type === "property" &&
    operand.propertyId === documentTypes.propertyId;
  const rewordOperand = (operand: Operand): Operand =>
    operand.type === "literal" && typeof operand.value === "string"
      ? { type: "literal", value: reword(operand.value) }
      : operand;

  const rewrite = (node: ConditionNode): ConditionNode => {
    switch (node.type) {
      case "group":
        return { ...node, children: node.children.map(rewrite) };
      case "compare":
        return (node.op === "eq" || node.op === "neq") &&
          (isTypeColumn(node.left) || isTypeColumn(node.right))
          ? {
              ...node,
              left: rewordOperand(node.left),
              right: rewordOperand(node.right),
            }
          : node;
      case "predicate":
        return node.op === "in" &&
          isTypeColumn(node.operand) &&
          node.value !== undefined
          ? { ...node, value: [node.value].flat().map(reword) }
          : node;
      default:
        node satisfies never;
        return panic("Unhandled condition", node);
    }
  };
  return rewrite(condition);
};
