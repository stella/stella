import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { TruncatedText } from "@stll/ui/truncated-text";

import { usePermissions } from "@/hooks/use-permissions";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { deletedOrGone, unwrapApiResponse } from "@/lib/errors/api";
import { resourceMutation } from "@/lib/workspace-realtime";
import {
  CategoryFormDialog as SharedCategoryFormDialog,
  CategorySidebar,
  useCategoryOps,
} from "@/routes/knowledge/-components/category-sidebar";
import type {
  CategoryEntity,
  CategoryLabels,
  CategoryOps,
} from "@/routes/knowledge/-components/category-sidebar";
import { TEMPLATE_DRAG_MIME_TYPE } from "@/routes/knowledge/-components/template-drag";

// ── Types ────────────────────────────────────────────

export type TemplateCategoryItem = {
  id: string;
  name: string;
  parentId: string | null;
  description: string | null;
};

type TemplateCategorySidebarProps = {
  categories: TemplateCategoryItem[];
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onAssignCategory: (
    templateId: string,
    categoryId: string | null,
  ) => Promise<void>;
  tags: string[];
  selectedTag: string | null;
  onSelectTag: (tag: string | null) => void;
};

// ── Template ops + labels ───────────────────────────

const templateCategories = api["template-categories"];

/** Template-categories CRUD wired to the API client. Each op surfaces its own
 *  error toast and resolves to the shared `CategoryOps` contract (created
 *  category or `null`; success boolean). */
const useTemplateCategoryOps = (): CategoryOps => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const renameCategory = resourceMutation({
    mutation: "renameTemplateCategory",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({ id, name }: { id: string; name: string }) =>
      unwrapApiResponse(
        await invokeCapability("templates.categories.update", async (request) =>
          templateCategories({ categoryId: id }).post({ name }, request),
        ),
      ),
  });
  const deleteCategory = resourceMutation({
    mutation: "deleteTemplateCategory",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (id: string) =>
      await deletedOrGone("category_not_found", async () =>
        unwrapApiResponse(
          await invokeCapability(
            "templates.categories.delete",
            async (request) =>
              templateCategories({ categoryId: id }).delete(undefined, request),
          ),
        ),
      ),
  });

  return useCategoryOps({
    create: async (name, replay) =>
      await resourceMutation({
        mutation: "createTemplateCategory",
        queryClient,
        scope: { type: "organization" },
        mutationFn: async (body: { name: string }) =>
          unwrapApiResponse(
            await invokeCapability(
              "templates.categories.create",
              async (request) =>
                templateCategories.put(body, {
                  ...request,
                  headers: {
                    "Idempotency-Key": replay.headers["Idempotency-Key"],
                    ...request.headers,
                  },
                }),
            ),
          ),
      })({ name }),
    rename: renameCategory,
    remove: deleteCategory,
    saveFailedTitle: t("templates.categorySaveFailed"),
    deleteFailedTitle: t("templates.categoryDeleteFailed"),
  });
};

export const useTemplateCategoryLabels = (): CategoryLabels => {
  const t = useTranslations();
  return {
    all: t("templates.allTemplates"),
    createCategory: t("common.createCategory"),
    editCategory: t("common.editCategory"),
    deleteCategory: t("common.deleteCategory"),
    deleteConfirm: t("templates.categoryDeleteConfirm"),
    nameLabel: t("common.categoryName"),
    namePlaceholder: t("common.categoryName"),
  };
};

// ── Sidebar ─────────────────────────────────────────

export const TemplateCategorySidebar = ({
  categories,
  selectedId,
  onSelect,
  onAssignCategory,
  tags,
  selectedTag,
  onSelectTag,
}: TemplateCategorySidebarProps) => {
  const t = useTranslations();
  const canCreate = usePermissions({ template: ["create"] });
  const canUpdate = usePermissions({ template: ["update"] });
  const canDelete = usePermissions({ template: ["delete"] });
  const ops = useTemplateCategoryOps();
  const labels = useTemplateCategoryLabels();

  return (
    <CategorySidebar
      categories={categories}
      permissions={{ canCreate, canUpdate, canDelete }}
      dragAndDrop={{
        mime: TEMPLATE_DRAG_MIME_TYPE,
        onAssign: onAssignCategory,
      }}
      labels={labels}
      onSelect={onSelect}
      ops={ops}
      selectedId={selectedId}
    >
      {tags.length > 0 && (
        <>
          <div className="text-muted-foreground mt-3 mb-1 px-3 text-xs font-medium">
            {t("templates.tags")}
          </div>
          {tags.map((tag) => (
            <Button
              aria-pressed={selectedTag === tag}
              key={tag}
              onClick={() => onSelectTag(selectedTag === tag ? null : tag)}
              selected={selectedTag === tag}
              size="row"
              variant="ghost"
            >
              <TruncatedText>{tag}</TruncatedText>
            </Button>
          ))}
        </>
      )}
    </CategorySidebar>
  );
};

// ── Create dialog (template-list "+ New category" action) ──

type CategoryFormDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated?: (category: CategoryEntity) => void;
  initial?: CategoryEntity;
};

/** Template-flavoured wrapper over the shared dialog: injects the
 *  template-categories ops and labels so call sites (e.g. the per-row
 *  create-and-assign action) need only the open/saved/created wiring. */
export const CategoryFormDialog = ({
  open,
  onOpenChange,
  onCreated,
  initial,
}: CategoryFormDialogProps) => {
  const ops = useTemplateCategoryOps();
  const labels = useTemplateCategoryLabels();

  return (
    <SharedCategoryFormDialog
      initial={initial}
      labels={labels}
      onCreated={onCreated}
      onOpenChange={onOpenChange}
      open={open}
      ops={ops}
    />
  );
};
