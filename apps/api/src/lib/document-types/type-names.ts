import { LIMITS } from "@/api/lib/limits";

/**
 * What a document type's name means. A classified document, a playbook's
 * column and a condition each store the name of a type, not its id, so after a
 * rename the names a type had must still lead to it. This module is the one
 * place that says which type a name means; nothing else compares two names.
 */
export type NamedDocumentType = {
  id: string;
  label: string;
  formerNames: readonly string[];
};

/** Names are typed by people: spaces around them and case make no other type. */
const foldName = (name: string): string => name.trim().toLowerCase();

const isSameName = (left: string, right: string): boolean =>
  foldName(left) === foldName(right);

/** Whether the type is called so today, not only before. */
export const isDocumentTypeCalled = (
  { label }: Pick<NamedDocumentType, "label">,
  name: string,
): boolean => isSameName(label, name);

/**
 * The types a name means: those called so today, and only where there is none
 * the one that was called so before. Two types may share today's name, then it
 * means both. Empty for a name that belongs to no type.
 */
export const documentTypesNamed = <TType extends NamedDocumentType>(
  types: readonly TType[],
  name: string,
): TType[] => {
  const current = types.filter((type) => isDocumentTypeCalled(type, name));
  return current.length > 0
    ? current
    : types.filter(({ formerNames }) =>
        formerNames.some((former) => isSameName(former, name)),
      );
};

/**
 * Whether two stored names mean the same type. A name of no type is a name of
 * its own: it is the same as itself, letter by letter, and as nothing else.
 */
export const isSameDocumentType = (
  types: readonly NamedDocumentType[],
  left: string,
  right: string,
): boolean => {
  if (left === right) {
    return true;
  }
  const meant = new Set(documentTypesNamed(types, left).map(({ id }) => id));
  return documentTypesNamed(types, right).some(({ id }) => meant.has(id));
};

type DocumentTypeRename<TType extends NamedDocumentType> =
  | { type: "renamed"; label: string; formerNames: string[] }
  | { type: "name-taken"; by: TType }
  | { type: "former-names-full" };

/**
 * The type another one would take its name from: a name, today's or a former
 * one, leads to one type only.
 */
export const documentTypeHoldingName = <TType extends NamedDocumentType>(
  types: readonly TType[],
  name: string,
): TType | undefined => documentTypesNamed(types, name).at(0);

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
  const formerNames = [...renamed.formerNames, renamed.label].filter(
    (former) => !isSameName(former, label),
  );
  return formerNames.length > LIMITS.documentTypeFormerNamesCount
    ? { type: "former-names-full" }
    : { type: "renamed", label, formerNames };
};
