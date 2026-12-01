import { Fragment, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  DIRECTLY_CREATABLE_VIEW_LAYOUTS,
  isRequiredViewLayout,
  isSingleViewLayout,
  type RequiredViewLayoutType,
} from "@stll/api-contract";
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
import {
  BookmarkIcon,
  BookmarkPlusIcon,
  DuplicateIcon,
  PencilIcon,
  PlusIcon,
  Trash2Icon,
} from "@stll/ui/icons";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "@stll/ui/menu";
import { MenuPreviewLayout } from "@stll/ui/preview-pane";
import { WorkspaceViewSwitcher } from "@stll/workspace-ui/view-switcher";

import {
  withDragAnnouncementData,
  withDropAnnouncementData,
} from "@/components/drag-and-drop-live-region.logic";
import { InlineEdit } from "@/components/inline-edit";
import { useAnchoredMenu } from "@/components/inspector/use-anchored-menu";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { CreateNamedItemDialog } from "@/components/workspaces/create-named-item-dialog";
import { usePermissions } from "@/hooks/use-permissions";
import { getLangDir, useI18nStore } from "@/i18n/i18n-store";
import type { TranslationKey } from "@/i18n/types";
import type { ViewLayout, ViewLayoutType } from "@/lib/api-contract";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useCallerFeatureEnabled } from "@/lib/organization/feature-access/access";
import { CALLER_FEATURE } from "@/lib/organization/feature-access/surfaces";
import { queryView } from "@/lib/query-view.logic";
import type { WorkspaceView } from "@/lib/types";
import { createUuid } from "@/lib/uuid";
import {
  useConvertView,
  useCreateView,
  useDeleteView,
  useReorderViews,
  useUpdateView,
} from "@/lib/workspaces/mutations/views";
import { viewsOptions } from "@/lib/workspaces/queries/views";
import { EMPTY_AVT_LAYOUT, switcherViews } from "@/lib/workspaces/view-layout";
import { SaveAsTemplateDialog } from "@/routes/_protected.workspaces/$workspaceId/-components/view/save-as-template-dialog";
import { TemplatePickerDialog } from "@/routes/_protected.workspaces/$workspaceId/-components/view/template-picker-dialog";
import { VIEW_LAYOUT_ICONS } from "@/routes/_protected.workspaces/$workspaceId/-components/view/view-layout-icons.logic";
import { unavailableViewLayouts } from "@/routes/_protected.workspaces/$workspaceId/-components/view/view-layout-options.logic";
import type { ViewLayoutPreviewKind } from "@/routes/_protected.workspaces/$workspaceId/-components/view/view-layout-preview";
import { ViewLayoutPreview } from "@/routes/_protected.workspaces/$workspaceId/-components/view/view-layout-preview";

const LAYOUT_LABEL_KEYS = {
  overview: "workspaces.views.layouts.overview",
  table: "workspaces.views.layouts.table",
  filesystem: "workspaces.views.layouts.list",
  kanban: "workspaces.views.layouts.kanban",
  calendar: "workspaces.views.layouts.calendar",
  timeline: "workspaces.views.layouts.timeline",
  avt: "workspaces.views.layouts.avt",
  correspondence: "correspondence.title",
} as const satisfies Record<ViewLayoutType, TranslationKey>;

const emptyLayout = (
  type: RequiredViewLayoutType | "correspondence",
): ViewLayout => {
  const base = {
    filters: [],
    sorts: [],
    hiddenProperties: [],
    calculations: [],
  };

  if (type === "table") {
    return {
      version: 1,
      type,
      ...base,
      columnOrder: [],
      columnPinning: [],
    };
  }

  return { version: 1, type, ...base };
};

const defaultLayouts = {
  overview: emptyLayout("overview"),
  table: emptyLayout("table"),
  filesystem: emptyLayout("filesystem"),
  kanban: emptyLayout("kanban"),
  calendar: {
    version: 1,
    type: "calendar",
    filters: [],
    sorts: [],
    hiddenProperties: [],
    calculations: [],
    datePropertyId: "_start-date",
    mode: "month",
  },
  timeline: {
    version: 1,
    type: "timeline",
    filters: [],
    sorts: [],
    hiddenProperties: [],
    calculations: [],
    startDatePropertyId: "_created-at",
    endDatePropertyId: "_created-at",
    zoom: "month",
    showTable: false,
  },
  avt: EMPTY_AVT_LAYOUT,
  correspondence: emptyLayout("correspondence"),
} as const satisfies Record<ViewLayoutType, ViewLayout>;

