import { useState } from "react";
import type { ReactNode } from "react";

import { Result } from "better-result";
import { useTranslations } from "use-intl";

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
import type { ContextMenuAction } from "@stll/ui/context-menu";
import { DecisionBar } from "@stll/ui/decision-bar";
import { openFilePicker } from "@stll/ui/file-picker";
import {
  AiActionIcon,
  CheckIcon,
  DownloadIcon,
  FileTextIcon,
  PencilLineIcon,
  PlusIcon,
  SquarePenIcon,
  TagIcon,
  Trash2Icon,
} from "@stll/ui/icons";
import { stellaToast } from "@stll/ui/toast";

import { CollectionCreateContent } from "@/components/collection-toolbar.pending";
import { EntityKindIcon } from "@/components/workspaces/entity-kind-icon";
import { memberKnowledgeActions } from "@/features/knowledge/member/member-knowledge";
import {
  templateFieldsScopeId,
  useUpdateTemplate,
} from "@/features/knowledge/member/use-update-template";
import { KnowledgeStatusMessage } from "@/features/knowledge/views/knowledge-status-message";
import { TemplateImportContent } from "@/features/knowledge/views/templates/template-list-shape";
import { TemplateLibraryView } from "@/features/knowledge/views/templates/template-list-view";
import { TemplateRowView } from "@/features/knowledge/views/templates/template-row-view";
import type {
  KnowledgeTemplate,
  TemplateDensity,
  TemplatesSource,
} from "@/features/knowledge/views/templates/templates-seam";
import { usePermissions } from "@/hooks/use-permissions";
import type { api } from "@/lib/api";
import { isDocxFile } from "@/lib/consts";
import { detached } from "@/lib/detached";
import { toAPIError } from "@/lib/errors/api";
import { userErrorFromThrown, userErrorMessage } from "@/lib/errors/user-safe";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { toSafeId } from "@/lib/safe-id";
import { CategoryMobileFilterBar } from "@/routes/knowledge/-components/category-sidebar";
import {
  CategoryFormDialog,
  TemplateCategorySidebar,
  useTemplateCategoryLabels,
} from "@/routes/knowledge/-components/template-category-sidebar";
import type { TemplateCategoryItem } from "@/routes/knowledge/-components/template-category-sidebar";
import { TEMPLATE_DRAG_MIME_TYPE } from "@/routes/knowledge/-components/template-drag";
import { TemplateGuidanceDialog } from "@/routes/knowledge/-components/template-guidance-dialog";
import { TemplateTagsDialog } from "@/routes/knowledge/-components/template-tags-dialog";
import { TemplateUpload } from "@/routes/knowledge/-components/template-upload";
import { useSubmittedValue } from "@/routes/knowledge/-components/use-submitted-value";
import { UseTemplateDialog } from "@/routes/knowledge/-components/use-template-dialog";

type DiscoverResponse = Awaited<ReturnType<typeof api.templates.discover.post>>;

type DiscoverData = Exclude<
  NonNullable<Extract<DiscoverResponse, { data: unknown }>["data"]>,
  Response
>;

/** The member library keeps full category rows for the category tools. */
type MemberTemplatesSource = TemplatesSource & {
  categories: TemplateCategoryItem[];
};

type TemplateListProps = {
  source: MemberTemplatesSource;
  onCategorySelect: (id: string | null) => void;
  onCreateBlank: () => void;
  onDiscovered: (file: File, schema: DiscoverData) => void;
  onLoadMore: () => void;
  onRetry: () => void;
  onSelect: (template: KnowledgeTemplate) => void;
  /** A tab after the list title leading to the published catalogue. */
  catalogueTab?: ReactNode;
};

/** The organization's template library: the shared list view with the member
 *  category tools, upload, and row actions in its slots. */
