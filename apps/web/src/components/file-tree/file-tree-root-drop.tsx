import { useRef, useState } from "react";

import { monitorForElements } from "@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter";
import { combine } from "@atlaskit/pragmatic-drag-and-drop/utils/combine";
import { useTranslations } from "use-intl";

import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { cn } from "@stll/ui/utils";

import { withDropAnnouncementData } from "@/components/drag-and-drop-live-region.logic";
import {
  canMoveToRoot,
  fileTreeDragIds,
} from "@/components/file-tree/file-tree-drop.logic";
import { EntityKindIcon } from "@/components/workspaces/entity-kind-icon";
import { dropTargetForElements } from "@/lib/drag-and-drop/element-registration";

type FileTreeRootDropProps = {
  dragType: string;
  onMove: (ids: string[], folderId: null) => void;
};

/**
 * The place to drop a row that should leave its folder: a strip under the area
 * the tree scrolls in, never inside it. It keeps its height while nothing is
 * dragged, so a starting drag moves no row, the strip lies over none, and the
 * scrolling area's own bottom edge still scrolls the rows during a drag.
 */
export const FileTreeRootDrop = ({
  dragType,
  onMove,
}: FileTreeRootDropProps) => {
  const t = useTranslations();
  const rootBarRef = useRef<HTMLDivElement>(null);
  const [isRootDropTarget, setIsRootDropTarget] = useState(false);
  const [isDragActive, setIsDragActive] = useState(false);
  const name = t("workspaces.copyToMatter.rootFolder");
  const move = useLatestCallback(onMove);
  useExternalSyncEffect(() => {
    const element = rootBarRef.current;
    if (!element) {
      return undefined;
    }
    return combine(
      monitorForElements({
        canMonitor: ({ source }) => source.data["type"] === dragType,
        onDragStart: ({ source }) =>
          setIsDragActive(canMoveToRoot(source.data)),
        onDrop: () => setIsDragActive(false),
      }),
      dropTargetForElements({
        element,
        canDrop: ({ source }) =>
          source.data["type"] === dragType && canMoveToRoot(source.data),
        getData: () =>
          withDropAnnouncementData({}, { type: "container", name }),
        onDragEnter: () => setIsRootDropTarget(true),
        onDragLeave: () => setIsRootDropTarget(false),
        onDrop: ({ source }) => {
          setIsRootDropTarget(false);
          const ids = fileTreeDragIds(source.data);
          if (ids) {
            move(ids, null);
          }
        },
      }),
    );
  }, [dragType, move, name]);

  return (
    <div
      className={cn(
        "text-muted-foreground mt-1 flex shrink-0 items-center gap-2 rounded-sm border border-dashed px-3 py-1.5 text-xs",
        isDragActive ? "visible" : "invisible",
        isRootDropTarget
          ? "border-primary bg-primary/10 text-foreground"
          : "border-muted-foreground/30",
      )}
      data-slot="file-tree-root-drop"
      ref={rootBarRef}
    >
      <EntityKindIcon className="size-3.5" kind="folder" />
      {t("workspaces.filesystem.moveToRoot")}
    </div>
  );
};