const LAYOUT_OPTIONS = DIRECTLY_CREATABLE_VIEW_LAYOUTS;

type ViewSwitcherProps = {
  workspaceId: string;
  activeViewId: string;
  onViewChange: (viewId: string) => void;
};

export const ViewSwitcher = ({
  workspaceId,
  activeViewId,
  onViewChange,
}: ViewSwitcherProps) => {
  const t = useTranslations();
  const canCreateView = usePermissions({ view: ["create"] });
  const canUpdateView = usePermissions({ view: ["update"] });
  const direction = useI18nStore((state) => getLangDir(state.lang));
  const avtEnabled = useCallerFeatureEnabled(CALLER_FEATURE.verification);
  const allViewsQuery = useQuery(viewsOptions(workspaceId));
  const allViewsView = queryView(allViewsQuery);
  const allViews = allViewsView.type === "items" ? allViewsView.items : [];
  const views = switcherViews(allViews, avtEnabled);
  const createView = useCreateView(workspaceId);
  const reorderViews = useReorderViews(workspaceId);
  const [renamingViewId, setRenamingViewId] = useState<string | null>(null);
  const viewActions = useViewActionsMenu({
    workspaceId,
    onRenameView: setRenamingViewId,
  });
  const [isTemplatePickerOpen, setIsTemplatePickerOpen] = useState(false);
  const [newLayout, setNewLayout] = useState<ViewLayoutType | null>(null);
  // A matter holds at most one overview and one correspondence view, so the
  // menus stop offering a layout the matter already has.
  const heldSingleLayouts = new Set<ViewLayoutType>(
    allViews
      .map((view) => view.layout.type)
      .filter((layoutType) => isSingleViewLayout(layoutType)),
  );
  const disallowedTemplateLayouts = unavailableViewLayouts({
    heldSingleLayouts,
    avtEnabled,
  });
  const createLayoutOptions = LAYOUT_OPTIONS.filter(
    (layoutType) => !disallowedTemplateLayouts.has(layoutType),
  );
  // Views hidden from the switcher keep their place after the shown ones:
  // the server takes a reorder only when it names every view.
  const hiddenViewIds = allViews
    .filter((view) => !views.includes(view))
    .map((view) => view.id);
  const handleReorder = (reordered: string[]) => {
    reorderViews.mutate(
      { viewIds: [...reordered, ...hiddenViewIds] },
      {
        onError: (error) => {
          notifyUserError(error, t("errors.failedToReorderViews"));
        },
      },
    );
  };

  const addControl = canCreateView ? (
    <Menu>
      <MenuTrigger
        aria-label={t("common.add")}
        render={
          <Button
            disabled={createView.isPending}
            disabledReason={t("common.creating")}
            size="icon-xs"
            variant="ghost"
          />
        }
      >
        <PlusIcon />
      </MenuTrigger>
      <MenuPopup>
        <ViewLayoutMenuContent
          options={[
            ...createLayoutOptions.map((layoutType) => ({
              kind: layoutType,
              icon: VIEW_LAYOUT_ICONS[layoutType],
              label: t(LAYOUT_LABEL_KEYS[layoutType]),
              onSelect: () => {
                if (!isSingleViewLayout(layoutType)) {
                  setNewLayout(layoutType);
                  return;
                }
                // The API relocalizes a single layout's canonical default name.
                createView.mutate(
                  {
                    id: createUuid(),
                    name: t(LAYOUT_LABEL_KEYS[layoutType]),
                    layout: defaultLayouts[layoutType],
                  },
                  {
                    onSuccess: (view) => onViewChange(view.id),
                    onError: (error) => {
                      notifyUserError(error, t("errors.failedToCreateView"));
                    },
                  },
                );
              },
            })),
            {
              kind: "template",
              icon: BookmarkIcon,
              label: t("workspaces.views.useTemplate"),
              onSelect: () => setIsTemplatePickerOpen(true),
              separatorBefore: true,
            },
          ]}
          workspaceId={workspaceId}
        />
      </MenuPopup>
    </Menu>
  ) : null;

  if (allViewsView.type === "pending" || allViewsView.type === "error") {
    return <QueryViewFeedback view={allViewsView} />;
  }

  return (
    <>
      <QueryViewFeedback view={allViewsView} />
      <WorkspaceViewSwitcher
        activeViewId={activeViewId}
        addControl={addControl}
        ariaLabel={t("workspaces.views.switcherLabel")}
        direction={direction}
        overflowLabel={t("common.showMore")}
        editing={
          renamingViewId
            ? {
                viewId: renamingViewId,
                renderLabel: (view) => (
                  <ViewRenameEditor
                    key={view.id}
                    onStop={() =>
                      setRenamingViewId((current) =>
                        current === view.id ? null : current,
                      )
                    }
                    view={view}
                    workspaceId={workspaceId}
                  />
                ),
              }
            : null
        }
        onViewChange={onViewChange}
        onViewContextMenu={(view, event) => {
          const isLastOfLayout =
            isRequiredViewLayout(view.layout.type) &&
            views.filter(
              (candidate) => candidate.layout.type === view.layout.type,
            ).length <= 1;
          viewActions.openFor({
            view,
            canDelete: !isLastOfLayout,
            event,
          });
        }}
        onViewDoubleClick={(view, event) => {
          if (!canUpdateView) {
            return;
          }
          event.preventDefault();
          setRenamingViewId(view.id);
        }}
        actionMenu={{
          label: t("common.actions"),
          onOpenChange: (view, open) => {
            if (!open) {
              return;
            }
            viewActions.setTarget({
              view,
              canDelete:
                !isRequiredViewLayout(view.layout.type) ||
                views.filter(
                  (candidate) => candidate.layout.type === view.layout.type,
                ).length > 1,
            });
          },
          renderItems: (view) => {
            if (view.id !== activeViewId) {
              return null;
            }
            const isLastOfLayout =
              isRequiredViewLayout(view.layout.type) &&
              views.filter(
                (candidate) => candidate.layout.type === view.layout.type,
              ).length <= 1;
            return viewActions.renderItems({
              view,
              canDelete: !isLastOfLayout,
            });
          },
        }}
        renderIcon={(view) => {
          const Icon = VIEW_LAYOUT_ICONS[view.layout.type];
          return <Icon className="size-3.5 shrink-0" />;
        }}
        reorder={
          canUpdateView
            ? {
                getDragData: (view) => withDragAnnouncementData({}, view.name),
                getDropData: (view) =>
                  withDropAnnouncementData(
                    {},
                    { type: "reorder", name: view.name },
                  ),
                isBlocked: viewActions.isAnyMenuOpen,
                onReorder: handleReorder,
              }
            : null
        }
        views={views}
      />
      {canCreateView && newLayout !== null && (
        <CreateNamedItemDialog
          maxLength={DEFAULT_VARCHAR_MAX_LENGTH}
          onClose={() => setNewLayout(null)}
          onCreate={async (name) => {
            const created = await Result.tryPromise(async () =>
              createView.mutateAsync({
                id: createUuid(),
                name,
                layout: defaultLayouts[newLayout],
              }),
            );
            if (Result.isError(created)) {
              return false;
            }
            onViewChange(created.value.id);
            return true;
          }}
          title={t("workspaces.views.newView", {
            layout: t(LAYOUT_LABEL_KEYS[newLayout]),
            layoutType: newLayout,
          })}
        />
      )}
      {canCreateView && (
        <TemplatePickerDialog
          disallowedLayoutTypes={disallowedTemplateLayouts}
          onCreated={onViewChange}
          onOpenChange={setIsTemplatePickerOpen}
          open={isTemplatePickerOpen}
          workspaceId={workspaceId}
        />
      )}
      {viewActions.overlays}
    </>
  );
};