export const TemplateList = ({
  catalogueTab,
  source,
  onCategorySelect,
  onCreateBlank,
  onDiscovered,
  onLoadMore,
  onRetry,
  onSelect,
}: TemplateListProps) => {
  const t = useTranslations();
  const canCreateTemplate = usePermissions({ template: ["create"] });
  const templateActions = memberKnowledgeActions.useTemplateActions();
  const assignCategory = useAssignTemplateCategory(source.templates);
  const [discovering, setDiscovering] = useState(false);
  const [createCategoryOpen, setCreateCategoryOpen] = useState(false);
  const categoryLabels = useTemplateCategoryLabels();
  const { categories, selectedCategoryId } = source;

  const discover = async (file: File) => {
    if (!isDocxFile(file)) {
      notifyUserProblem("expected", t("templates.invalidFileType"));
      return;
    }

    setDiscovering(true);
    // `finally` rather than a straight-line reset: the caller hands this
    // promise to `detached`, so a rejected request would leave the dropzone
    // stuck in its discovering state with nothing to clear it.
    const response = await templateActions.discover(file).finally(() => {
      setDiscovering(false);
    });

    if (response.error) {
      notifyUserError(
        toAPIError(response.error),
        t("templates.discoveryFailed"),
        {
          description: userErrorMessage(
            response.error,
            t("common.unexpectedError"),
          ),
        },
      );
      return;
    }

    const { data } = response;
    if (data instanceof Response) {
      notifyUserProblem("template-discovery", t("templates.discoveryFailed"));
      return;
    }

    onDiscovered(file, data);
  };

  const dropFile = (file: File) => {
    if (!isDocxFile(file)) {
      notifyUserProblem("expected", t("templates.invalidFileType"));
      return;
    }
    // Errors are surfaced as toasts inside discover
    detached(discover(file), "template-list.discover-dropped");
  };

  return (
    <TemplateLibraryView
      actions={{
        clearCategory: () => onCategorySelect(null),
        loadMore: onLoadMore,
        retry: onRetry,
        dropFile: canCreateTemplate ? dropFile : undefined,
      }}
      catalogueTab={catalogueTab}
      emptyState={
        canCreateTemplate ? (
          <TemplateUpload
            onCreateBlank={onCreateBlank}
            onDiscovered={onDiscovered}
          />
        ) : (
          <KnowledgeStatusMessage>
            {t("templates.noTemplates")}
          </KnowledgeStatusMessage>
        )
      }
      mobileFilters={(filter) => (
        <CategoryMobileFilterBar
          canCreate={canCreateTemplate}
          categories={categories}
          extraFilters={filter.tags.map((tag) => ({
            id: tag,
            label: tag,
            active: filter.selectedTag === tag,
            icon: <TagIcon className="size-3.5" />,
            onSelect: () =>
              filter.selectTag(filter.selectedTag === tag ? null : tag),
          }))}
          labels={categoryLabels}
          onCreateCategory={() => setCreateCategoryOpen(true)}
          onSelect={onCategorySelect}
          onSelectAll={() => {
            onCategorySelect(null);
            filter.selectTag(null);
          }}
          selectedId={selectedCategoryId}
        />
      )}
      renderRow={(template, row) => (
        <MemberTemplateRow
          allTags={row.allTags}
          categories={categories}
          density={row.density}
          key={template.id}
          onAssignCategory={assignCategory}
          onSelect={() => onSelect(template)}
          template={template}
        />
      )}
      sidebar={(filter) => (
        <TemplateCategorySidebar
          categories={categories}
          onAssignCategory={assignCategory}
          onSelect={onCategorySelect}
          onSelectTag={filter.selectTag}
          selectedId={selectedCategoryId}
          selectedTag={filter.selectedTag}
          tags={filter.tags}
        />
      )}
      source={source}
      toolbar={
        canCreateTemplate && (
          <>
            <Button
              aria-label={t("templates.importFromDocument")}
              disabled={discovering}
              disabledReason={t("common.loading")}
              onClick={() =>
                openFilePicker({
                  accept: ".docx",
                  onPick: ([file]) => dropFile(file),
                })
              }
              size="xs"
              variant="outline"
            >
              <TemplateImportContent
                label={t("templates.importFromDocument")}
              />
            </Button>
            <Button
              aria-label={t("templates.newTemplate")}
              disabled={discovering}
              disabledReason={t("common.loading")}
              onClick={onCreateBlank}
              size="xs"
            >
              <CollectionCreateContent
                label={
                  discovering ? t("common.loading") : t("templates.newTemplate")
                }
              />
            </Button>
          </>
        )
      }
    >
      <CategoryFormDialog
        onOpenChange={setCreateCategoryOpen}
        open={createCategoryOpen}
      />
    </TemplateLibraryView>
  );
};

