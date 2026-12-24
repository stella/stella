import { type ReactNode, useId, useRef, useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DialogFormState } from "@stll/ui/dialog";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import {
  ChevronRightIcon,
  FolderPlusIcon,
  GripVerticalIcon,
  PencilIcon,
  XIcon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { MatterIcon } from "@stll/ui/matter-icon";
import {
  Menu,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuTrigger,
} from "@stll/ui/menu";
import { ScrollArea } from "@stll/ui/scroll-area";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { CollectionEmpty } from "@/components/collection-empty";
import { toSearchQuery } from "@/components/collection-empty.logic";
import {
  withDragAnnouncementData,
  withDropAnnouncementData,
} from "@/components/drag-and-drop-live-region.logic";
import { filterMatterPickerItems } from "@/components/matter-picker-search.logic";
import {
  canMoveMatterFolder,
  discardPendingMatterFolder,
  matterFolderMoveDestinations,
  matterFolderPath,
  MAX_FOLDER_NAME_LENGTH,
  reparentPendingMatterFolder,
  resolveMatterTarget,
  selectExistingMatterTarget,
  selectPendingMatterTarget,
  stageMatterFolder,
} from "@/components/matter-target-picker.logic";
import type { MatterTarget } from "@/components/matter-target-picker.logic";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { EntityKindIcon } from "@/components/workspaces/entity-kind-icon";
import { usePermissions } from "@/hooks/use-permissions";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import {
  draggable,
  dropTargetForElements,
} from "@/lib/drag-and-drop/element-registration";
import { notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import {
  useCreateEntities,
  useMoveEntity,
} from "@/lib/workspaces/mutations/entities";
import { workspacesOptions } from "@/lib/workspaces/queries";
import { workspaceFoldersOptions } from "@/lib/workspaces/queries/entities";
import type { WorkspaceFolder } from "@/lib/workspaces/queries/entities";
import { invalidateChangedEntities } from "@/lib/workspaces/queries/entity-refresh.logic";

const MATTER_FOLDER_DRAG_TYPE = "stella.matter-folder-drag";

type MatterFolderDragSource =
  | {
      kind: "existing";
      folderId: string;
      parentId: string | null;
      name: string;
    }
  | {
      kind: "pending";
      parentId: string | null;
      name: string;
    };

type MatterFolderDragData = MatterFolderDragSource & {
  type: typeof MATTER_FOLDER_DRAG_TYPE;
};

type MatterFolderDropTarget = {
  parentId: string | null;
  name: string;
};

const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

const isMatterFolderDragData = (
  data: Record<string | symbol, unknown>,
): data is MatterFolderDragData => {
  if (
    data["type"] !== MATTER_FOLDER_DRAG_TYPE ||
    !isNullableString(data["parentId"]) ||
    typeof data["name"] !== "string"
  ) {
    return false;
  }
  switch (data["kind"]) {
    case "existing":
      return typeof data["folderId"] === "string";
    case "pending":
      return true;
    default:
      return false;
  }
};

const canDropMatterFolder = (
  source: MatterFolderDragData,
  folders: readonly WorkspaceFolder[],
  targetParentId: string | null,
) => {
  switch (source.kind) {
    case "existing":
      return canMoveMatterFolder(folders, source.folderId, targetParentId);
    case "pending":
      return source.parentId !== targetParentId;
    default: {
      source satisfies never;
      return panic(`Unhandled source: ${String(source)}`);
    }
  }
};

type FolderDragDropRowProps = {
  source?: MatterFolderDragSource | undefined;
  target?: MatterFolderDropTarget | undefined;
  folders: readonly WorkspaceFolder[];
  sourceEnabled: boolean;
  targetEnabled: boolean;
  onMove: (source: MatterFolderDragData, targetParentId: string | null) => void;
  children: (options: {
    isDropTarget: boolean;
    dragHandle: ReactNode;
  }) => ReactNode;
};

const FolderDragDropRow = ({
  source,
  target,
  folders,
  sourceEnabled,
  targetEnabled,
  onMove,
  children,
}: FolderDragDropRowProps) => {
  const t = useTranslations();
  const rowRef = useRef<HTMLDivElement>(null);
  const dragHandleRef = useRef<HTMLButtonElement>(null);
  const [isDropTarget, setIsDropTarget] = useState(false);
  const [isMoveMenuOpen, setIsMoveMenuOpen] = useState(false);
  const handleMove = useLatestCallback(onMove);
  const sourceKind = source?.kind;
  const sourceFolderId =
    source?.kind === "existing" ? source.folderId : undefined;
  const sourceParentId = source?.parentId;
  const sourceName = source?.name;
  const targetParentId = target?.parentId;
  const targetName = target?.name;
  const keyboardSourceData = (() => {
    if (source === undefined) {
      return undefined;
    }
    switch (source.kind) {
      case "existing":
        return {
          type: MATTER_FOLDER_DRAG_TYPE,
          kind: "existing",
          folderId: source.folderId,
          parentId: source.parentId,
          name: source.name,
        } as const satisfies MatterFolderDragData;
      case "pending":
        return {
          type: MATTER_FOLDER_DRAG_TYPE,
          kind: "pending",
          parentId: source.parentId,
          name: source.name,
        } as const satisfies MatterFolderDragData;
      default:
        source satisfies never;
        return panic(`Unhandled source: ${String(source)}`);
    }
  })();
  const moveDestinations =
    !isMoveMenuOpen || keyboardSourceData === undefined
      ? []
      : matterFolderMoveDestinations(
          folders,
          keyboardSourceData,
          t("workspaces.copyToMatter.rootFolder"),
        );
  const handleEnabled = sourceEnabled;

  useExternalSyncEffect(() => {
    const element = rowRef.current;
    if (!element) {
      return undefined;
    }

    const registrations: (() => void)[] = [];
    if (
      targetEnabled &&
      targetParentId !== undefined &&
      targetName !== undefined
    ) {
      registrations.push(
        dropTargetForElements({
          element,
          canDrop: ({ source: dragSource }) =>
            isMatterFolderDragData(dragSource.data) &&
            canDropMatterFolder(dragSource.data, folders, targetParentId),
          getData: () =>
            withDropAnnouncementData(
              { folderId: targetParentId },
              { type: "container", name: targetName },
            ),
          onDragEnter: () => setIsDropTarget(true),
          onDragLeave: () => setIsDropTarget(false),
          onDrop: ({ source: dragSource }) => {
            setIsDropTarget(false);
            if (
              !isMatterFolderDragData(dragSource.data) ||
              !canDropMatterFolder(dragSource.data, folders, targetParentId)
            ) {
              return;
            }
            handleMove(dragSource.data, targetParentId);
          },
        }),
      );
    }

    const dragHandle = dragHandleRef.current;
    if (
      handleEnabled &&
      sourceKind !== undefined &&
      sourceParentId !== undefined &&
      sourceName !== undefined &&
      dragHandle !== null
    ) {
      registrations.push(
        draggable({
          element,
          dragHandle,
          getInitialData: () =>
            withDragAnnouncementData(
              sourceKind === "existing"
                ? {
                    type: MATTER_FOLDER_DRAG_TYPE,
                    kind: "existing",
                    folderId: sourceFolderId,
                    parentId: sourceParentId,
                    name: sourceName,
                  }
                : {
                    type: MATTER_FOLDER_DRAG_TYPE,
                    kind: "pending",
                    parentId: sourceParentId,
                    name: sourceName,
                  },
              sourceName,
            ),
        }),
      );
    }

    if (registrations.length === 0) {
      return undefined;
    }
    return () => {
      for (const cleanup of registrations) {
        cleanup();
      }
    };
  }, [
    folders,
    handleMove,
    handleEnabled,
    sourceFolderId,
    sourceKind,
    sourceName,
    sourceParentId,
    targetEnabled,
    targetName,
    targetParentId,
  ]);

  const dragHandle =
    source === undefined ? null : (
      <Menu onOpenChange={setIsMoveMenuOpen}>
        <MenuTrigger
          disabled={!handleEnabled}
          render={
            <Button
              aria-label={t("workspaces.copyToMatter.moveFolder")}
              className={cn(
                "ms-auto shrink-0 touch-none",
                handleEnabled && "cursor-grab active:cursor-grabbing",
              )}
              ref={dragHandleRef}
              size="icon-xs"
              tooltip={t("workspaces.copyToMatter.dragFolder")}
              variant="outline"
            />
          }
        >
          <GripVerticalIcon className="size-3.5" />
        </MenuTrigger>
        <MenuPopup align="end" className="w-56">
          <MenuGroupLabel>
            {t("workspaces.copyToMatter.moveFolderTo")}
          </MenuGroupLabel>
          {keyboardSourceData === undefined
            ? null
            : moveDestinations.map((destination) => (
                <MenuItem
                  key={destination.parentId ?? "root"}
                  onClick={() =>
                    handleMove(keyboardSourceData, destination.parentId)
                  }
                >
                  <EntityKindIcon className="size-4 shrink-0" kind="folder" />
                  <TruncatedText render={<BidiText as="span" />}>
                    {destination.name}
                  </TruncatedText>
                </MenuItem>
              ))}
        </MenuPopup>
      </Menu>
    );

  return <div ref={rowRef}>{children({ isDropTarget, dragHandle })}</div>;
};

type FolderSelectionButtonProps = {
  name: string;
  selected: boolean;
  onSelect: () => void;
};

const FolderSelectionButton = ({
  name,
  selected,
  onSelect,
}: FolderSelectionButtonProps) => (
  <Button
    className="min-w-0 flex-1"
    focusRing="inside"
    onClick={onSelect}
    variant="plain"
  >
    <span
      className={cn(
        "hover:bg-accent flex w-full min-w-0 items-center gap-1 rounded-sm px-2 py-1 text-sm",
        selected && "bg-accent",
      )}
    >
      <EntityKindIcon className="size-4 shrink-0" kind="folder" />
      <TruncatedText render={<BidiText as="span" />}>{name}</TruncatedText>
    </span>
  </Button>
);

/**
 * Handles the case where the user types a new folder name in the picker. The
 * folder is created here, just before the caller's write (copy, move, save),
 * and the matter's folder tree is refreshed.
 *
 * Returns a `Result` whose value is a `ResolvedMatterTarget`:
 * - `workspaceId`: the chosen matter, unchanged from the input.
 * - `parentId`: the selected folder to write into. This is the newly created
 *   folder id when it remains selected, or the later existing selection.
 *   `null` means the matter root.
 * The error branch carries the failed folder creation; nothing was written.
 *
 * Callers must replace a `pending` target with the resolved one, or a retry
 * after a failed write creates the folder again; the folder is kept on
 * failure since an empty folder beats a duplicate.
 */
export const useResolveMatterTarget = () => {
  const createEntities = useCreateEntities();
  const queryClient = useQueryClient();

  return async (target: MatterTarget) => {
    const resolved = await resolveMatterTarget(
      target,
      async ({ workspaceId, parentId, name }) =>
        await createEntities.mutateAsync({
          type: "manual-input",
          kind: "folder",
          workspaceId,
          parentId,
          name,
        }),
    );
    if (target.type === "pending" && Result.isOk(resolved)) {
      // Not awaited: the active folder-tree query refetches on invalidation,
      // and the caller's write must not wait behind it.
      detached(
        invalidateChangedEntities({
          queryClient,
          workspaceId: target.workspaceId,
          entityIds: [],
        }),
        "matter-target-picker.invalidate-folders",
      );
    }
    return resolved;
  };
};

type MatterTargetPickerProps = {
  value: MatterTarget | null;
  onChange: (target: MatterTarget | null) => void;
  /** Hide one matter from the options (e.g. the source of a copy). */
  excludeWorkspaceId?: string | undefined;
  /** Offer a folder picker for the selected matter. Defaults to true. */
  showFolderPicker?: boolean | undefined;
};

/**
 * Shared "pick a matter (and optionally a folder in it)" control. Matter rows
 * show the matter icon in its colour, the list filters as you type, and
 * matters arrive ordered by most recent activity (the workspaces endpoint
 * sorts by lastActivityAt).
 */
export const MatterTargetPicker = ({
  value,
  onChange,
  excludeWorkspaceId,
  showFolderPicker = true,
}: MatterTargetPickerProps) => {
  const t = useTranslations();
  const id = useId();
  const [search, setSearch] = useState("");
  const searchFieldRef = useRef<HTMLInputElement>(null);
  const activeOrganizationId = useAuthenticatedUser().activeOrganizationId;
  const dataQuery = useQuery(workspacesOptions(activeOrganizationId));
  const dataView = queryView(dataQuery);
  useQueryViewError(dataView, "MatterTargetPicker:query");
  const data = dataView.type === "items" ? dataView.items : undefined;

  // The endpoint returns matters ordered by most recent activity; keep that
  // order so the matter the user just touched is on top.
  const matters = data
    ? data.workspaces.filter((w) => w.id !== excludeWorkspaceId)
    : [];

  const selectedMatter =
    value === null
      ? undefined
      : matters.find((workspace) => workspace.id === value.workspaceId);
  const visibleMatters = filterMatterPickerItems({
    getClientLabel: (workspace) => workspace.client?.displayName ?? "",
    items: matters,
    query: toSearchQuery(search),
    selectedId: selectedMatter?.id,
  });

  return (
    <div className="space-y-4">
      <QueryViewFeedback view={dataView} />
      <div className="space-y-2">
        <Label htmlFor={`${id}-search`}>
          {t("workspaces.copyToMatter.targetMatter")}
        </Label>
        <Input
          id={`${id}-search`}
          ref={searchFieldRef}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t("inspector.matterPicker.searchPlaceholder")}
          type="search"
          value={search}
        />
        <ScrollArea
          className={cn(
            "border-border rounded-md border",
            showFolderPicker && value !== null ? "h-20" : "h-48",
          )}
        >
          <div className="p-1">
            {(() => {
              if (data === undefined) {
                return null;
              }
              if (visibleMatters.length === 0) {
                return (
                  <div className="p-2">
                    <CollectionEmpty
                      filters={null}
                      elsewhere={null}
                      layout="inline"
                      noRecords={t("workspaces.copyToMatter.noOtherMatters")}
                      search={{
                        query: toSearchQuery(search),
                        onClear: () => setSearch(""),
                        field: searchFieldRef,
                      }}
                    />
                  </div>
                );
              }
              return visibleMatters.map((workspace) => {
                const isSelected = value?.workspaceId === workspace.id;
                return (
                  <Button
                    className="block w-full"
                    focusRing="inside"
                    key={workspace.id}
                    variant="plain"
                    onClick={() => {
                      if (value?.workspaceId === workspace.id) {
                        onChange(selectExistingMatterTarget(value, null));
                        return;
                      }
                      onChange({
                        type: "existing",
                        workspaceId: workspace.id,
                        parentId: null,
                      });
                    }}
                  >
                    <span
                      className={cn(
                        "hover:bg-accent flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-sm",
                        isSelected && "bg-accent",
                      )}
                    >
                      <MatterIcon
                        className="size-4 shrink-0"
                        matter={workspace}
                      />
                      <TruncatedText
                        className="flex-1"
                        render={<BidiText as="span" />}
                      >
                        {workspace.name}
                      </TruncatedText>
                      {workspace.client?.displayName !== undefined && (
                        <TruncatedText
                          className="text-muted-foreground max-w-32 shrink-0 text-xs"
                          render={<BidiText as="span" />}
                        >
                          {workspace.client.displayName}
                        </TruncatedText>
                      )}
                    </span>
                  </Button>
                );
              });
            })()}
          </div>
        </ScrollArea>
      </div>

      {showFolderPicker && value !== null && (
        <div
          aria-labelledby={`${id}-folder`}
          className="space-y-2"
          role="group"
        >
          <Label id={`${id}-folder`} render={<span />}>
            {t("workspaces.copyToMatter.targetFolder")}
          </Label>
          {/* Keyed by matter so expansion and the new-folder draft cannot
              carry over to a different matter's tree. */}
          <FolderPicker
            key={value.workspaceId}
            onChange={onChange}
            value={value}
          />
        </div>
      )}
    </div>
  );
};

type FolderPickerProps = {
  value: MatterTarget;
  onChange: (target: MatterTarget) => void;
};

type FolderDraft =
  { type: "create"; name: string } | { type: "edit"; name: string };

const FolderPicker = ({ value, onChange }: FolderPickerProps) => {
  const t = useTranslations();
  const canCreate = usePermissions({ entity: ["create"] });
  const canMove = usePermissions({ entity: ["update"] });
  const moveEntity = useMoveEntity();
  const workspaceId = value.workspaceId;
  const {
    data: folders,
    isLoading,
    isError,
  } = useQuery(workspaceFoldersOptions(workspaceId));

  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(
    new Set(),
  );
  /** `null` while the new-folder row is a button or staged preview. */
  const [folderDraft, setFolderDraft] = useState<FolderDraft | null>(null);
  /** Set by Escape so the blur that follows unmounting does not stage the draft. */
  const draftCancelledRef = useRef(false);

  /** Reveal a destination and every ancestor that can otherwise hide it. */
  const expandFolderPath = (folderId: string | null) => {
    if (folders === undefined) {
      return;
    }
    const path = matterFolderPath(folders, folderId);
    if (path.length === 0) {
      return;
    }
    setExpandedFolders((previous) => new Set([...previous, ...path]));
  };

  const moveFolder = useLatestCallback(
    (source: MatterFolderDragData, targetParentId: string | null) => {
      switch (source.kind) {
        case "pending": {
          if (value.type !== "pending") {
            return;
          }
          onChange(reparentPendingMatterFolder(value, targetParentId));
          expandFolderPath(targetParentId);
          return;
        }
        case "existing": {
          if (
            folders === undefined ||
            !canMoveMatterFolder(folders, source.folderId, targetParentId)
          ) {
            return;
          }
          expandFolderPath(targetParentId);
          moveEntity.mutate(
            {
              workspaceId,
              entityId: source.folderId,
              parentId: targetParentId,
            },
            {
              onError: (error) => {
                notifyUserError(error, t("errors.actionFailed"));
              },
            },
          );
          return;
        }
      }
    },
  );

  if (isError) {
    return (
      <div className="border-border h-60 max-h-[35dvh] rounded-md border p-2">
        <p className="text-destructive text-sm">{t("errors.actionFailed")}</p>
      </div>
    );
  }

  if (isLoading || folders === undefined) {
    return (
      <div className="border-border h-60 max-h-[35dvh] rounded-md border p-2">
        <p className="text-muted-foreground text-sm">{t("common.loading")}</p>
      </div>
    );
  }

  const childrenByParentId = new Map<string | null, WorkspaceFolder[]>();
  const EMPTY_FOLDERS: readonly WorkspaceFolder[] = [];
  for (const folder of folders) {
    const bucket = childrenByParentId.get(folder.parentId);
    if (bucket) {
      bucket.push(folder);
    } else {
      childrenByParentId.set(folder.parentId, [folder]);
    }
  }
  const rootFolders = childrenByParentId.get(null) ?? EMPTY_FOLDERS;
  const pendingFolder = value.type === "pending" ? value : null;
  const selectedExistingParentId = (() => {
    if (value.type === "existing") {
      return value.parentId;
    }
    if (value.selection.type === "existing") {
      return value.selection.parentId;
    }
    return undefined;
  })();

  const toggleExpand = (folderId: string) => {
    setExpandedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(folderId)) {
        next.delete(folderId);
      } else {
        next.add(folderId);
      }
      return next;
    });
  };

  /**
   * Stage a folder under whatever is selected now; it is created on submit.
   * Runs on Enter and on blur, so a name typed straight before clicking the
   * dialog's submit button is not dropped. An empty name closes the input.
   */
  const stageFolder = () => {
    if (folderDraft === null) {
      return;
    }
    const name = folderDraft.name.trim();
    if (name === "") {
      setFolderDraft(null);
      return;
    }
    switch (folderDraft.type) {
      case "create": {
        const staged = stageMatterFolder(value, name);
        if (staged === null) {
          return;
        }
        onChange(staged);
        expandFolderPath(staged.parentId);
        break;
      }
      case "edit": {
        if (pendingFolder === null) {
          return;
        }
        onChange({ ...pendingFolder, name });
        break;
      }
    }
    setFolderDraft(null);
  };

  /**
   * The folder about to be created: the draft input while its name is typed,
   * then the staged row. Both are the same thing at different moments, so one
   * node renders them and the preview cannot sit somewhere the folder will not.
   */
  const newFolderDraft = (() => {
    if (folderDraft !== null) {
      return (
        <Input
          aria-label={t("workspaces.newFolder")}
          autoFocus
          className="h-7 min-w-0 flex-1 px-2 text-sm"
          maxLength={MAX_FOLDER_NAME_LENGTH}
          onBlur={(event) => {
            const popup = event.currentTarget.closest<HTMLElement>(
              '[data-slot="dialog-popup"]',
            );
            if (
              popup?.dataset["endingStyle"] !== undefined ||
              (popup &&
                event.relatedTarget &&
                !popup.contains(event.relatedTarget))
            ) {
              return;
            }
            if (draftCancelledRef.current) {
              draftCancelledRef.current = false;
              return;
            }
            stageFolder();
          }}
          onChange={(e) =>
            setFolderDraft({ type: folderDraft.type, name: e.target.value })
          }
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              stageFolder();
            }
          }}
          placeholder={t("workspaces.newFolder")}
          value={folderDraft.name}
        />
      );
    }
    return null;
  })();
  const hasNewFolderSlot = newFolderDraft !== null || pendingFolder !== null;

  /**
   * Called from the two positions that can hold the slot, both keyed off
   * `value.parentId`: the destination the folder will be created in.
   */
  const renderNewFolderSlot = (depth: number) => {
    if (newFolderDraft !== null) {
      return (
        <div
          className="flex items-center gap-1"
          style={{ paddingInlineStart: `${depth * 16 + 8}px` }}
        >
          <span className="w-5 shrink-0 sm:w-4" />
          {newFolderDraft}
        </div>
      );
    }
    if (pendingFolder === null) {
      return null;
    }
    return (
      <FolderDragDropRow
        folders={folders}
        onMove={moveFolder}
        source={{
          kind: "pending",
          parentId: pendingFolder.parentId,
          name: pendingFolder.name,
        }}
        sourceEnabled={!moveEntity.isPending}
        targetEnabled={false}
      >
        {({ dragHandle }) => (
          <div
            className="flex items-center gap-1"
            style={{ paddingInlineStart: `${depth * 16 + 8}px` }}
          >
            <span className="w-5 shrink-0 sm:w-4" />
            <FolderSelectionButton
              name={pendingFolder.name}
              onSelect={() =>
                onChange(selectPendingMatterTarget(pendingFolder))
              }
              selected={pendingFolder.selection.type === "pending"}
            />
            <Button
              aria-label={t("common.edit")}
              className="shrink-0"
              onClick={() => {
                draftCancelledRef.current = false;
                setFolderDraft({
                  type: "edit",
                  name: pendingFolder.name,
                });
              }}
              size="icon-xs"
              variant="muted"
            >
              <PencilIcon className="size-3.5" />
            </Button>
            <Button
              aria-label={t("common.remove")}
              className="shrink-0"
              onClick={() =>
                onChange(discardPendingMatterFolder(pendingFolder))
              }
              size="icon-xs"
              variant="muted"
            >
              <XIcon className="size-3.5" />
            </Button>
            {dragHandle}
          </div>
        )}
      </FolderDragDropRow>
    );
  };

  const newFolderButton =
    canCreate && folderDraft === null && pendingFolder === null ? (
      <Button
        className="block w-full"
        focusRing="inside"
        onClick={() => {
          draftCancelledRef.current = false;
          setFolderDraft({ type: "create", name: "" });
          expandFolderPath(value.parentId);
        }}
        variant="plain"
      >
        <span className="hover:bg-accent text-muted-foreground flex w-full items-center gap-1 rounded-sm px-2 py-1 text-sm">
          <FolderPlusIcon className="size-4 shrink-0" />
          <TruncatedText>{t("workspaces.newFolder")}</TruncatedText>
        </span>
      </Button>
    ) : null;

  const renderFolder = (folder: WorkspaceFolder, depth: number) => {
    const children = childrenByParentId.get(folder.entityId) ?? EMPTY_FOLDERS;
    const hasNestedNewFolderSlot =
      hasNewFolderSlot && value.parentId === folder.entityId;
    const hasChildren = children.length > 0 || hasNestedNewFolderSlot;
    const isExpanded = expandedFolders.has(folder.entityId);
    const isSelected = selectedExistingParentId === folder.entityId;

    return (
      <div key={folder.entityId}>
        <FolderDragDropRow
          folders={folders}
          onMove={moveFolder}
          source={{
            kind: "existing",
            folderId: folder.entityId,
            parentId: folder.parentId,
            name: folder.name,
          }}
          sourceEnabled={canMove && !moveEntity.isPending}
          target={{ parentId: folder.entityId, name: folder.name }}
          targetEnabled={
            (canMove || pendingFolder !== null) && !moveEntity.isPending
          }
        >
          {({ isDropTarget, dragHandle }) => (
            <div
              className={cn(
                "flex items-center gap-1 rounded-sm",
                isDropTarget && "bg-primary/8 ring-primary/40 ring-1",
              )}
              style={{ paddingInlineStart: `${depth * 16 + 8}px` }}
            >
              {hasChildren ? (
                <Button
                  aria-expanded={isExpanded}
                  aria-label={
                    isExpanded
                      ? t("workspaces.importOrganizer.collapseFolder")
                      : t("workspaces.importOrganizer.expandFolder")
                  }
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleExpand(folder.entityId);
                  }}
                  size="icon-2xs"
                  variant="ghost"
                >
                  <DirectionalIcon
                    className={cn(
                      "size-3 transition-transform",
                      isExpanded && "rotate-90",
                    )}
                    flip={!isExpanded}
                    icon={ChevronRightIcon}
                  />
                </Button>
              ) : (
                // As wide as an icon-2xs disclosure, at every pointer.
                <span className="w-5 shrink-0 sm:w-4 pointer-coarse:w-6 sm:pointer-coarse:w-6" />
              )}
              <FolderSelectionButton
                name={folder.name}
                onSelect={() =>
                  onChange(selectExistingMatterTarget(value, folder.entityId))
                }
                selected={isSelected}
              />
              {dragHandle}
            </div>
          )}
        </FolderDragDropRow>
        {hasChildren && isExpanded && (
          <div>
            {children.map((child) => renderFolder(child, depth + 1))}
            {hasNestedNewFolderSlot && renderNewFolderSlot(depth + 1)}
          </div>
        )}
      </div>
    );
  };

  return (
    <ScrollArea className="border-border h-60 max-h-[35dvh] rounded-md border">
      <DialogFormState
        dirty={
          folderDraft !== null &&
          folderDraft.name !== "" &&
          (folderDraft.type === "create" ||
            folderDraft.name !== pendingFolder?.name)
        }
        onDiscard={() => {
          draftCancelledRef.current = true;
          setFolderDraft(null);
        }}
      />
      <div className="p-1">
        <FolderDragDropRow
          folders={folders}
          onMove={moveFolder}
          sourceEnabled={false}
          target={{
            parentId: null,
            name: t("workspaces.copyToMatter.rootFolder"),
          }}
          targetEnabled={
            (canMove || pendingFolder !== null) && !moveEntity.isPending
          }
        >
          {({ isDropTarget }) => (
            <Button
              className="block w-full"
              focusRing="inside"
              onClick={() => onChange(selectExistingMatterTarget(value, null))}
              variant="plain"
            >
              <span
                className={cn(
                  "hover:bg-accent flex w-full items-center gap-1 rounded-sm px-2 py-1 text-sm",
                  selectedExistingParentId === null && "bg-accent",
                  isDropTarget && "bg-primary/8 ring-primary/40 ring-1",
                )}
              >
                <span className="text-muted-foreground">
                  {t("workspaces.copyToMatter.rootFolder")}
                </span>
              </span>
            </Button>
          )}
        </FolderDragDropRow>
        {rootFolders.map((folder) => renderFolder(folder, 0))}
        {value.parentId === null && renderNewFolderSlot(0)}
        {newFolderButton}
      </div>
    </ScrollArea>
  );
};
