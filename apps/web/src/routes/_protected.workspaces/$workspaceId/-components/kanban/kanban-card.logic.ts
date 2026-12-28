import {
  getEntityName,
  getFirstFile,
  getInternalPropertyId,
} from "@/components/workspaces/entity-utils";
import type { WorkspaceEntity, WorkspaceField } from "@/lib/types";
import type { KanbanCardDragItem } from "@/routes/_protected.workspaces/$workspaceId/-components/kanban/kanban-selection.logic";

export type KanbanCardMetadataVisibility = {
  showStatus: boolean;
  showPriority: boolean;
  showDueDate: boolean;
};

export const getKanbanCardMetadataVisibility = (
  visibleCardFields: readonly string[],
  isTask: boolean,
): KanbanCardMetadataVisibility => ({
  showStatus:
    !isTask && visibleCardFields.includes(getInternalPropertyId("status")),
  showPriority:
    !isTask && visibleCardFields.includes(getInternalPropertyId("priority")),
  showDueDate:
    !isTask && visibleCardFields.includes(getInternalPropertyId("due-date")),
});

export const getKanbanCardRenameInitialValue = (
  entity: WorkspaceEntity,
  fallbackName: string,
) => {
  const textField = Object.values(entity.fields).find(
    (field): field is WorkspaceField => field?.content.type === "text",
  );
  const textName =
    textField?.content.type === "text" ? textField.content.value.trim() : "";

  return textName || fallbackName;
};

/** What a card carries into a drag, rendered under `subgroupValue`'s lane. */
export const toKanbanCardDragItem = (
  entity: WorkspaceEntity,
  subgroupValue: string | null | undefined,
): KanbanCardDragItem => ({
  entityId: entity.entityId,
  openedAt: entity.updatedAt ?? entity.createdAt,
  fieldIds: Object.fromEntries(
    Object.values(entity.fields).flatMap((field) =>
      field ? [[field.propertyId, field.id]] : [],
    ),
  ),
  name: getEntityName(entity),
  kind: entity.kind,
  mimeType: getFirstFile(entity)?.mimeType ?? null,
  parentId: entity.parentId ?? null,
  subgroupValue,
});
