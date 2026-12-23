import { type ReactNode, useRef, useState, useSyncExternalStore } from "react";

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

type RootDropDragState =
  { status: "idle" } | { status: "dragging"; over: boolean };

const IDLE_DRAG: RootDropDragState = { status: "idle" };

const createRootDropStore = () => {
  let state: RootDropDragState = IDLE_DRAG;
  const listeners = new Set<() => void>();
  const set = (next: RootDropDragState) => {
    if (
      state.status === next.status &&
      (state.status !== "dragging" ||
        (next.status === "dragging" && state.over === next.over))
    ) {
      return;
    }
    state = next;
    for (const listener of listeners) {
      listener();
    }
  };
  return {
    getSnapshot: () => state,
    set,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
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
  const [store] = useState(createRootDropStore);
  const drag = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    () => IDLE_DRAG,
  );
  const name = t("workspaces.copyToMatter.rootFolder");
  const move = useLatestCallback(onMove);
  const showDrop = enabled && drag.status === "dragging";
  const showTarget = enabled && drag.status === "dragging" && drag.over;
  useExternalSyncEffect(() => {
    if (!enabled) {
      store.set(IDLE_DRAG);
      return undefined;
    }
    const element = rootBarRef.current;
    if (!element) {
      store.set(IDLE_DRAG);
      return undefined;
    }
    const startDrag = ({
      source,
    }: {
      source: { data: Record<string | symbol, unknown> };
    }) =>
      store.set(
        canMoveToRoot(source.data)
          ? { status: "dragging", over: false }
          : IDLE_DRAG,
      );
    const stop = combine(
      monitorForElements({
        canMonitor: ({ source }) => source.data["type"] === dragType,
        onGenerateDragPreview: startDrag,
        onDragStart: startDrag,
        onDrop: () => store.set(IDLE_DRAG),
      }),
      dropTargetForElements({
        element,
        canDrop: ({ source }) =>
          store.getSnapshot().status === "dragging" &&
          source.data["type"] === dragType &&
          canMoveToRoot(source.data),
        getData: () =>
          withDropAnnouncementData({}, { type: "container", name }),
        onDragEnter: () =>
          store.set(
            store.getSnapshot().status === "dragging"
              ? { status: "dragging", over: true }
              : IDLE_DRAG,
          ),
        onDragLeave: () =>
          store.set(
            store.getSnapshot().status === "dragging"
              ? { status: "dragging", over: false }
              : IDLE_DRAG,
          ),
        onDrop: ({ source }) => {
          const wasDragging = store.getSnapshot().status === "dragging";
          store.set(IDLE_DRAG);
          if (!wasDragging) {
            return;
          }
          const ids = fileTreeDragIds(source.data);
          if (ids) {
            move(ids, null);
          }
        },
      }),
    );
    return () => {
      stop();
      store.set(IDLE_DRAG);
    };
  }, [dragType, enabled, move, name, store]);

  return (
    <div className={cn("relative", className)} ref={rootBarRef}>
      <div className={contentClassName} inert={showDrop}>
        {children}
      </div>
      {showDrop && (
        <div
          className={cn(
            "bg-background text-muted-foreground absolute inset-0 flex items-center gap-2 rounded-sm border border-dashed px-3 text-xs",
            showTarget
              ? "border-primary text-foreground"
              : "border-muted-foreground/30",
          )}
          data-slot="file-tree-root-drop"
        >
          {showTarget && (
            <span
              aria-hidden="true"
              className="bg-primary/10 pointer-events-none absolute inset-0 rounded-[inherit]"
            />
          )}
          <EntityKindIcon
            className="relative size-3.5 shrink-0"
            kind="folder"
          />
          <TruncatedText className="relative" hint={false}>
            {t("workspaces.filesystem.moveToRoot")}
          </TruncatedText>
        </div>
      )}
    </div>
  );
};
