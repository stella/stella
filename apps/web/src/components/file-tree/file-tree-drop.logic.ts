type DropFolderOptions = {
  isFolder: boolean;
  id: string;
  parentId: string | null;
};

export const fileTreeDropFolder = ({
  isFolder,
  id,
  parentId,
}: DropFolderOptions) => (isFolder ? id : parentId);

export const fileTreeDragIds = (
  data: Record<string | symbol, unknown>,
): string[] | null => {
  const ids = data["entityIds"];
  return Array.isArray(ids) && ids.every((id) => typeof id === "string")
    ? ids
    : null;
};

const hasParentField = (value: unknown): value is { parentId: string | null } =>
  typeof value === "object" &&
  value !== null &&
  "parentId" in value &&
  (value.parentId === null || typeof value.parentId === "string");

export const canMoveToRoot = (data: Record<string | symbol, unknown>) => {
  const entities = data["entities"];
  return Array.isArray(entities) && entities.every(hasParentField)
    ? entities.some((entity) => entity.parentId !== null)
    : typeof data["parentId"] === "string";
};

export const fileTreeActionIds = (
  id: string,
  selectedIds: ReadonlySet<string>,
) => (selectedIds.size > 1 && selectedIds.has(id) ? [...selectedIds] : [id]);
