import type { ExtractionRunScope } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";

type ExtractionRunTargets = {
  entityIds: readonly SafeId<"entity">[] | null | undefined;
  propertyIds: readonly SafeId<"property">[] | null | undefined;
};

/** An empty list restricts a run no more than an absent one. */
export const listOrNull = <T>(
  list: readonly T[] | null | undefined,
): readonly T[] | null =>
  list === null || list === undefined || list.length === 0 ? null : list;

export const extractionRunScope = ({
  entityIds,
  propertyIds,
}: ExtractionRunTargets): ExtractionRunScope => {
  const hasEntities = listOrNull(entityIds) !== null;
  const hasProperties = listOrNull(propertyIds) !== null;
  if (hasEntities && hasProperties) {
    return "cells";
  }
  if (hasProperties) {
    return "properties";
  }
  return hasEntities ? "entities" : "workspace";
};

/** The chosen documents with those of `order` first, as a run works on them. */
export const entityIdsInOrder = (
  entityIds: readonly SafeId<"entity">[] | undefined,
  order: readonly SafeId<"entity">[] | undefined,
): SafeId<"entity">[] | undefined => {
  if (entityIds === undefined || order === undefined) {
    return entityIds === undefined ? undefined : [...entityIds];
  }
  const chosen = new Set(entityIds);
  return [...new Set([...order.filter((id) => chosen.has(id)), ...entityIds])];
};
