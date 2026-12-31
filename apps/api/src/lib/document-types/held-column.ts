import {
  documentTypesNamed,
  isNameOfDocumentType,
  isSameDocumentType,
} from "@stll/api-contract/document-type-names";
import type { NamedDocumentType } from "@stll/api-contract/document-type-names";

/** Whether the type column can give a document a name that means the type. */
export const offersDocumentType = (
  offeredNames: Iterable<string>,
  types: readonly NamedDocumentType[],
  name: string,
): boolean =>
  [...offeredNames].some((offered) => isSameDocumentType(types, offered, name));

export type HeldColumnReason =
  /** The matter offers no name of the type. */
  | { type: "unresolved"; label: string }
  /** The column waits for a name the playbook's type does not have. */
  | { type: "renamed"; label: string; columnsLabel: string }
  /** The name the column waits for is no type's, and no type is known to
   *  have had it. */
  | { type: "nameless"; columnsLabel: string };

type HeldColumnReasonOptions = {
  types: readonly NamedDocumentType[];
  /** The type the column's playbook is for; undefined without one. */
  playbookType: NamedDocumentType | undefined;
  /** The type name the column waits for. */
  typeName: string;
  /** The names the matter's document type column can give a document. */
  offeredNames: Iterable<string>;
};

/**
 * Why a run has to leave a playbook's column as it is, or null. A run follows
 * the condition the column has, and a document that does not match it loses its
 * answer.
 */
export const heldColumnReason = ({
  types,
  playbookType,
  typeName,
  offeredNames,
}: HeldColumnReasonOptions): HeldColumnReason | null => {
  if (
    playbookType === undefined &&
    documentTypesNamed(types, typeName).length === 0
  ) {
    return { type: "nameless", columnsLabel: typeName };
  }
  const isOtherName =
    playbookType !== undefined &&
    !isNameOfDocumentType(types, playbookType, typeName);
  const goesOn =
    offersDocumentType(offeredNames, types, typeName) &&
    !(
      isOtherName && offersDocumentType(offeredNames, types, playbookType.label)
    );
  if (goesOn) {
    return null;
  }
  return isOtherName
    ? {
        type: "renamed",
        label: playbookType.label,
        columnsLabel: typeName,
      }
    : { type: "unresolved", label: playbookType?.label ?? typeName };
};
