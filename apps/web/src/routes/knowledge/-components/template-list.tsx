import { useState } from "react";
import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { TEMPLATE_GUIDANCE_MAX_LENGTH } from "@stll/api-contract/limits";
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
import { openFilePicker } from "@stll/ui/file-picker";
import {
  AiActionIcon,
  CheckIcon,
  DownloadIcon,
  PencilLineIcon,
  PlusIcon,
  SquarePenIcon,
  TagIcon,
  Trash2Icon,
  UploadIcon,
  XIcon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { Textarea } from "@stll/ui/textarea";
import { stellaToast } from "@stll/ui/toast";

import Tooltip from "@/components/tooltip";
import { EntityKindIcon } from "@/components/workspaces/entity-kind-icon";
import { memberKnowledgeActions } from "@/features/knowledge/member/member-knowledge";
import { TemplateLibraryView } from "@/features/knowledge/views/templates/template-list-view";
import { TemplateRowView } from "@/features/knowledge/views/templates/template-row-view";
import type {
  KnowledgeTemplate,
  TemplateDensity,
  TemplatesSource,
} from "@/features/knowledge/views/templates/templates-seam";
import { usePermissions } from "@/hooks/use-permissions";
import type { api } from "@/lib/api";
import { optionalArray } from "@/lib/arrays";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { isDocxFile } from "@/lib/consts";
import { detached } from "@/lib/detached";
import { toAPIError } from "@/lib/errors/api";
import { userErrorMessage } from "@/lib/errors/user-safe";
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
import { TemplateLanguagesField } from "@/routes/knowledge/-components/template-languages-field";
import { filterTemplateTagSuggestions } from "@/routes/knowledge/-components/template-studio-search.logic";
import { TemplateUpload } from "@/routes/knowledge/-components/template-upload";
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
  onCategoriesChanged: () => void;
  onCreateBlank: () => void;
  onDiscovered: (file: File, schema: DiscoverData) => void;
  onLoadMore: () => void;
  onSelect: (template: KnowledgeTemplate) => void;
  onDeleted: () => void;
  /** A tab after the list title leading to the published catalogue. */
  catalogueTab?: ReactNode;
};

/** The organization's template library: the shared list view with the member
 *  category tools, upload, and row actions in its slots. */
export const TemplateList = ({
  catalogueTab,
  source,
  onCategorySelect,
  onCategoriesChanged,
  onCreateBlank,
  onDiscovered,
  onLoadMore,
  onSelect,
  onDeleted,
}: TemplateListProps) => {
  const t = useTranslations();
  const canCreateTemplate = usePermissions({ template: ["create"] });
  const templateActions = useMemberTemplateActions();
  const assignCategory = useAssignTemplateCategory();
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
        loadMore: onLoadMore,
        dropFile: canCreateTemplate ? dropFile : undefined,
      }}
      catalogueTab={catalogueTab}
      emptyState={
        <TemplateUpload
          onCreateBlank={onCreateBlank}
          onDiscovered={onDiscovered}
        />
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
          onCategoriesChanged={onCategoriesChanged}
          onDeleted={onDeleted}
          onSelect={() => onSelect(template)}
          template={template}
        />
      )}
      sidebar={(filter) => (
        <TemplateCategorySidebar
          categories={categories}
          onAssignCategory={assignCategory}
          onCategoriesChanged={onCategoriesChanged}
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
              disabled={discovering}
              disabledReason={t("common.loading")}
              onClick={() =>
                openFilePicker({
                  accept: ".docx",
                  onPick: ([file]) => dropFile(file),
                })
              }
              size="sm"
              variant="outline"
            >
              <UploadIcon />
              {t("templates.importFromDocument")}
            </Button>
            <Button
              disabled={discovering}
              disabledReason={t("common.loading")}
              onClick={onCreateBlank}
              size="sm"
            >
              <PlusIcon />
              {discovering ? t("common.loading") : t("templates.newTemplate")}
            </Button>
          </>
        )
      }
    >
      <CategoryFormDialog
        onOpenChange={setCreateCategoryOpen}
        onSaved={onCategoriesChanged}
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
  onAssignCategory: (
    templateId: string,
    categoryId: string | null,
  ) => Promise<void>;
  onCategoriesChanged: () => void;
  onSelect: () => void;
  onDeleted: () => void;
};

/** One library row: the shared row view with the member's actions and the
 *  dialogs behind them. */
