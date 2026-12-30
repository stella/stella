import { useId, useState } from "react";

import { useTranslations } from "use-intl";

import {
  LIBRARY_COLLECTION_COLORS,
  LIBRARY_COLLECTION_MAX_DEPTH,
  LIBRARY_COLLECTION_NAME_MAX_LENGTH,
  type LibraryCollectionColor,
} from "@stll/api-contract/library";
import { compareCodeUnit } from "@stll/collation";
import { createSearchQueryMatcher } from "@stll/text-normalize/search-query-matcher";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import { DestructiveConfirm } from "@stll/ui/destructive-confirm-dialog";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { useMountEffect } from "@stll/ui/effects";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  FolderPlusIcon,
  InboxIcon,
  LibraryIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  Trash2Icon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@stll/ui/menu";
import { resolveOptionColor } from "@stll/ui/option-color";
import { ScrollArea } from "@stll/ui/scroll-area";
import { SearchField } from "@stll/ui/search-field";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { BlockingForm } from "@/components/blocking-form";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import {
  collectionColorTokens,
  LibraryCollectionFolderIcon,
} from "@/features/library/library-collection-style";
import { useFormatter } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { describeUserError, notifyUserError } from "@/lib/errors/user-toast";
import type { QueryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import { useResourceMutation } from "@/lib/workspace-realtime";

export const LIBRARY_WORK_DRAG_MIME_TYPE = "application/x-stella-library-work";

const COLLECTION_SEARCH_THRESHOLD = 10;

export type LibraryCollectionItem = {
  id: string;
  parentId: string | null;
  name: string;
  color: LibraryCollectionColor | null;
};

export type LibraryCollectionScope =
  | { kind: "all" }
  | { kind: "unfiled" }
  | { kind: "collection"; collectionId: string };

/** How many books each place of the rail holds. */
export type LibraryRailCounts = {
  all: number;
  unfiled: number;
  /** A collection with everything under it; one left out holds none. */
  collections: readonly { collectionId: string; works: number }[];
};

type CollectionTreeNode = LibraryCollectionItem & {
  depth: number;
  children: CollectionTreeNode[];
};

/** Returns `collectionId` together with all of its descendant collection ids. */
const collectSubtreeIds = (
  collectionId: string,
  collections: readonly LibraryCollectionItem[],
): ReadonlySet<string> => {
  const childrenByParent = new Map<string | null, string[]>();
  for (const col of collections) {
    const existing = childrenByParent.get(col.parentId);
    if (existing) {
      existing.push(col.id);
    } else {
      childrenByParent.set(col.parentId, [col.id]);
    }
  }
  const visited = new Set<string>();
  const stack = [collectionId];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || visited.has(current)) {
      continue;
    }
    visited.add(current);
    const children = childrenByParent.get(current);
    if (children) {
      for (const childId of children) {
        stack.push(childId);
      }
    }
  }
  return visited;
};

const buildCollectionTree = (
  collections: readonly LibraryCollectionItem[],
): CollectionTreeNode[] => {
  const byParent = new Map<string | null, LibraryCollectionItem[]>();
  const validIds = new Set(collections.map((c) => c.id));
  for (const col of collections) {
    const parentKey =
      col.parentId !== null && validIds.has(col.parentId) ? col.parentId : null;
    const existing = byParent.get(parentKey);
    if (existing) {
      existing.push(col);
    } else {
      byParent.set(parentKey, [col]);
    }
  }
  const buildLevel = (
    parentId: string | null,
    depth: number,
  ): CollectionTreeNode[] => {
    const bucket = byParent.get(parentId);
    if (!bucket) {
      return [];
    }
    const siblings = bucket.toSorted((a, b) => compareCodeUnit(a.name, b.name));
    return siblings.map((col) => ({
      ...col,
      depth,
      children: buildLevel(col.id, depth + 1),
    }));
  };
  return buildLevel(null, 1);
};

type NameDialogState =
  | { mode: "create"; parentId: string | null; parentName: string | null }
  | { mode: "rename"; collection: LibraryCollectionItem };

const filterCollectionTree = (
  nodes: readonly CollectionTreeNode[],
  matcher: (value: string) => boolean,
): CollectionTreeNode[] => {
  const result: CollectionTreeNode[] = [];
  for (const node of nodes) {
    const filteredChildren = filterCollectionTree(node.children, matcher);
    if (matcher(node.name) || filteredChildren.length > 0) {
      result.push({ ...node, children: filteredChildren });
    }
  }
  return result;
};