type ViewLayoutMenuOption = {
  kind: ViewLayoutPreviewKind;
  icon: React.ElementType;
  label: string;
  onSelect: () => void;
  separatorBefore?: boolean;
};

type ViewLayoutMenuContentProps = {
  options: ViewLayoutMenuOption[];
  workspaceId: string;
};

const ViewLayoutMenuContent = ({
  options,
  workspaceId,
}: ViewLayoutMenuContentProps) => {
  const [highlightedKind, setHighlightedKind] =
    useState<ViewLayoutPreviewKind | null>(null);
  const previewKind = options.some(({ kind }) => kind === highlightedKind)
    ? highlightedKind
    : (options.at(0)?.kind ?? null);

  return (
    <MenuPreviewLayout
      preview={
        <ViewLayoutPreview kind={previewKind} workspaceId={workspaceId} />
      }
    >
      {options.map(({ kind, icon: Icon, label, onSelect, separatorBefore }) => (
        <Fragment key={kind}>
          {separatorBefore && <MenuSeparator />}
          <MenuItem
            onClick={onSelect}
            onFocus={() => setHighlightedKind(kind)}
            onMouseEnter={() => setHighlightedKind(kind)}
          >
            <Icon />
            {label}
          </MenuItem>
        </Fragment>
      ))}
    </MenuPreviewLayout>
  );
};