const MemberTemplateRow = ({
  template,
  allTags,
  categories,
  density,
  onAssignCategory,
  onCategoriesChanged,
  onSelect,
  onDeleted,
}: MemberTemplateRowProps) => {
  const categoryName =
    categories.find((category) => category.id === template.categoryId)?.name ??
    null;
  const t = useTranslations();
  const templateActions = useMemberTemplateActions();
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
    const response = await templateActions.remove(template.id);

    setDeleting(false);

    if (response.error) {
      notifyUserError(toAPIError(response.error), t("templates.deleteFailed"), {
        description: userErrorMessage(
          response.error,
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
    onDeleted();
  };

  const rowActions: ContextMenuAction[] = [
    {
      // Redundant with the whole-row click, but makes "you can edit this"
      // explicit in both the right-click and ⋯ menus.
      label: t("common.edit"),
      icon: <SquarePenIcon />,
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
      categoryAction(
        t("common.uncategorized"),
        template.categoryId === null,
        () =>
          detached(
            onAssignCategory(template.id, null),
            "template-list.assign-category",
          ),
      ),
    ];
    for (const category of categories) {
      categorySubmenu.push(
        categoryAction(category.name, template.categoryId === category.id, () =>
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
        dragStart: handleDragStart,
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
            <AlertDialogClose render={<Button variant="ghost" />}>
              {t("common.cancel")}
            </AlertDialogClose>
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
        onSaved={onCategoriesChanged}
        open={createCategoryOpen}
      />
    </TemplateRowView>
  );
};

// ── Tags dialog ──────────────────────────────────────

type TemplateTagsDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  template: KnowledgeTemplate;
  suggestions: string[];
};

const TemplateTagsDialog = ({
  open,
  onOpenChange,
  template,
  suggestions,
}: TemplateTagsDialogProps) => (
  <Dialog onOpenChange={onOpenChange} open={open}>
    {/* Mount only while open so each open re-seeds from the template. */}
    {open ? (
      <TemplateTagsDialogBody
        onOpenChange={onOpenChange}
        suggestions={suggestions}
        template={template}
      />
    ) : null}
  </Dialog>
);

const TemplateTagsDialogBody = ({
  onOpenChange,
  template,
  suggestions,
}: Omit<TemplateTagsDialogProps, "open">) => {
  const t = useTranslations();
  const templateActions = useMemberTemplateActions();
  const [tags, setTags] = useState<string[]>(() =>
    optionalArray(template.tags),
  );
  const [input, setInput] = useState("");
  const [saving, setSaving] = useState(false);

  const addTag = (value: string) => {
    const tag = value.trim();
    if (!tag || tags.includes(tag)) {
      setInput("");
      return;
    }
    setTags((current) => [...current, tag]);
    setInput("");
  };

  const matchingSuggestions = filterTemplateTagSuggestions(
    suggestions,
    tags,
    input,
  );

  const handleSave = async () => {
    setSaving(true);
    const response = await templateActions.update(template.id, {
      tags,
    });
    setSaving(false);

    if (response.error) {
      notifyUserError(toAPIError(response.error), t("templates.saveFailed"), {
        description: userErrorMessage(
          response.error,
          t("common.unexpectedError"),
        ),
      });
      return;
    }

    templateActions.invalidateTemplates();
    onOpenChange(false);
  };

  return (
    <DialogPopup className="sm:max-w-sm">
      <DialogFormState
        dirty={
          JSON.stringify(tags) !==
            JSON.stringify(optionalArray(template.tags)) || input !== ""
        }
        onDiscard={() => {
          setTags(optionalArray(template.tags));
          setInput("");
        }}
      />
      <DialogHeader>
        <DialogTitle>{t("templates.addTag")}</DialogTitle>
      </DialogHeader>
      <DialogPanel className="grid gap-3">
        {tags.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {tags.map((tag) => (
              <span
                className="bg-muted text-foreground flex items-center gap-1 rounded-full py-0.5 ps-2 pe-1 text-xs font-medium"
                key={tag}
              >
                {tag}
                <Tooltip
                  content={t("common.remove")}
                  render={
                    <Button
                      aria-label={t("common.remove")}
                      onClick={() =>
                        setTags((current) => current.filter((x) => x !== tag))
                      }
                      size="inline"
                      variant="muted"
                    />
                  }
                >
                  <XIcon className="size-3" />
                </Tooltip>
              </span>
            ))}
          </div>
        )}

        <Input
          autoFocus
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              addTag(input);
            }
          }}
          placeholder={t("templates.tagPlaceholder")}
          value={input}
        />

        {matchingSuggestions.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {matchingSuggestions.map((tag) => (
              <Button
                key={tag}
                onClick={() => addTag(tag)}
                size="chip"
                variant="secondary"
              >
                {tag}
              </Button>
            ))}
          </div>
        )}
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="ghost" />}>
          {t("common.cancel")}
        </DialogClose>
        <Button
          disabled={saving}
          disabledReason={t("common.saving")}
          onClick={() => {
            detached(handleSave(), "template-list.save");
          }}
        >
          {t("common.save")}
        </Button>
      </DialogFooter>
    </DialogPopup>
  );
};