// ── Row ──────────────────────────────────────────────

/** Builds a category submenu entry, marking the current one with a check and
 *  disabling it so re-assigning to the same category is a no-op. */
const categoryAction = (
  label: string,
  current: boolean,
  onClick: () => void,
): ContextMenuAction => {
  if (current) {
    return { label, icon: <CheckIcon />, disabled: true, onClick };
  }
  return { label, onClick };
};

type MemberTemplateRowProps = {
  template: KnowledgeTemplate;
  allTags: string[];
  categories: TemplateCategoryItem[];
  density: TemplateDensity;
  onAssignCategory: ReturnType<typeof useAssignTemplateCategory>;
  onSelect: () => void;
};

/** One library row: the shared row view with the member's actions and the
 *  dialogs behind them. */
const MemberTemplateRow = ({
  template,
  allTags,
  categories,
  density,
  onAssignCategory,
  onSelect,
}: MemberTemplateRowProps) => {
  const shownCategory = useSubmittedValue(template.categoryId, {
    scopeId: templateFieldsScopeId(template.id),
    field: "categoryId",
  });
  const categoryName =
    categories.find((category) => category.id === shownCategory)?.name ?? null;
  const t = useTranslations();
  const templateActions = memberKnowledgeActions.useTemplateActions();
  const canUseTemplate = usePermissions({ template: ["use"] });
  const canUpdateTemplate = usePermissions({ template: ["update"] });
  const canDeleteTemplate = usePermissions({ template: ["delete"] });
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [tagsOpen, setTagsOpen] = useState(false);
  const [guidanceOpen, setGuidanceOpen] = useState(false);
  const [useOpen, setUseOpen] = useState(false);
  const [createCategoryOpen, setCreateCategoryOpen] = useState(false);

  const handleDelete = async () => {
    setDeleting(true);
    const removed = await Result.tryPromise(
      async () => await templateActions.remove(template.id),
    );

    setDeleting(false);

    if (removed.isErr()) {
      notifyUserError(removed.error.cause, t("templates.deleteFailed"), {
        description: userErrorFromThrown(
          removed.error,
          t("common.unexpectedError"),
        ),
      });
      return;
    }

    stellaToast.add({
      type: "success",
      title: t("templates.templateDeleted"),
    });
    setDeleteOpen(false);
  };

  const rowActions: ContextMenuAction[] = [
    {
      // Redundant with the whole-row click, but says in both the right-click
      // and ⋯ menus what the click does.
      label: canUpdateTemplate ? t("common.edit") : t("common.open"),
      icon: canUpdateTemplate ? <SquarePenIcon /> : <FileTextIcon />,
      onClick: onSelect,
    },
  ];
  if (canUseTemplate) {
    rowActions.push({
      label: t("templates.useTemplate"),
      icon: <AiActionIcon />,
      onClick: () => setUseOpen(true),
    });
  }
  rowActions.push({
    label: t("common.download"),
    icon: <DownloadIcon />,
    onClick: () =>
      detached(
        memberKnowledgeActions.downloadTemplateSource({
          templateId: template.id,
          fallback: t("common.unexpectedError"),
        }),
        "template-list.download-template-source",
      ),
  });
  if (canUpdateTemplate) {
    const categorySubmenu: ContextMenuAction[] = [
      categoryAction(t("common.uncategorized"), shownCategory === null, () =>
        detached(
          onAssignCategory(template.id, null),
          "template-list.assign-category",
        ),
      ),
    ];
    for (const category of categories) {
      categorySubmenu.push(
        categoryAction(category.name, shownCategory === category.id, () =>
          detached(
            onAssignCategory(template.id, category.id),
            "template-list.assign-category",
          ),
        ),
      );
    }
    categorySubmenu.push({
      label: t("common.createCategory"),
      icon: <PlusIcon />,
      separatorBefore: true,
      onClick: () => setCreateCategoryOpen(true),
    });
    rowActions.push(
      {
        label: t("templates.addTag"),
        icon: <TagIcon />,
        onClick: () => setTagsOpen(true),
      },
      {
        label: t("templates.usageGuidance"),
        icon: <PencilLineIcon />,
        onClick: () => setGuidanceOpen(true),
      },
      {
        label: t("templates.moveToCategory"),
        icon: <EntityKindIcon kind="folder" />,
        submenu: categorySubmenu,
      },
    );
  }
  if (canDeleteTemplate) {
    rowActions.push({
      label: t("common.delete"),
      icon: <Trash2Icon />,
      onClick: () => setDeleteOpen(true),
      variant: "destructive",
    });
  }

  const handleDragStart = (e: React.DragEvent) => {
    e.dataTransfer.setData(TEMPLATE_DRAG_MIME_TYPE, template.id);
    e.dataTransfer.effectAllowed = "move";
  };

  return (
    <TemplateRowView
      actions={{
        open: onSelect,
        use: canUseTemplate ? () => setUseOpen(true) : undefined,
        describe: canUpdateTemplate ? () => setGuidanceOpen(true) : undefined,
        menu: rowActions,
        // A row is dragged onto a category, which changes the template.
        dragStart: canUpdateTemplate ? handleDragStart : undefined,
      }}
      categoryName={categoryName}
      density={density}
      template={template}
    >
      <AlertDialog onOpenChange={setDeleteOpen} open={deleteOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("common.delete")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("templates.confirmDelete")}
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
                    detached(handleDelete(), "template-list.delete");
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

      <TemplateTagsDialog
        onOpenChange={setTagsOpen}
        open={tagsOpen}
        suggestions={allTags}
        template={template}
      />
      <TemplateGuidanceDialog
        onOpenChange={setGuidanceOpen}
        open={guidanceOpen}
        template={template}
      />
      {canUseTemplate && (
        <UseTemplateDialog
          onOpenChange={setUseOpen}
          open={useOpen}
          templateId={template.id}
          templateName={template.name}
        />
      )}
      <CategoryFormDialog
        onCreated={(category) =>
          detached(
            onAssignCategory(template.id, category.id),
            "template-list.assign-category",
          )
        }
        onOpenChange={setCreateCategoryOpen}
        open={createCategoryOpen}
      />
    </TemplateRowView>
  );
};

// ── Shared category assignment ───────────────────────

/** Assigns (or clears, when `categoryId` is null) a template's category.
 *  Mirrors the tag/guidance saves: same POST endpoint, single-field body. */
const useAssignTemplateCategory = (templates: readonly KnowledgeTemplate[]) => {
  const t = useTranslations();
  const updateTemplate = useUpdateTemplate();

  return async (templateId: string, categoryId: string | null) => {
    const saved = await Result.tryPromise(
      async () =>
        await updateTemplate({
          templateId,
          version: {
            current: templates.find((row) => row.id === templateId)?.updatedAt,
          },
          patch: {
            categoryId:
              categoryId === null
                ? null
                : toSafeId<"templateCategory">(categoryId),
          },
        }),
    );

    if (saved.isErr()) {
      notifyUserError(saved.error.cause, t("templates.saveFailed"), {
        description: userErrorFromThrown(
          saved.error,
          t("common.unexpectedError"),
        ),
      });
    }
  };
};