type ViewRenameEditorProps = {
  workspaceId: string;
  view: WorkspaceView;
  onStop: () => void;
};

const ViewRenameEditor = ({
  workspaceId,
  view,
  onStop,
}: ViewRenameEditorProps) => {
  const { id, name } = view;
  const t = useTranslations();
  const [renameValue, setRenameValue] = useState(name);
  const updateView = useUpdateView(workspaceId);

  const handleRename = () => {
    const trimmed = renameValue.trim();
    if (trimmed.length === 0 || trimmed === name) {
      onStop();
      setRenameValue(name);
      return;
    }

    updateView.mutate(
      { viewId: id, name: trimmed },
      {
        onSuccess: onStop,
        onError: (error) => {
          notifyUserError(error, t("errors.failedToRenameView"));
          onStop();
          setRenameValue(name);
        },
      },
    );
  };

  return (
    <InlineEdit
      maxLength={DEFAULT_VARCHAR_MAX_LENGTH}
      onCancel={() => {
        onStop();
        setRenameValue(name);
      }}
      onChange={setRenameValue}
      onCommit={handleRename}
      value={renameValue}
    />
  );
};

type UseViewActionsMenuOptions = {
  workspaceId: string;
  onRenameView: (viewId: string) => void;
};

type ViewActionsTarget = {
  view: WorkspaceView;
  canDelete: boolean;
};

type OpenViewActionsArgs = ViewActionsTarget & {
  event: React.MouseEvent<HTMLElement>;
};

/**
 * Single, shared view-actions menu for the whole switcher. One
 * instance owns the mutations, dialogs, and cursor-anchored menu;
 * `openFor` retargets it at the right-clicked (or three-dot) view,
 * so per-tab mounting of mutations and dialogs is avoided.
 */
