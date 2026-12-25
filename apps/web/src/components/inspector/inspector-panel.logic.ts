import type { FileTab } from "@/components/inspector/inspector-store-types";

export const resolveFileFieldPropertyId = ({
  activeFilePropertyId,
  currentFileFieldIdsByProperty,
  fieldId,
  tabPropertyId,
}: {
  activeFilePropertyId: string | undefined;
  currentFileFieldIdsByProperty: ReadonlyMap<string, string>;
  fieldId: string;
  tabPropertyId: string | undefined;
}): string | undefined => {
  if (tabPropertyId !== undefined) {
    return tabPropertyId;
  }
  if (activeFilePropertyId !== undefined) {
    return activeFilePropertyId;
  }

  for (const [propertyId, currentFieldId] of currentFileFieldIdsByProperty) {
    if (currentFieldId === fieldId) {
      return propertyId;
    }
  }
  return undefined;
};

export const shouldReplaceFileFieldAfterSync = ({
  isFieldIdPinned,
  isSelectedFieldMissing,
  previousCurrentFieldId,
  selectedFieldId,
}: {
  isFieldIdPinned: boolean;
  isSelectedFieldMissing: boolean;
  previousCurrentFieldId: string | undefined;
  selectedFieldId: string;
}): boolean =>
  !isFieldIdPinned &&
  (isSelectedFieldMissing || previousCurrentFieldId === selectedFieldId);

type SyncedFile = Pick<
  FileTab,
  "entityId" | "id" | "propertyId" | "workspaceId"
>;

const syncedFileKey = ({ entityId, id, propertyId, workspaceId }: SyncedFile) =>
  `${workspaceId}:${entityId}:${propertyId ?? id}`;

/**
 * Follows the file across its versions. A version with unsaved text can stand
 * beside another one of the same file, and the later of them adds its own id.
 */
export const fileFieldSyncKey = (tab: SyncedFile, before: SyncedFile[]) => {
  const key = syncedFileKey(tab);
  return before.some((other) => syncedFileKey(other) === key)
    ? `${key}:${tab.id}`
    : key;
};