const useAltKeyHeld = (enabled: boolean): boolean => {
  const [altHeld, setAltHeld] = useState(false);
  useMountEffect(() => {
    const controller = new AbortController();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Alt") {
        setAltHeld(true);
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === "Alt") {
        setAltHeld(false);
      }
    };
    const onBlur = () => setAltHeld(false);
    window.addEventListener("keydown", onKeyDown, {
      signal: controller.signal,
    });
    window.addEventListener("keyup", onKeyUp, { signal: controller.signal });
    window.addEventListener("blur", onBlur, { signal: controller.signal });
    return () => controller.abort();
  });
  return enabled && altHeld;
};

const getCollectionDialogTitleKey = (state: NameDialogState | null) => {
  if (state?.mode === "rename") {
    return "internalLibrary.renameCollection" as const;
  }
  if (state?.parentName) {
    return "internalLibrary.newSubcollection" as const;
  }
  return "internalLibrary.newCollection" as const;
};

const getCollectionDialogKey = (state: NameDialogState | null): string => {
  if (state === null) {
    return "closed";
  }
  if (state.mode === "rename") {
    return `rename-${state.collection.id}`;
  }
  return `create-${state.parentId ?? "root"}`;
};

const CollectionNameDialog = ({
  state,
  onClose,
  onSaved,
}: {
  state: NameDialogState | null;
  onClose: () => void;
  onSaved: (createdOrUpdatedId?: string) => Promise<void>;
}) => {
  const t = useTranslations();
  const inputId = useId();
  const initialName = state?.mode === "rename" ? state.collection.name : "";
  const initialColor: LibraryCollectionColor =
    state?.mode === "rename" ? (state.collection.color ?? "slate") : "slate";
  const [name, setName] = useState(initialName);
  const [color, setColor] = useState<LibraryCollectionColor>(initialColor);

  const mutation = useResourceMutation({
    resource: {
      type: "none",
      reason:
        "Creates or updates an internal library collection and invalidates organization-scoped libraryKeys in onSuccess.",
    },
    mutationFn: async ({
      dialogState,
      trimmedName,
      selectedColor,
    }: {
      dialogState: NameDialogState;
      trimmedName: string;
      selectedColor: LibraryCollectionColor;
    }) => {
      if (dialogState.mode === "create") {
        const created = await invokeCapability(
          "library.collections.create",
          async (request) =>
            unwrapApiResponse(
              await api.library.collections.post(
                {
                  name: trimmedName,
                  color: selectedColor,
                  ...(dialogState.parentId !== null
                    ? {
                        parentId: toSafeId<"libraryCollection">(
                          dialogState.parentId,
                        ),
                      }
                    : {}),
                },
                request,
              ),
            ),
        );
        return { id: created.id, name: created.name };
      }
      const updated = await invokeCapability(
        "library.collections.update",
        async (request) =>
          unwrapApiResponse(
            await api.library
              .collections({
                collectionId: toSafeId<"libraryCollection">(
                  dialogState.collection.id,
                ),
              })
              .patch(
                {
                  name: trimmedName,
                  color: selectedColor,
                },
                request,
              ),
          ),
      );
      return { id: updated.id, name: updated.name };
    },
    onSuccess: async ({ id, name: savedName }) => {
      onClose();
      await onSaved(id);
      stellaToast.success(savedName);
    },
    onError: (error) => {
      notifyUserError(error, t("common.unexpectedError"));
    },
  });

  const submit = async () => {
    const trimmedName = name.trim();
    if (!state || trimmedName.length === 0 || mutation.isPending) {
      return;
    }
    await mutation.mutateAsync({
      dialogState: state,
      trimmedName,
      selectedColor: color,
    });
  };

  const title = t(getCollectionDialogTitleKey(state));

  const dirty = name.trim() !== initialName.trim() || color !== initialColor;

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      open={state !== null}
    >
      <DialogPopup className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {state?.mode === "create" && state.parentName ? (
            <DialogDescription>{state.parentName}</DialogDescription>
          ) : null}
        </DialogHeader>
        <BlockingForm
          density="compact"
          layout="stack"
          dirty={dirty}
          onSubmit={submit}
        >
          <DialogPanel>
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={inputId}>
                  {t("internalLibrary.collectionNameLabel")}
                </Label>
                <Input
                  autoFocus
                  id={inputId}
                  maxLength={LIBRARY_COLLECTION_NAME_MAX_LENGTH}
                  onChange={(event) => setName(event.target.value)}
                  placeholder={t("internalLibrary.collectionNamePlaceholder")}
                  required
                  value={name}
                />
              </div>

              <div className="flex items-center gap-1.5">
                {LIBRARY_COLLECTION_COLORS.map((swatch) => {
                  const selected = color === swatch;
                  const { swatchStyle } = collectionColorTokens(swatch);
                  return (
                    <Button
                      key={swatch}
                      aria-label={swatch}
                      aria-pressed={selected}
                      data-color={swatch}
                      onClick={() => setColor(swatch)}
                      size="icon-xs"
                      variant={selected ? "secondary" : "ghost"}
                    >
                      <span
                        className={cn(
                          "size-4 rounded-full",
                          selected ? "ring-ring ring-2 ring-offset-1" : "",
                        )}
                        style={swatchStyle}
                      />
                    </Button>
                  );
                })}
              </div>
            </div>
          </DialogPanel>
          <DialogFooter>
            <DecisionBar
              footer
              cancel={
                <DialogClose render={<Button variant="outline" />}>
                  {t("common.cancel")}
                </DialogClose>
              }
              main={
                <Button
                  disabled={mutation.isPending || name.trim().length === 0}
                  disabledReason={t("internalLibrary.collectionNameLabel")}
                  type="submit"
                >
                  {t("common.save")}
                </Button>
              }
            />
          </DialogFooter>
        </BlockingForm>
      </DialogPopup>
    </Dialog>
  );
};