const useViewActionsMenu = ({
  workspaceId,
  onRenameView,
}: UseViewActionsMenuOptions) => {
  const t = useTranslations();
  const canCreateView = usePermissions({ view: ["create"] });
  const canUpdateView = usePermissions({ view: ["update"] });
  const canDeleteView = usePermissions({ view: ["delete"] });
  const createView = useCreateView(workspaceId);
  const convertView = useConvertView(workspaceId);
  const deleteView = useDeleteView(workspaceId);
  const [target, setTarget] = useState<ViewActionsTarget | null>(null);
  const [isSaveTemplateOpen, setIsSaveTemplateOpen] = useState(false);
  const [isDeleteOpen, setIsDeleteOpen] = useState(false);

  const hasActions = canUpdateView || canCreateView || canDeleteView;

  const handleDuplicate = (view: WorkspaceView) => {
    createView.mutate(
      {
        id: createUuid(),
        name: t("workspaces.views.copySuffix", {
          name: view.name,
        }),
        layout: view.layout,
      },
      {
        onError: (error) => {
          notifyUserError(error, t("errors.failedToDuplicateView"));
        },
      },
    );
  };

  const handleDelete = (viewId: string) => {
    deleteView.mutate(
      { viewId },
      {
        onError: (error) => {
          notifyUserError(error, t("errors.failedToDeleteView"));
        },
      },
    );
  };

  const renderItems = ({ view, canDelete }: ViewActionsTarget) => {
    if (!hasActions) {
      return null;
    }
    const { id, layout } = view;
    const Icon = VIEW_LAYOUT_ICONS[layout.type];
    return (
      <>
        {canUpdateView && (
          <MenuItem onClick={() => onRenameView(id)}>
            <PencilIcon />
            {t("common.rename")}
          </MenuItem>
        )}
        {canCreateView && !isSingleViewLayout(layout.type) && (
          <MenuItem onClick={() => handleDuplicate(view)}>
            <DuplicateIcon />
            {t("common.duplicate")}
          </MenuItem>
        )}
        {canCreateView && (
          <MenuItem onClick={() => setIsSaveTemplateOpen(true)}>
            <BookmarkPlusIcon />
            {t("workspaces.views.saveAsTemplate")}
          </MenuItem>
        )}
        {canUpdateView && (
          <MenuSub>
            <MenuSubTrigger>
              <Icon />
              {t("common.convertTo")}
            </MenuSubTrigger>
            <MenuSubPopup>
              <ViewLayoutMenuContent
                options={LAYOUT_OPTIONS.flatMap((layoutType) => {
                  // An AVT view checks documents against a list; no other
                  // layout's records carry over into one.
                  if (
                    layoutType === layout.type ||
                    layoutType === "avt" ||
                    isSingleViewLayout(layoutType)
                  ) {
                    return [];
                  }
                  return [
                    {
                      kind: layoutType,
                      icon: VIEW_LAYOUT_ICONS[layoutType],
                      label: t(LAYOUT_LABEL_KEYS[layoutType]),
                      onSelect: () => {
                        convertView.mutate(
                          {
                            viewId: id,
                            targetType: layoutType,
                          },
                          {
                            onError: (error) => {
                              notifyUserError(
                                error,
                                t("errors.failedToChangeViewType"),
                              );
                            },
                          },
                        );
                      },
                    },
                  ];
                })}
                workspaceId={workspaceId}
              />
            </MenuSubPopup>
          </MenuSub>
        )}
        {(canUpdateView || canCreateView) && canDeleteView && <MenuSeparator />}
        {canDeleteView && (
          <MenuItem
            disabled={!canDelete}
            onClick={() => setIsDeleteOpen(true)}
            variant="destructive"
          >
            <Trash2Icon />
            {t("common.delete")}
          </MenuItem>
        )}
      </>
    );
  };

  const contextMenu = useAnchoredMenu({
    children: target ? renderItems(target) : null,
  });

  const openFor = ({ view, canDelete, event }: OpenViewActionsArgs) => {
    if (!hasActions) {
      return;
    }
    setTarget({ view, canDelete });
    contextMenu.openAt(event);
  };

  const overlays = (
    <>
      {canCreateView && target && (
        <SaveAsTemplateDialog
          key={target.view.id}
          defaultName={target.view.name}
          layout={target.view.layout}
          onOpenChange={setIsSaveTemplateOpen}
          open={isSaveTemplateOpen}
          workspaceId={workspaceId}
        />
      )}
      {canDeleteView && target && (
        <AlertDialog onOpenChange={setIsDeleteOpen} open={isDeleteOpen}>
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {t("workspaces.views.deleteView")}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {t("common.deleteConfirmDescription", {
                  name: target.view.name,
                })}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose render={<Button variant="ghost" />}>
                {t("common.cancel")}
              </AlertDialogClose>
              <AlertDialogClose
                render={
                  <Button
                    onClick={() => handleDelete(target.view.id)}
                    variant="destructive"
                  />
                }
              >
                {t("common.delete")}
              </AlertDialogClose>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      )}
      {contextMenu.element}
    </>
  );

  // Context menus also block the shared switcher’s drag interactions.
  const isAnyMenuOpen = contextMenu.open;

  return { openFor, renderItems, setTarget, overlays, isAnyMenuOpen };
};
