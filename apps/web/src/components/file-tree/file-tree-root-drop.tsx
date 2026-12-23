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
 * The place to drop a row that should leave its folder. It is the last child of
 * the scrolling tree and always takes its height there, so a starting drag
 * moves no row, and the last row can scroll clear of it. While a row is dragged
 * it shows at the bottom edge of the part of the tree in view.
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
        "bg-background sticky bottom-0 z-10 mt-auto pt-1",
        isDragActive ? "visible" : "invisible",
      )}
      data-slot="file-tree-root-drop"
      ref={rootBarRef}
    >
      <div
        className={cn(
          "text-muted-foreground rounded-sm border border-dashed px-3 py-1.5 text-xs",
          isRootDropTarget
            ? "border-primary bg-primary/10 text-foreground"
            : "border-muted-foreground/30",
        )}
      >
        {/* A tree wider than its view keeps the words in sight. */}
        <span className="sticky start-3 inline-flex items-center gap-2">
          <EntityKindIcon className="size-3.5" kind="folder" />
          {t("workspaces.filesystem.moveToRoot")}
        </span>
      </div>
    </div>
  );
};
