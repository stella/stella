import type { DragEvent, ReactNode } from "react";
import { useState } from "react";

import { Result } from "better-result";
import type { UnhandledException } from "better-result";
import { useTranslations } from "use-intl";

import { DEFAULT_VARCHAR_MAX_LENGTH } from "@stll/api-contract/limits";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { Button } from "@stll/ui/button";
import { ContextMenu } from "@stll/ui/context-menu";
import type { ContextMenuAction } from "@stll/ui/context-menu";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogFormState,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import {
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  Trash2Icon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@stll/ui/menu";
import {
  fadeScrollEdges,
  SCROLL_EDGE_FADE_CLASS,
} from "@stll/ui/scroll-edge-fade";
import { Toggle } from "@stll/ui/toggle";
import { ToggleGroup, ToggleGroupItem } from "@stll/ui/toggle-group";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import {
  CategoryMobileFilterBarFrame,
  CategoryMobileFilterLabel,
  CategorySidebarDivider,
  CategorySidebarFooter,
  CategorySidebarFrame,
  CategorySidebarNav,
} from "@/features/knowledge/views/category-sidebar.pending";
import { detached } from "@/lib/detached";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";

// ── Types ────────────────────────────────────────────

export type CategoryEntity = { id: string; name: string };

/** Entity-agnostic CRUD operations supplied by the caller. The ops own their
 *  feature-specific API path; permissions are resolved upstream; and the ops
 *  surface their own error toast. `create` resolves to the new category (or
 *  `null` on failure); `rename`/`remove` resolve to a success boolean. */
export type CategoryOps = {
  create: (name: string) => Promise<CategoryEntity | null>;
  rename: (id: string, name: string) => Promise<boolean>;
  remove: (id: string) => Promise<boolean>;
};

type CategoryRename = { id: string; name: string };

type CategoryApiOptions = {
  /** Declared writes: each refreshes its own readers and rejects a refusal. */
  create: (name: string, request: IdempotentRequest) => Promise<CategoryEntity>;
  rename: (rename: CategoryRename) => Promise<unknown>;
  remove: (id: string) => Promise<unknown>;
  /** Toast title when a create or rename fails. */
  saveFailedTitle: string;
  /** Toast title when a delete fails. */
  deleteFailedTitle: string;
};

/** `CategoryOps` over one feature's category endpoints: a failed call toasts
 *  the feature's own title and resolves to the op's failure value. */
export const useCategoryOps = ({
  create,
  rename,
  remove,
  saveFailedTitle,
  deleteFailedTitle,
}: CategoryApiOptions): CategoryOps => {
  const idempotentSubmit = useIdempotentSubmit();
  const t = useTranslations();
  const reportFailure = (title: string, error: UnhandledException) => {
    notifyUserError(error.cause, title, {
      description: userErrorFromThrown(error, t("common.unexpectedError")),
    });
  };

  return {
    create: async (name) => {
      const created = await Result.tryPromise(
        async () =>
          await idempotentSubmit.run({
            body: name,
            operation: "category.create",
            send: create,
          }),
      );
      if (created.isErr()) {
        reportFailure(saveFailedTitle, created.error);
        return null;
      }
      return { id: created.value.id, name: created.value.name };
    },
    rename: async (id, name) => {
      const renamed = await Result.tryPromise(
        async () => await rename({ id, name }),
      );
      if (renamed.isErr()) {
        reportFailure(saveFailedTitle, renamed.error);
        return false;
      }
      return true;
    },
    remove: async (id) => {
      const removed = await Result.tryPromise(async () => await remove(id));
      if (removed.isErr()) {
        reportFailure(deleteFailedTitle, removed.error);
        return false;
      }
      return true;
    },
  };
};

/** Granular gating, resolved by the caller. Kept separate (not one "canManage"
 *  flag) so a role with, say, create+update but not delete still sees the
 *  affordances it is entitled to. */
type CategoryPermissions = {
  canCreate: boolean;
  canUpdate: boolean;
  canDelete: boolean;
};

/** Already-translated copy for the sidebar chrome and the form/confirm dialogs.
 *  Kept as resolved strings so the shared component never reaches into a
 *  feature-scoped i18n namespace (templates.* vs clauses.*). Shared
 *  `common.*` strings (Uncategorized, Cancel, Save, Delete) are resolved
 *  internally. */
export type CategoryLabels = {
  /** "All templates" / "All clauses" (the unscoped first entry). */
  all: string;
  createCategory: string;
  editCategory: string;
  deleteCategory: string;
  deleteConfirm: string;
  nameLabel: string;
  namePlaceholder: string;
};

type CategoryMobileExtraFilter = {
  id: string;
  label: string;
  active: boolean;
  onSelect: () => void;
  icon?: ReactNode;
};

/** Drag-and-drop wiring, supplied only by features that support reassigning a
 *  dragged item onto a category (Templates). When omitted, no drop targets
 *  render (Clauses). */
type CategoryDragAndDrop = {
  mime: string;
  onAssign: (itemId: string, categoryId: string | null) => void | Promise<void>;
};

type CategorySidebarProps = {
  categories: CategoryEntity[];
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  permissions: CategoryPermissions;
  labels: CategoryLabels;
  ops: CategoryOps;
  dragAndDrop?: CategoryDragAndDrop;
  /** Fires after a successful create with the new category, so callers can act
   *  on it — e.g. assign the item that triggered the create-and-assign flow. */
  onCategoryCreated?: (category: CategoryEntity) => void;
  /** Optional extra content rendered below the category list (e.g. the
   *  Templates tag filter). */
  children?: ReactNode;
};

export const CategorySidebar = ({
  categories,
  selectedId,
  onSelect,
  permissions,
  labels,
  ops,
  dragAndDrop,
  onCategoryCreated,
  children,
}: CategorySidebarProps) => {
  const t = useTranslations();
  const [createOpen, setCreateOpen] = useState(false);

  const createCategoryActions: ContextMenuAction[] = permissions.canCreate
    ? [
        {
          label: labels.createCategory,
          icon: <PlusIcon />,
          onClick: () => setCreateOpen(true),
        },
      ]
    : [];

  return (
    <CategorySidebarFrame className="overflow-y-auto">
      <ContextMenu actions={createCategoryActions}>
        <CategorySidebarNav>
          <CategoryNavButton
            dragAndDrop={dragAndDrop}
            isSelected={selectedId === null}
            label={labels.all}
            onSelect={() => onSelect(null)}
            targetCategoryId={null}
          />
          <CategoryNavButton
            dragAndDrop={dragAndDrop}
            isSelected={selectedId === "uncategorized"}
            label={t("common.uncategorized")}
            onSelect={() => onSelect("uncategorized")}
            targetCategoryId={null}
          />

          {categories.length > 0 && <CategorySidebarDivider />}

          {categories.map((cat) => (
            <CategoryRow
              category={cat}
              dragAndDrop={dragAndDrop}
              isSelected={selectedId === cat.id}
              key={cat.id}
              labels={labels}
              onSelect={() => onSelect(cat.id)}
              ops={ops}
              permissions={permissions}
            />
          ))}

          {children}
        </CategorySidebarNav>
      </ContextMenu>

      {permissions.canCreate && (
        <CategorySidebarFooter>
          <Button
            className="w-full justify-start"
            onClick={() => setCreateOpen(true)}
            size="sm"
            variant="ghost"
          >
            <PlusIcon />
            {labels.createCategory}
          </Button>
        </CategorySidebarFooter>
      )}

      <CategoryFormDialog
        labels={labels}
        onCreated={onCategoryCreated}
        onOpenChange={setCreateOpen}
        open={createOpen}
        ops={ops}
      />
    </CategorySidebarFrame>
  );
};

type CategoryMobileFilterBarProps = {
  categories: CategoryEntity[];
  selectedId: string | null;
  labels: CategoryLabels;
  canCreate: boolean;
  onSelect: (id: string | null) => void;
  onCreateCategory: () => void;
  onSelectAll?: () => void;
  extraFilters?: readonly CategoryMobileExtraFilter[];
};

const EMPTY_CATEGORY_MOBILE_EXTRA_FILTERS: readonly CategoryMobileExtraFilter[] =
  [];

/** The filter that stands for no category filter. */
const CATEGORY_FILTER_ALL = "all";

export const CategoryMobileFilterBar = ({
  categories,
  selectedId,
  labels,
  canCreate,
  onSelect,
  onCreateCategory,
  onSelectAll,
  extraFilters,
}: CategoryMobileFilterBarProps) => {
  const t = useTranslations();
  const resolvedExtraFilters =
    extraFilters ?? EMPTY_CATEGORY_MOBILE_EXTRA_FILTERS;
  const hasActiveExtraFilter = resolvedExtraFilters.some(
    (filter) => filter.active,
  );
  // "All" stands for no filter at all, so with only an extra filter on,
  // none is chosen and "All" can be tapped to clear it.
  const chosen =
    selectedId ?? (hasActiveExtraFilter ? null : CATEGORY_FILTER_ALL);
  const choose = (value: string) => {
    if (value !== CATEGORY_FILTER_ALL) {
      onSelect(value);
      return;
    }
    if (onSelectAll) {
      onSelectAll();
      return;
    }
    onSelect(null);
  };

  return (
    <CategoryMobileFilterBarFrame
      rowClassName={cn(
        "overflow-x-auto [--fade-size:2.5rem]",
        SCROLL_EDGE_FADE_CLASS,
      )}
      rowRef={fadeScrollEdges}
    >
      <ToggleGroup
        appearance="strip"
        aria-label={t("common.category")}
        onValueChange={([value]) => {
          // A press on the chosen filter leaves it chosen.
          if (value !== undefined) {
            choose(value);
          }
        }}
        value={chosen === null ? [] : [chosen]}
      >
        <CategoryMobileFilterItem
          label={labels.all}
          value={CATEGORY_FILTER_ALL}
        />
        <CategoryMobileFilterItem
          label={t("common.uncategorized")}
          value="uncategorized"
        />
        {categories.map((category) => (
          <CategoryMobileFilterItem
            key={category.id}
            label={category.name}
            value={category.id}
          />
        ))}
      </ToggleGroup>
      {resolvedExtraFilters.map((filter) => (
        <Toggle
          className="shrink-0"
          key={filter.id}
          onPressedChange={filter.onSelect}
          pressed={filter.active}
          size="xs"
        >
          {filter.icon}
          <CategoryMobileFilterName label={filter.label} />
        </Toggle>
      ))}
      {canCreate && (
        <Button
          className="shrink-0"
          onClick={onCreateCategory}
          size="xs"
          type="button"
          variant="ghost"
        >
          <PlusIcon />
          <CategoryMobileFilterLabel>
            {labels.createCategory}
          </CategoryMobileFilterLabel>
        </Button>
      )}
    </CategoryMobileFilterBarFrame>
  );
};

const CategoryMobileFilterName = ({ label }: { label: string }) => (
  <CategoryMobileFilterLabel>
    <TruncatedText className="max-w-40" dir="auto">
      {label}
    </TruncatedText>
  </CategoryMobileFilterLabel>
);

const CategoryMobileFilterItem = ({
  label,
  value,
}: {
  label: string;
  value: string;
}) => (
  <ToggleGroupItem value={value}>
    <CategoryMobileFilterName label={label} />
  </ToggleGroupItem>
);

// ── Drop target ─────────────────────────────────────

type DropTarget = {
  isDragOver: boolean;
  onDragOver: (e: DragEvent) => void;
  onDragLeave: (e: DragEvent) => void;
  onDrop: (e: DragEvent) => void;
};

const noop = () => undefined;

/** Inert handlers for features without drag-and-drop, so callers can spread the
 *  hook result unconditionally and no drop affordance ever activates. */
const INERT_DROP_TARGET: DropTarget = {
  isDragOver: false,
  onDragOver: noop,
  onDragLeave: noop,
  onDrop: noop,
};

/** Wires the dragged-item drop affordance for a category target. Returns inert
 *  no-op handlers (and `isDragOver: false`) when the feature does not opt into
 *  drag-and-drop, so callers can spread the result unconditionally. */
const useCategoryDropTarget = (
  dragAndDrop: CategoryDragAndDrop | undefined,
  targetCategoryId: string | null,
): DropTarget => {
  const [isDragOver, setIsDragOver] = useState(false);

  if (!dragAndDrop) {
    return INERT_DROP_TARGET;
  }

  const onDragOver = (e: DragEvent) => {
    if (!e.dataTransfer.types.includes(dragAndDrop.mime)) {
      return;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    setIsDragOver(true);
  };

  const onDragLeave = (e: DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
    const itemId = e.dataTransfer.getData(dragAndDrop.mime);
    if (itemId) {
      detached(
        dragAndDrop.onAssign(itemId, targetCategoryId),
        "category-sidebar.assign",
      );
    }
  };

  return { isDragOver, onDragOver, onDragLeave, onDrop };
};

// ── Nav button (All / Uncategorized) ────────────────

type CategoryNavButtonProps = {
  label: string;
  isSelected: boolean;
  onSelect: () => void;
  dragAndDrop: CategoryDragAndDrop | undefined;
  targetCategoryId: string | null;
};

const CategoryNavButton = ({
  label,
  isSelected,
  onSelect,
  dragAndDrop,
  targetCategoryId,
}: CategoryNavButtonProps) => {
  const drop = useCategoryDropTarget(dragAndDrop, targetCategoryId);

  return (
    <div
      className={cn(
        "rounded-md",
        isSelected && "bg-muted",
        drop.isDragOver && "ring-primary bg-muted ring-2 ring-inset",
      )}
      onDragLeave={drop.onDragLeave}
      onDragOver={drop.onDragOver}
      onDrop={drop.onDrop}
    >
      {/* The selected fill sits on the row, as for a category row below, so
          "all" and a category read selected the same way. */}
      <Button
        aria-pressed={isSelected}
        onClick={onSelect}
        size="row"
        variant="ghost"
      >
        <TruncatedText
          className={cn(isSelected ? "font-medium" : "font-normal")}
        >
          {label}
        </TruncatedText>
      </Button>
    </div>
  );
};

// ── Category Row ────────────────────────────────────

type CategoryRowProps = {
  category: CategoryEntity;
  isSelected: boolean;
  permissions: CategoryPermissions;
  labels: CategoryLabels;
  ops: CategoryOps;
  onSelect: () => void;
  dragAndDrop: CategoryDragAndDrop | undefined;
};

const CategoryRow = ({
  category,
  isSelected,
  permissions,
  labels,
  ops,
  onSelect,
  dragAndDrop,
}: CategoryRowProps) => {
  const t = useTranslations();
  const drop = useCategoryDropTarget(dragAndDrop, category.id);
  const [editOpen, setEditOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const handleDelete = async () => {
    setDeleting(true);
    const ok = await ops.remove(category.id);
    setDeleting(false);

    if (!ok) {
      return;
    }

    setDeleteOpen(false);
  };

  return (
    <div
      className={cn(
        "group flex items-center rounded-md",
        isSelected && "bg-muted",
        drop.isDragOver && "ring-primary bg-muted ring-2 ring-inset",
      )}
      onDragLeave={drop.onDragLeave}
      onDragOver={drop.onDragOver}
      onDrop={drop.onDrop}
    >
      <Button
        aria-pressed={isSelected}
        className="flex-1"
        dir="auto"
        onClick={onSelect}
        size="row"
        variant="ghost"
      >
        <TruncatedText
          className={cn(isSelected ? "font-medium" : "font-normal")}
        >
          {category.name}
        </TruncatedText>
      </Button>

      <AlertDialog onOpenChange={setDeleteOpen} open={deleteOpen}>
        {(permissions.canUpdate || permissions.canDelete) && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  aria-label={t("common.actions")}
                  className="invisible shrink-0 group-hover:visible pointer-coarse:visible"
                  size="icon-xs"
                  variant="ghost"
                />
              }
            >
              <MoreHorizontalIcon />
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              {permissions.canUpdate && (
                <DropdownMenuItem onClick={() => setEditOpen(true)}>
                  <PencilIcon />
                  {labels.editCategory}
                </DropdownMenuItem>
              )}
              {permissions.canDelete && (
                <DropdownMenuItem
                  className="text-destructive-foreground"
                  onClick={() => setDeleteOpen(true)}
                >
                  <Trash2Icon />
                  {labels.deleteCategory}
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}

        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{labels.deleteCategory}</AlertDialogTitle>
            <AlertDialogDescription>
              {labels.deleteConfirm}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <DecisionBar
              footer
              cancel={
                <AlertDialogClose render={<Button variant="outline" />}>
                  {t("common.cancel")}
                </AlertDialogClose>
              }
              main={
                <Button
                  disabled={deleting}
                  disabledReason={t("common.deleting")}
                  onClick={() => {
                    detached(handleDelete(), "category-sidebar.delete");
                  }}
                  variant="destructive"
                >
                  {t("common.delete")}
                </Button>
              }
            />
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>

      <CategoryFormDialog
        initial={category}
        labels={labels}
        onOpenChange={setEditOpen}
        open={editOpen}
        ops={ops}
      />
    </div>
  );
};

// ── Category Form Dialog ────────────────────────────

type CategoryFormDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  labels: CategoryLabels;
  ops: CategoryOps;
  /** Fires after a successful create (not edit) with the new category, so
   *  callers can act on it — e.g. assign the row that triggered the create. */
  onCreated?: ((category: CategoryEntity) => void) | undefined;
  initial?: CategoryEntity | undefined;
};

export const CategoryFormDialog = ({
  open,
  onOpenChange,
  labels,
  ops,
  onCreated,
  initial,
}: CategoryFormDialogProps) => (
  <Dialog onOpenChange={onOpenChange} open={open}>
    {/* Mount only while open so each open instantiates a fresh
        form: cancel-then-reopen discards unsaved edits (the
        behaviour the removed `open`-driven reset effect provided),
        and switching between create/edit-for-same-id re-seeds from
        `initial` without an effect. */}
    {open ? (
      <CategoryFormDialogBody
        initial={initial}
        labels={labels}
        onCreated={onCreated}
        onOpenChange={onOpenChange}
        ops={ops}
      />
    ) : null}
  </Dialog>
);

type CategoryFormDialogBodyProps = {
  onOpenChange: (open: boolean) => void;
  labels: CategoryLabels;
  ops: CategoryOps;
  onCreated?: ((category: CategoryEntity) => void) | undefined;
  initial: CategoryEntity | undefined;
};

const CategoryFormDialogBody = ({
  onOpenChange,
  labels,
  ops,
  onCreated,
  initial,
}: CategoryFormDialogBodyProps) => {
  const t = useTranslations();
  const isEdit = !!initial?.id;
  const [name, setName] = useState(initial?.name ?? "");
  const [saving, setSaving] = useState(false);

  const handleSave = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      return;
    }

    setSaving(true);

    if (initial) {
      const ok = await ops.rename(initial.id, trimmed);
      setSaving(false);
      if (!ok) {
        return;
      }
    } else {
      const created = await ops.create(trimmed);
      setSaving(false);
      if (!created) {
        return;
      }
      onCreated?.(created);
    }

    onOpenChange(false);
  };

  return (
    <DialogPopup className="sm:max-w-sm">
      <DialogFormState
        dirty={name !== (initial?.name ?? "")}
        onDiscard={() => {
          setName(initial?.name ?? "");
        }}
      />
      <DialogHeader>
        <DialogTitle>
          {isEdit ? labels.editCategory : labels.createCategory}
        </DialogTitle>
      </DialogHeader>
      <DialogPanel className="grid gap-4">
        <div className="grid gap-1.5">
          <Label htmlFor="category-name">{labels.nameLabel}</Label>
          <Input
            id="category-name"
            maxLength={DEFAULT_VARCHAR_MAX_LENGTH}
            onChange={(e) => setName(e.target.value)}
            placeholder={labels.namePlaceholder}
            value={name}
          />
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
              disabled={saving || !name.trim()}
              disabledReason={
                saving ? t("common.saving") : t("common.enterName")
              }
              onClick={() => {
                detached(handleSave(), "category-sidebar.save");
              }}
            >
              {t("common.save")}
            </Button>
          }
        />
      </DialogFooter>
    </DialogPopup>
  );
};
