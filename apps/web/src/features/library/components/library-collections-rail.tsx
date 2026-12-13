import { useId, useState } from "react";

import { useTranslations } from "use-intl";

import {
  LIBRARY_COLLECTION_COLORS,
  LIBRARY_COLLECTION_MAX_DEPTH,
  LIBRARY_COLLECTION_NAME_MAX_LENGTH,
  type LibraryCollectionColor,
} from "@stll/api-contract/library";
import { compareCodeUnit } from "@stll/collation";
import { Button } from "@stll/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogFormState,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { Form } from "@stll/ui/form";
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
import { ScrollArea } from "@stll/ui/scroll-area";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import {
  collectionColorTokens,
  LibraryCollectionFolderIcon,
} from "@/features/library/library-collection-style";
import { useFormatter } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { toSafeId } from "@/lib/safe-id";
import { useResourceMutation } from "@/lib/workspace-realtime";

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

type CollectionTreeNode = LibraryCollectionItem & {
  depth: number;
  children: CollectionTreeNode[];
};

/** Returns `collectionId` together with all of its descendant collection ids. */
export const collectSubtreeIds = (
  collectionId: string,
  collections: readonly LibraryCollectionItem[],
): ReadonlySet<string> => {
  const childrenByParent = new Map<string | null, string[]>();
  for (const col of collections) {
    const bucket = childrenByParent.get(col.parentId) ?? [];
    bucket.push(col.id);
    childrenByParent.set(col.parentId, bucket);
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

export const buildCollectionTree = (
  collections: readonly LibraryCollectionItem[],
): CollectionTreeNode[] => {
  const byParent = new Map<string | null, LibraryCollectionItem[]>();
  const validIds = new Set(collections.map((c) => c.id));
  for (const col of collections) {
    const parentKey =
      col.parentId !== null && validIds.has(col.parentId) ? col.parentId : null;
    const bucket = byParent.get(parentKey) ?? [];
    bucket.push(col);
    byParent.set(parentKey, bucket);
  }
  const buildLevel = (
    parentId: string | null,
    depth: number,
  ): CollectionTreeNode[] => {
    const siblings = (byParent.get(parentId) ?? []).toSorted((a, b) =>
      compareCodeUnit(a.name, b.name),
    );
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

  const submit = () => {
    const trimmedName = name.trim();
    if (!state || trimmedName.length === 0 || mutation.isPending) {
      return;
    }
    mutation.mutate({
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
        <Form
          density="compact"
          layout="stack"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <DialogFormState dirty={dirty} />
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
            <DialogClose render={<Button variant="outline" />}>
              {t("common.cancel")}
            </DialogClose>
            <Button
              disabled={mutation.isPending || name.trim().length === 0}
              disabledReason={t("internalLibrary.collectionNameLabel")}
              type="submit"
            >
              {t("common.save")}
            </Button>
          </DialogFooter>
        </Form>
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
    onError: (error) => {
      notifyUserError(error, t("common.unexpectedError"));
    },
  });

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      open={collection !== null}
    >
      <DialogPopup className="max-w-sm">
        <DialogHeader>
          <DialogTitle>
            {t("internalLibrary.deleteCollectionTitle")}
          </DialogTitle>
          <DialogDescription>
            {t("internalLibrary.deleteCollectionDescription")}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>
            {t("common.cancel")}
          </DialogClose>
          <Button
            disabled={deleteMutation.isPending}
            disabledReason={t("internalLibrary.deleteCollectionTitle")}
            onClick={() => {
              if (!collection || deleteMutation.isPending) {
                return;
              }
              deleteMutation.mutate(collection.id);
            }}
            variant="destructive"
          >
            {t("common.delete")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};

const CollectionTreeRow = ({
  node,
  scope,
  collapsed,
  countByCollectionId,
  canCreate,
  canDelete,
  onToggleExpand,
  onSelect,
  onNewSubcollection,
  onRename,
  onDelete,
}: {
  node: CollectionTreeNode;
  scope: LibraryCollectionScope;
  collapsed: ReadonlySet<string>;
  countByCollectionId: ReadonlyMap<string, number>;
  canCreate: boolean;
  canDelete: boolean;
  onToggleExpand: (id: string) => void;
  onSelect: (collectionId: string) => void;
  onNewSubcollection: (parent: LibraryCollectionItem) => void;
  onRename: (collection: LibraryCollectionItem) => void;
  onDelete: (collection: LibraryCollectionItem) => void;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const isSelected =
    scope.kind === "collection" && scope.collectionId === node.id;
  const hasChildren = node.children.length > 0;
  const isExpanded = !collapsed.has(node.id);
  const count = countByCollectionId.get(node.id) ?? 0;
  const canNest = canCreate && node.depth < LIBRARY_COLLECTION_MAX_DEPTH;
  const hasActions = canCreate || canDelete;

  return (
    <li>
      <div
        className={cn(
          "group flex h-8 items-center gap-0.5 rounded-md pe-1 text-xs transition-colors",
          isSelected
            ? "bg-accent text-foreground font-medium"
            : "text-foreground hover:bg-muted/70",
        )}
        style={{ paddingInlineStart: `${String((node.depth - 1) * 14 + 4)}px` }}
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
          {format.number(count)}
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
              node={child}
              onDelete={onDelete}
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

export const LibraryCollectionsRail = ({
  collections,
  works,
  scope,
  canCreate,
  canDelete,
  onScopeChange,
  onMutated,
}: {
  collections: readonly LibraryCollectionItem[];
  works: readonly { id: string; collectionIds: readonly string[] }[];
  scope: LibraryCollectionScope;
  canCreate: boolean;
  canDelete: boolean;
  onScopeChange: (next: LibraryCollectionScope) => void;
  onMutated: () => Promise<void>;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [nameDialog, setNameDialog] = useState<NameDialogState | null>(null);
  const [deleteTarget, setDeleteTarget] =
    useState<LibraryCollectionItem | null>(null);

  const tree = buildCollectionTree(collections);
  const unfiledCount = works.filter((w) => w.collectionIds.length === 0).length;

  const countByCollectionId = new Map<string, number>();
  for (const col of collections) {
    const subtree = collectSubtreeIds(col.id, collections);
    let count = 0;
    for (const work of works) {
      if (work.collectionIds.some((id) => subtree.has(id))) {
        count += 1;
      }
    }
    countByCollectionId.set(col.id, count);
  }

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

  return (
    <aside
      aria-label={t("internalLibrary.collectionsHeading")}
      className="bg-muted/20 flex w-56 shrink-0 flex-col border-e"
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
            {format.number(works.length)}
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
              {format.number(unfiledCount)}
            </span>
          </Button>
        ) : null}
      </div>

      <div className="flex items-center justify-between border-t px-3 pt-2.5 pb-1">
        <span className="text-muted-foreground text-2xs font-medium tracking-wide uppercase">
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

      <ScrollArea className="min-h-0 flex-1">
        {tree.length === 0 ? (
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
        ) : (
          <ul className="flex flex-col gap-0.5 px-2 pb-3">
            {tree.map((node) => (
              <CollectionTreeRow
                key={node.id}
                canCreate={canCreate}
                canDelete={canDelete}
                collapsed={collapsed}
                countByCollectionId={countByCollectionId}
                node={node}
                onDelete={(col) => setDeleteTarget(col)}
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
        onClose={() => setNameDialog(null)}
        onSaved={async () => {
          await onMutated();
        }}
        state={nameDialog}
      />

      <DeleteCollectionDialog
        collection={deleteTarget}
        onClose={() => setDeleteTarget(null)}
        onDeleted={async (deletedId) => {
          if (
            scope.kind === "collection" &&
            collectSubtreeIds(deletedId, collections).has(scope.collectionId)
          ) {
            onScopeChange({ kind: "all" });
          }
          await onMutated();
        }}
      />
    </aside>
  );
};
