import {
  documentTypeHoldingName,
  isSameDocumentTypeName,
} from "@stll/api-contract/document-type-names";
import type { NamedDocumentType } from "@stll/api-contract/document-type-names";

import { LIMITS } from "@/api/lib/limits";

type DocumentTypeRename<TType extends NamedDocumentType> =
  | { type: "renamed"; label: string; formerNames: string[] }
  | { type: "name-taken"; by: TType }
  | { type: "former-names-full" };

/** What a rename stores: the new name, and the old one among the former. */
export const renameDocumentType = <TType extends NamedDocumentType>(
  types: readonly TType[],
  renamed: TType,
  label: string,
): DocumentTypeRename<TType> => {
  // Saving the name a type already has stays possible, also where an older
  // type shares it.
  if (label === renamed.label) {
    return { type: "renamed", label, formerNames: [...renamed.formerNames] };
  }
  const by = documentTypeHoldingName(
    types.filter(({ id }) => id !== renamed.id),
    label,
  );
  if (by !== undefined) {
    return { type: "name-taken", by };
  }
  // Each name once: a stored list can hold today's name already, because
  // `label` may have been written without it.
  const formerNames = [...renamed.formerNames, renamed.label].filter(
    (former, index, names) =>
      !isSameDocumentTypeName(former, label) &&
      names.findIndex((name) => isSameDocumentTypeName(name, former)) === index,
  );
  return formerNames.length > LIMITS.documentTypeFormerNamesCount
    ? { type: "former-names-full" }
    : { type: "renamed", label, formerNames };
};