const DeleteCollectionDialog = ({
  collection,
  onClose,
  onDeleted,
}: {
  collection: LibraryCollectionItem | null;
  onClose: () => void;
  onDeleted: (deletedId: string) => Promise<void>;
}) => {
  const t = useTranslations();

  const deleteMutation = useResourceMutation({
    resource: {
      type: "none",
      reason:
        "Deletes an internal library collection and invalidates organization-scoped libraryKeys in onSuccess.",
    },
    mutationFn: async (collectionId: string) => {
      await invokeCapability("library.collections.delete", async (request) =>
        unwrapApiResponse(
          await api.library
            .collections({
              collectionId: toSafeId<"libraryCollection">(collectionId),
            })
            .delete(undefined, request),
        ),
      );
      return collectionId;
    },
    onSuccess: async (deletedId) => {
      onClose();
      await onDeleted(deletedId);
    },
  });

  return (
    <DestructiveConfirm
      cancelLabel={t("common.cancel")}
      confirmLabel={t("common.delete")}
      describeFailure={(error) =>
        describeUserError(error, t("common.unexpectedError"))
      }
      description={t("internalLibrary.deleteCollectionDescription")}
      onConfirm={async () => {
        if (collection !== null) {
          await deleteMutation.mutateAsync(collection.id);
        }
        return "done";
      }}
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      open={collection !== null}
      title={t("internalLibrary.deleteCollectionTitle")}
    />
  );
};

