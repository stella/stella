import type { RefObject } from "react";

import { combine } from "@atlaskit/pragmatic-drag-and-drop/utils/combine";
import { setCustomNativeDragPreview } from "@atlaskit/pragmatic-drag-and-drop/utils/set-custom-native-drag-preview";
import { useDebouncedCallback } from "use-debounce";
import { useTranslations } from "use-intl";

import {
  useExternalSyncEffect,
  useKeyedState,
  useLatestCallback,
} from "@stll/ui/effects";

import {
  withDragAnnouncementData,
  withDropAnnouncementData,
} from "@/components/drag-and-drop-live-region.logic";
import {
  renderDragPreview,
  renderMultiDragPreview,
} from "@/components/drag-preview";
import type { DragPreviewData } from "@/components/drag-preview";
import {
  fileTreeActionIds,
  fileTreeDragIds,
} from "@/components/file-tree/file-tree-drop.logic";
import {
  draggable,
  dropTargetForElements,
} from "@/lib/drag-and-drop/element-registration";

type DragItem = DragPreviewData & {
  entityId: string;
  parentId: string | null;
  ancestorIds: string[];
};

type FileTreeDragOptions = {
  rowRef: RefObject<HTMLDivElement | null>;
  dragType: string;
  item: DragPreviewData & { entityId: string; parentId: string | null };
  getAncestorIds: (id: string) => string[];
  isFolder: boolean;
  canDrag: boolean;
  canReceive: boolean;
  expanded: boolean;
  onExpand: () => void;
  selectedIds: Set<string>;
  getSelectedItems: (ids: Set<string>) => DragItem[];
  getSelectedDragItems: (ids: Set<string>) => DragPreviewData[];
  canMove: (id: string, ids: string[]) => boolean;
  onMove: (ids: string[]) => void;
};

export const useFileTreeDrag = ({
  rowRef,
  dragType,
  item,
  getAncestorIds,
  isFolder,
  canDrag,
  canReceive,
  expanded,
  onExpand,
  selectedIds,
  getSelectedItems,
  getSelectedDragItems,
  canMove,
  onMove,
}: FileTreeDragOptions) => {
  const t = useTranslations();
  const isTarget = isFolder && canReceive;
  const [active, setActive] = useKeyedState(isTarget, false);
  const isExpanded = useLatestCallback(() => expanded);
  const expand = useLatestCallback(() => {
    if (!expanded) {
      onExpand();
    }
  });
  const scheduleExpand = useDebouncedCallback(expand, 600);

  // The registration survives selection changes and expansion while dragging.
  // Read current metadata at drag start, and current permissions at drop.
  const initialData = useLatestCallback(() => {
    const entityIds = fileTreeActionIds(item.entityId, selectedIds);
    const entities =
      entityIds.length > 1
        ? getSelectedItems(selectedIds)
        : [{ ...item, ancestorIds: getAncestorIds(item.entityId) }];
    return withDragAnnouncementData(
      { type: dragType, ...item, entityIds, entities },
      entityIds.length > 1
        ? t("common.dragAndDrop.selectedItems", { count: entityIds.length })
        : item.name,
      entityIds.length,
    );
  });
  const preview = useLatestCallback((container: HTMLElement) =>
    selectedIds.size > 1 && selectedIds.has(item.entityId)
      ? renderMultiDragPreview(container, getSelectedDragItems(selectedIds))
      : renderDragPreview(container, item),
  );
  const canDrop = useLatestCallback(
    (data: Record<string | symbol, unknown>) => {
      const id = data["entityId"];
      return (
        isTarget &&
        data["type"] === dragType &&
        typeof id === "string" &&
        id !== item.entityId &&
        canMove(id, fileTreeDragIds(data) ?? [id])
      );
    },
  );
  const move = useLatestCallback(onMove);
  const { entityId, name } = item;
  useExternalSyncEffect(() => {
    const element = rowRef.current;
    if (!element || (!canDrag && !isTarget)) {
      return undefined;
    }
    const finish = () => {
      setActive(false);
      scheduleExpand.cancel();
    };
    return combine(
      ...(canDrag
        ? [
            draggable({
              element,
              getInitialData: initialData,
              onGenerateDragPreview: ({ nativeSetDragImage }) => {
                setCustomNativeDragPreview({
                  nativeSetDragImage,
                  render: ({ container }) => preview(container),
                });
              },
            }),
          ]
        : []),
      ...(isTarget
        ? [
            dropTargetForElements({
              element,
              canDrop: ({ source }) => canDrop(source.data),
              getData: () =>
                withDropAnnouncementData(
                  { entityId },
                  { type: "container", name },
                ),
              onDragEnter: () => {
                setActive(true);
                if (!isExpanded()) {
                  scheduleExpand();
                }
              },
              onDragLeave: finish,
              onDrop: ({ source }) => {
                finish();
                const ids = fileTreeDragIds(source.data);
                if (ids && canDrop(source.data)) {
                  move(ids);
                }
              },
            }),
          ]
        : []),
      () => scheduleExpand.cancel(),
    );
  }, [
    rowRef,
    canDrag,
    isTarget,
    initialData,
    preview,
    canDrop,
    entityId,
    name,
    setActive,
    isExpanded,
    scheduleExpand,
    move,
  ]);
  return active;
};
