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
 * The types a name means: those called so today, then those called so before.
 * More than one only where two types shared a name, which older types may. The
 * name then goes on meaning both after one of them is renamed: a document that
 * carries it does not say which of the two was meant. Empty for a name that
 * belongs to no type.
 */
export const documentTypesNamed = <TType extends NamedDocumentType>(
  types: readonly TType[],
  name: string,
): TType[] => {
  const today = types.filter((type) => isDocumentTypeCalled(type, name));
  const before = types.filter(
    (type) =>
      !isDocumentTypeCalled(type, name) &&
      type.formerNames.some((former) => isSameName(former, name)),
  );
  return [...today, ...before];
};

/** Whether the name may mean this type: it is called so, or it was before. */
export const isNameOfDocumentType = <TType extends NamedDocumentType>(
  types: readonly TType[],
  { id }: TType,
  name: string,
): boolean => documentTypesNamed(types, name).some((type) => type.id === id);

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

/**
 * Whether every type `name` may mean is one of those the other names mean, so
 * that no other type can have been meant by it.
 */
export const isOnlyAmongDocumentTypes = (
  types: readonly NamedDocumentType[],
  name: string,
  others: readonly string[],
): boolean => {
  if (others.includes(name)) {
    return true;
  }
  const meant = documentTypesNamed(types, name);
  return (
    meant.length > 0 &&
    meant.every(({ id }) =>
      others.some((other) =>
        documentTypesNamed(types, other).some((type) => type.id === id),
      ),
    )
  );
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
  // Each name once: a stored list can hold today's name already, because
  // `label` may have been written without it.
  const formerNames = [...renamed.formerNames, renamed.label].filter(
    (former, index, names) =>
      !isSameName(former, label) &&
      names.findIndex((name) => isSameName(name, former)) === index,
  );
  return formerNames.length > LIMITS.documentTypeFormerNamesCount
    ? { type: "former-names-full" }
    : { type: "renamed", label, formerNames };
};