const CollectionTreeRow = ({
  node,
  scope,
  collapsed,
  countByCollectionId,
  highlightedIds,
  dragOverCollectionId,
  canCreate,
  canDelete,
  onToggleExpand,
  onSelect,
  onNewSubcollection,
  onRename,
  onDelete,
  onDragOverCollection,
  onDragLeaveCollection,
  onDropOnCollection,
}: {
  node: CollectionTreeNode;
  scope: LibraryCollectionScope;
  collapsed: ReadonlySet<string>;
  countByCollectionId: ReadonlyMap<string, number> | null;
  highlightedIds: ReadonlySet<string>;
  dragOverCollectionId: string | null;
  canCreate: boolean;
  canDelete: boolean;
  onToggleExpand: (id: string) => void;
  onSelect: (collectionId: string) => void;
  onNewSubcollection: (parent: LibraryCollectionItem) => void;
  onRename: (collection: LibraryCollectionItem) => void;
  onDelete: (collection: LibraryCollectionItem) => void;
  onDragOverCollection: (
    event: React.DragEvent<HTMLDivElement>,
    collectionId: string,
  ) => void;
  onDragLeaveCollection: (collectionId: string) => void;
  onDropOnCollection: (
    event: React.DragEvent<HTMLDivElement>,
    collectionId: string,
  ) => void;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const isSelected =
    scope.kind === "collection" && scope.collectionId === node.id;
  const isReverseHighlighted = !isSelected && highlightedIds.has(node.id);
  const isDropTarget = dragOverCollectionId === node.id;
  const hasChildren = node.children.length > 0;
  const isExpanded = !collapsed.has(node.id);
  const count = countByCollectionId?.get(node.id) ?? 0;
  const canNest = canCreate && node.depth < LIBRARY_COLLECTION_MAX_DEPTH;
  const hasActions = canCreate || canDelete;

  return (
    <li>
      <div
        className={cn(
          "group flex h-8 items-center gap-0.5 rounded-md pe-1 text-xs",
          isSelected
            ? "bg-accent text-foreground font-medium"
            : "text-foreground hover:bg-muted/70",
          isDropTarget ? "ring-primary bg-accent ring-1" : undefined,
        )}
        onDragLeave={() => onDragLeaveCollection(node.id)}
        onDragOver={(event) => onDragOverCollection(event, node.id)}
        onDrop={(event) => onDropOnCollection(event, node.id)}
        style={{
          paddingInlineStart: `${String((node.depth - 1) * 14 + 4)}px`,
          ...(isReverseHighlighted
            ? { backgroundColor: resolveOptionColor("amber").background }
            : {}),
        }}
      >
        {hasChildren ? (
          <Button
            aria-expanded={isExpanded}
            aria-label={node.name}
            className="size-5 shrink-0"
            onClick={() => onToggleExpand(node.id)}
            size="icon-xs"
            variant="ghost"
          >
            {isExpanded ? (
              <ChevronDownIcon className="text-muted-foreground size-3" />
            ) : (
              <ChevronRightIcon className="text-muted-foreground size-3" />
            )}
          </Button>
        ) : (
          <span aria-hidden className="size-5 shrink-0" />
        )}

        <Button
          aria-current={isSelected ? "page" : undefined}
          className="min-w-0 flex-1 justify-start"
          onClick={() => onSelect(node.id)}
          size="xs"
          variant="ghost"
        >
          <LibraryCollectionFolderIcon
            color={node.color}
            open={isSelected || (hasChildren && isExpanded)}
          />
          <TruncatedText className="min-w-0 flex-1 text-start">
            {node.name}
          </TruncatedText>
        </Button>

        <span className="text-muted-foreground text-2xs shrink-0 px-1 tabular-nums">
          {countByCollectionId === null ? "" : format.number(count)}
        </span>

        {hasActions ? (
          <Menu>
            <MenuTrigger
              render={
                <Button
                  aria-label={t("common.actions")}
                  className="opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100"
                  size="icon-xs"
                  variant="ghost"
                />
              }
            >
              <MoreHorizontalIcon className="size-3" />
            </MenuTrigger>
            <MenuPopup align="end">
              {canNest ? (
                <MenuItem onClick={() => onNewSubcollection(node)}>
                  <FolderPlusIcon className="size-3.5" />
                  {t("internalLibrary.newSubcollection")}
                </MenuItem>
              ) : null}
              {canCreate ? (
                <MenuItem onClick={() => onRename(node)}>
                  <PencilIcon className="size-3.5" />
                  {t("common.rename")}
                </MenuItem>
              ) : null}
              {canDelete ? (
                <MenuItem onClick={() => onDelete(node)} variant="destructive">
                  <Trash2Icon className="size-3.5" />
                  {t("common.delete")}
                </MenuItem>
              ) : null}
            </MenuPopup>
          </Menu>
        ) : null}
      </div>

      {hasChildren && isExpanded ? (
        <ul className="mt-0.5 flex flex-col gap-0.5">
          {node.children.map((child) => (
            <CollectionTreeRow
              key={child.id}
              canCreate={canCreate}
              canDelete={canDelete}
              collapsed={collapsed}
              countByCollectionId={countByCollectionId}
              dragOverCollectionId={dragOverCollectionId}
              highlightedIds={highlightedIds}
              node={child}
              onDelete={onDelete}
              onDragLeaveCollection={onDragLeaveCollection}
              onDragOverCollection={onDragOverCollection}
              onDropOnCollection={onDropOnCollection}
              onNewSubcollection={onNewSubcollection}
              onRename={onRename}
              onSelect={onSelect}
              onToggleExpand={onToggleExpand}
              scope={scope}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
};

export const LibraryCollectionsRail = <TError,>({
  collectionsView,
  counts,
  scope,
  highlightedCollectionIds,
  canCreate,
  canDelete,
  onScopeChange,
  onDropWork,
  onDropFiles,
  onMutated,
}: {
  collectionsView: QueryView<
    { items: readonly LibraryCollectionItem[] },
    TError
  >;
  counts: LibraryRailCounts | null;
  scope: LibraryCollectionScope;
  highlightedCollectionIds?: ReadonlySet<string>;
  canCreate: boolean;
  canDelete: boolean;
  onScopeChange: (next: LibraryCollectionScope) => void;
  onDropWork?: (
    workId: string,
    collectionId: string,
    options: { move: boolean },
  ) => void;
  onDropFiles?: (files: File[], collectionId: string) => void;
  onMutated: () => Promise<void>;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [filterQuery, setFilterQuery] = useState("");
  const [dragOverCollectionId, setDragOverCollectionId] = useState<
    string | null
  >(null);
  const [nameDialog, setNameDialog] = useState<NameDialogState | null>(null);
  const [deleteTarget, setDeleteTarget] =
    useState<LibraryCollectionItem | null>(null);

  const altHeld = useAltKeyHeld(
    highlightedCollectionIds !== undefined && highlightedCollectionIds.size > 0,
  );
  const activeHighlightedIds: ReadonlySet<string> =
    altHeld && highlightedCollectionIds ? highlightedCollectionIds : new Set();

  const collections =
    collectionsView.type === "items" ? collectionsView.items.items : [];
  const fullTree = buildCollectionTree(collections);
  const tree =
    filterQuery.trim().length > 0
      ? filterCollectionTree(fullTree, createSearchQueryMatcher(filterQuery))
      : fullTree;
  const countByCollectionId =
    counts === null
      ? null
      : new Map(
          counts.collections.map(({ collectionId, works }) => [
            collectionId,
            works,
          ]),
        );

  const toggleExpand = (id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const handleDragOverCollection = (
    event: React.DragEvent<HTMLDivElement>,
    collectionId: string,
  ) => {
    if (!canCreate) {
      return;
    }
    const types = event.dataTransfer.types;
    if (
      types.includes(LIBRARY_WORK_DRAG_MIME_TYPE) ||
      types.includes("Files")
    ) {
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect =
        event.metaKey || event.shiftKey ? "move" : "copy";
      setDragOverCollectionId(collectionId);
    }
  };

  const handleDragLeaveCollection = (collectionId: string) => {
    setDragOverCollectionId((current) =>
      current === collectionId ? null : current,
    );
  };

  const handleDropOnCollection = (
    event: React.DragEvent<HTMLDivElement>,
    collectionId: string,
  ) => {
    setDragOverCollectionId(null);
    if (!canCreate) {
      return;
    }
    const draggedWorkId = event.dataTransfer.getData(
      LIBRARY_WORK_DRAG_MIME_TYPE,
    );
    if (draggedWorkId) {
      event.preventDefault();
      event.stopPropagation();
      onDropWork?.(draggedWorkId, collectionId, {
        move: event.metaKey || event.shiftKey,
      });
      return;
    }
    if (event.dataTransfer.files.length > 0 && onDropFiles) {
      event.preventDefault();
      event.stopPropagation();
      onDropFiles([...event.dataTransfer.files], collectionId);
    }
  };

  const handleDeleted = async (deletedId: string) => {
    if (
      scope.kind === "collection" &&
      collectSubtreeIds(deletedId, collections).has(scope.collectionId)
    ) {
      onScopeChange({ kind: "all" });
    }
    await onMutated();
  };

  return (
    <aside
      aria-label={t("internalLibrary.collectionsHeading")}
      className="bg-muted/20 hidden w-56 shrink-0 flex-col border-e md:flex"
    >
      <div className="flex flex-col gap-0.5 p-2">
        <Button
          aria-current={scope.kind === "all" ? "page" : undefined}
          className="w-full justify-start"
          onClick={() => onScopeChange({ kind: "all" })}
          size="xs"
          variant={scope.kind === "all" ? "secondary" : "ghost"}
        >
          <LibraryIcon className="text-muted-foreground size-3.5 shrink-0" />
          <TruncatedText className="min-w-0 flex-1 text-start">
            {t("internalLibrary.allBooks")}
          </TruncatedText>
          <span className="text-muted-foreground text-2xs tabular-nums">
            {counts === null ? "" : format.number(counts.all)}
          </span>
        </Button>

        {collections.length > 0 ? (
          <Button
            aria-current={scope.kind === "unfiled" ? "page" : undefined}
            className="w-full justify-start"
            onClick={() => onScopeChange({ kind: "unfiled" })}
            size="xs"
            variant={scope.kind === "unfiled" ? "secondary" : "ghost"}
          >
            <InboxIcon className="text-muted-foreground size-3.5 shrink-0" />
            <TruncatedText className="min-w-0 flex-1 text-start">
              {t("internalLibrary.unfiled")}
            </TruncatedText>
            <span className="text-muted-foreground text-2xs tabular-nums">
              {counts === null ? "" : format.number(counts.unfiled)}
            </span>
          </Button>
        ) : null}
      </div>

      <div className="flex items-center justify-between border-t px-3 pt-2.5 pb-1">
        <span className="text-muted-foreground text-2xs font-medium">
          {t("internalLibrary.collectionsHeading")}
        </span>
        {canCreate ? (
          <Button
            aria-label={t("internalLibrary.newCollection")}
            onClick={() =>
              setNameDialog({
                mode: "create",
                parentId: null,
                parentName: null,
              })
            }
            size="icon-xs"
            variant="ghost"
          >
            <PlusIcon className="size-3.5" />
          </Button>
        ) : null}
      </div>

      {collections.length > COLLECTION_SEARCH_THRESHOLD ? (
        <div className="px-2 pb-1.5">
          <SearchField
            aria-label={t("internalLibrary.filterCollectionsPlaceholder")}
            clearLabel={t("common.clearSearch")}
            onValueChange={setFilterQuery}
            placeholder={t("internalLibrary.filterCollectionsPlaceholder")}
            value={filterQuery}
          />
        </div>
      ) : null}

      <ScrollArea className="min-h-0 flex-1">
        {collectionsView.type === "empty" ? null : (
          <div className="px-3 py-2 empty:hidden">
            <QueryViewFeedback view={collectionsView} />
          </div>
        )}
        {collectionsView.type === "empty" ? (
          <div className="flex flex-col items-start gap-2 px-3 py-2">
            <p className="text-muted-foreground text-2xs leading-relaxed">
              {t("internalLibrary.collectionsEmptyHint")}
            </p>
            {canCreate ? (
              <Button
                onClick={() =>
                  setNameDialog({
                    mode: "create",
                    parentId: null,
                    parentName: null,
                  })
                }
                size="xs"
                variant="outline"
              >
                <FolderPlusIcon className="size-3.5" />
                {t("internalLibrary.newCollection")}
              </Button>
            ) : null}
          </div>
        ) : null}
        {collections.length === 0 ? null : (
          <ul className="flex flex-col gap-0.5 px-2 pb-3">
            {tree.map((node) => (
              <CollectionTreeRow
                key={node.id}
                canCreate={canCreate}
                canDelete={canDelete}
                collapsed={collapsed}
                countByCollectionId={countByCollectionId}
                dragOverCollectionId={dragOverCollectionId}
                highlightedIds={activeHighlightedIds}
                node={node}
                onDelete={(col) => setDeleteTarget(col)}
                onDragLeaveCollection={handleDragLeaveCollection}
                onDragOverCollection={handleDragOverCollection}
                onDropOnCollection={handleDropOnCollection}
                onNewSubcollection={(parent) =>
                  setNameDialog({
                    mode: "create",
                    parentId: parent.id,
                    parentName: parent.name,
                  })
                }
                onRename={(col) =>
                  setNameDialog({ mode: "rename", collection: col })
                }
                onSelect={(collectionId) =>
                  onScopeChange({ kind: "collection", collectionId })
                }
                onToggleExpand={toggleExpand}
                scope={scope}
              />
            ))}
          </ul>
        )}
      </ScrollArea>

      <CollectionNameDialog
        key={getCollectionDialogKey(nameDialog)}
        onClose={() =>
          setNameDialog((current) => (current === nameDialog ? null : current))
        }
        onSaved={onMutated}
        state={nameDialog}
      />

      <DeleteCollectionDialog
        collection={deleteTarget}
        onClose={() => setDeleteTarget(null)}
        onDeleted={handleDeleted}
      />
    </aside>
  );
};