// ── Usage-guidance dialog (when to use / when not to) ─

type TemplateGuidanceDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  template: KnowledgeTemplate;
};

const TemplateGuidanceDialog = ({
  open,
  onOpenChange,
  template,
}: TemplateGuidanceDialogProps) => (
  <Dialog onOpenChange={onOpenChange} open={open}>
    {/* Mount only while open so each open re-seeds from the template. */}
    {open ? (
      <TemplateGuidanceDialogBody
        onOpenChange={onOpenChange}
        template={template}
      />
    ) : null}
  </Dialog>
);

const TemplateGuidanceDialogBody = ({
  onOpenChange,
  template,
}: Omit<TemplateGuidanceDialogProps, "open">) => {
  const t = useTranslations();
  const templateActions = useMemberTemplateActions();
  const [whenToUse, setWhenToUse] = useState(template.whenToUse ?? "");
  const [whenNotToUse, setWhenNotToUse] = useState(template.whenNotToUse ?? "");
  const [languages, setLanguages] = useState<string[]>(template.languages);
  const [saving, setSaving] = useState(false);

  const handleSave = async () => {
    setSaving(true);
    const response = await templateActions.update(template.id, {
      whenToUse: whenToUse.trim() || null,
      whenNotToUse: whenNotToUse.trim() || null,
      languages,
    });
    setSaving(false);

    if (response.error) {
      notifyUserError(toAPIError(response.error), t("templates.saveFailed"), {
        description: userErrorMessage(
          response.error,
          t("common.unexpectedError"),
        ),
      });
      return;
    }

    templateActions.invalidateTemplates();
    onOpenChange(false);
  };

  return (
    <DialogPopup className="sm:max-w-lg">
      <DialogFormState
        dirty={
          whenToUse !== (template.whenToUse ?? "") ||
          whenNotToUse !== (template.whenNotToUse ?? "") ||
          JSON.stringify(languages) !== JSON.stringify(template.languages)
        }
        onDiscard={() => {
          setWhenToUse(template.whenToUse ?? "");
          setWhenNotToUse(template.whenNotToUse ?? "");
          setLanguages(template.languages);
        }}
      />
      <DialogHeader>
        <DialogTitle>{t("templates.usageGuidance")}</DialogTitle>
      </DialogHeader>
      <DialogPanel className="grid gap-4">
        <div className="grid gap-1.5">
          <Label htmlFor="template-when-to-use">{t("common.whenToUse")}</Label>
          <Textarea
            className="min-h-[60px]"
            id="template-when-to-use"
            maxLength={TEMPLATE_GUIDANCE_MAX_LENGTH}
            onChange={(e) => setWhenToUse(e.target.value)}
            placeholder={t("templates.whenToUsePlaceholder")}
            value={whenToUse}
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="template-when-not-to-use">
            {t("templates.whenNotToUse")}
          </Label>
          <Textarea
            className="min-h-[60px]"
            id="template-when-not-to-use"
            maxLength={TEMPLATE_GUIDANCE_MAX_LENGTH}
            onChange={(e) => setWhenNotToUse(e.target.value)}
            placeholder={t("templates.whenNotToUsePlaceholder")}
            value={whenNotToUse}
          />
        </div>
        <TemplateLanguagesField
          languages={languages}
          onChange={setLanguages}
          storedLanguages={template.languages}
        />
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="ghost" />}>
          {t("common.cancel")}
        </DialogClose>
        <Button
          disabled={saving}
          disabledReason={t("common.saving")}
          onClick={() => {
            detached(handleSave(), "template-list.save");
          }}
        >
          {t("common.save")}
        </Button>
      </DialogFooter>
    </DialogPopup>
  );
};

// ── Shared category assignment ───────────────────────

/** Assigns (or clears, when `categoryId` is null) a template's category.
 *  Mirrors the tag/guidance saves: same POST endpoint, single-field body. */
const useAssignTemplateCategory = () => {
  const t = useTranslations();
  const templateActions = useMemberTemplateActions();

  return async (templateId: string, categoryId: string | null) => {
    const response = await templateActions.update(templateId, {
      categoryId:
        categoryId === null ? null : toSafeId<"templateCategory">(categoryId),
    });

    if (response.error) {
      notifyUserError(toAPIError(response.error), t("templates.saveFailed"), {
        description: userErrorMessage(
          response.error,
          t("common.unexpectedError"),
        ),
      });
      return;
    }

    templateActions.invalidateTemplates();
  };
};

// ── Member template writes ───────────────────────────

const useMemberTemplateActions = () => {
  const activeOrganizationId = useAuthenticatedUser().activeOrganizationId;
  return memberKnowledgeActions.useTemplateActions(activeOrganizationId);
};
