import { type ReactNode, useRef, useState } from "react";

import { monitorForElements } from "@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter";
import { combine } from "@atlaskit/pragmatic-drag-and-drop/utils/combine";
import { useTranslations } from "use-intl";

import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { withDropAnnouncementData } from "@/components/drag-and-drop-live-region.logic";
import {
  canMoveToRoot,
  fileTreeDragIds,
} from "@/components/file-tree/file-tree-drop.logic";
import { EntityKindIcon } from "@/components/workspaces/entity-kind-icon";
import { dropTargetForElements } from "@/lib/drag-and-drop/element-registration";

type FileTreeRootDropProps = {
  children: ReactNode;
  className?: string | undefined;
  contentClassName?: string | undefined;
  dragType: string;
  /** Whether a drop can be taken right now. */
  enabled?: boolean | undefined;
  onMove: (ids: string[], folderId: null) => void;
};

/**
 * The place to drop a row that should leave its folder: takes over an existing
 * always-visible row (such as the Files footer or a skill's file heading) only
 * while a nested row is dragged. Because the overlay sits inside that row's
 * own box, nothing reserves dead space at rest and nothing shifts or resizes
 * when a drag starts, ends, or a mutation runs.
 */
export const FileTreeRootDrop = ({
  children,
  className,
  contentClassName,
  dragType,
  enabled = true,
  onMove,
}: FileTreeRootDropProps) => {
  const t = useTranslations();
  const rootBarRef = useRef<HTMLDivElement>(null);
  const [isRootDropTarget, setIsRootDropTarget] = useState(false);
  const [isDragActive, setIsDragActive] = useState(false);
  const name = t("workspaces.copyToMatter.rootFolder");
  const move = useLatestCallback(onMove);
  const showDrop = enabled && isDragActive;
  const showTarget = enabled && isRootDropTarget;
  useExternalSyncEffect(() => {
    if (!enabled) {
      return undefined;
    }
    const element = rootBarRef.current;
    if (!element) {
      return undefined;
    }
    return combine(
      monitorForElements({
        canMonitor: ({ source }) => source.data["type"] === dragType,
        onDragStart: ({ source }) =>
          setIsDragActive(canMoveToRoot(source.data)),
        onDrop: () => {
          setIsDragActive(false);
          setIsRootDropTarget(false);
        },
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
  }, [dragType, enabled, move, name]);

  return (
    <div className={cn("relative", className)} ref={rootBarRef}>
      <div
        aria-hidden={showDrop || undefined}
        className={cn(
          contentClassName,
          showDrop && "pointer-events-none invisible",
        )}
      >
        {children}
      </div>
      {showDrop && (
        <div
          className={cn(
            "text-muted-foreground absolute inset-0 flex items-center gap-2 rounded-sm border border-dashed px-3 text-xs",
            showTarget
              ? "border-primary bg-primary/10 text-foreground"
              : "border-muted-foreground/30 bg-background",
          )}
          data-slot="file-tree-root-drop"
        >
          <EntityKindIcon className="size-3.5 shrink-0" kind="folder" />
          <TruncatedText hint={false}>
            {t("workspaces.filesystem.moveToRoot")}
          </TruncatedText>
        </div>
      )}
    </div>
  );
};
