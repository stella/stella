import type { ComponentProps, ComponentType, RefObject } from "react";
import { Fragment, useRef, useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import type { PlaybookRunProjection } from "@stll/api-contract";
import { VIEW_FILTERS_MAX } from "@stll/api-contract";
import type { AIActionKind } from "@stll/api-contract/organization-ai-availability";
import { RESOURCE_TYPE } from "@stll/api-contract/resource-ref";
import { Button } from "@stll/ui/button";
import { DottedDetail } from "@stll/ui/dotted-detail";
import {
  AiActionIcon,
  CalendarIcon,
  ClockIcon,
  DownloadIcon,
  EllipsisIcon,
  FilterIcon,
  LanguagesIcon,
  ListTreeIcon,
  PlayIcon,
  XIcon,
} from "@stll/ui/icons";
import { Loader } from "@stll/ui/loader";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "@stll/ui/menu";
import { Select, SelectItem, SelectPopup, SelectValue } from "@stll/ui/select";
import { stellaToast } from "@stll/ui/toast";
import {
  ViewToolbarChrome,
  ViewToolbarSelectTrigger,
} from "@stll/ui/view-toolbar";
import { ViewToolbarChip, ViewToolbarChips } from "@stll/ui/view-toolbar-shell";

import { CsvIcon, DocxIcon, XlsxIcon } from "@/components/document-icon";
import { FolderExpandToggle } from "@/components/file-tree/folder-expand-toggle";
import { FloatingSelectionBar } from "@/components/floating-selection-bar";
import {
  QueryViewFeedback,
  SettledQueryViewFeedback,
} from "@/components/query-view-feedback";
import { AiColumnSelectionAction } from "@/components/workspaces/ai-column-run-controls";
import { BulkAddColumns } from "@/components/workspaces/bulk-add-columns";
import { useStartWorkflow } from "@/components/workspaces/hooks/use-start-workflow";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter, useFormattingLocale } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { sessionFetch } from "@/lib/account/session-fetch";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import type { ViewLayoutPatch } from "@/lib/api-contract";
import { apiUrl } from "@/lib/api-url";
import { keysOf, normalizeOptionalArray } from "@/lib/arrays";
import { detached } from "@/lib/detached";
import { toAPIError } from "@/lib/errors/api";
import type { ToAPIErrorProps } from "@/lib/errors/api";
import { ClientOperationError } from "@/lib/errors/client";
import { userErrorMessage } from "@/lib/errors/user-safe";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { getExportBaseName, getExportFileName } from "@/lib/export-download";
import { prepareDownload } from "@/lib/files/word-download";
import { playbooksOptions } from "@/lib/knowledge/queries";
import { CapabilityAction } from "@/lib/organization/feature-access/capability-actions";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import type { WorkspaceProperty, WorkspaceView } from "@/lib/types";
import { useUpdateView } from "@/lib/workspaces/mutations/views";
import { workspaceOptions } from "@/lib/workspaces/queries";
import {
  workspaceFilesOptions,
  workspaceFoldersOptions,
} from "@/lib/workspaces/queries/entities";
import {
  propertiesKeys,
  propertiesOptions,
} from "@/lib/workspaces/queries/properties";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";
import { useWorkspaceStore } from "@/lib/workspaces/store";
import { useTableStore } from "@/lib/workspaces/table-store";
import { isTableView } from "@/lib/workspaces/view-layout";
import { ExistingFileOrganizerDialog } from "@/routes/_protected.workspaces/$workspaceId/-components/existing-file-organizer-dialog";
import { ExtractionRunProgress } from "@/routes/_protected.workspaces/$workspaceId/-components/extraction-run-progress";
import { selectedColumnRun } from "@/routes/_protected.workspaces/$workspaceId/-components/property-popover.logic";
import { RowActions } from "@/routes/_protected.workspaces/$workspaceId/-components/row-actions";
import { KanbanGroupingSettings } from "@/routes/_protected.workspaces/$workspaceId/-components/view-grouping-controls";
import { useFilterControls } from "@/routes/_protected.workspaces/$workspaceId/-components/view-toolbar-filters";
import { ExportReportControl } from "@/routes/_protected.workspaces/$workspaceId/-components/view/export-report-dialog";
import {
  autoRunNotices,
  isPlaybookMatterRefusal,
} from "@/routes/_protected.workspaces/$workspaceId/-components/view/playbook-run-notice.logic";
import { TranslateAnswersControl } from "@/routes/_protected.workspaces/$workspaceId/-components/view/translate-answers-control";
import {
  admitsOnlyTaskKind,
  includesListItems,
} from "@/routes/_protected.workspaces/$workspaceId/-components/view/view-kind-filters";
import { ViewToolbarSearch } from "@/routes/_protected.workspaces/$workspaceId/-components/view/view-toolbar-search";
import { SortChips } from "@/routes/_protected.workspaces/$workspaceId/-components/view/view-toolbar-sorts";
import {
  useTableGroupLabel,
  ViewMenu,
} from "@/routes/_protected.workspaces/$workspaceId/-components/view/view-toolbar-view-menu";
import {
  ADDITIONAL_DATES_BUTTON,
  ADDITIONAL_DATES_ICON_CLASS,
  CALENDAR_MODE_LABEL_KEYS,
  CALENDAR_SHOW_BY_LABEL_CLASS,
  FILE_ORGANIZER_BUTTON,
  FileOrganizerActionContent,
  INTERNAL_DATE_OPTIONS,
  ownDateLabelKey,
  TABLE_MORE_BUTTON,
  TABLE_MORE_ICON_CLASS,
  TASK_DATE_OPTIONS,
  TIMELINE_DATE_LABEL_CLASS,
  TIMELINE_ZOOM_LABEL_KEYS,
  TOOLBAR_CHOICE_ROW_CLASS,
  TOOLBAR_FIELD_ROW_CLASS,
  TOOLBAR_GROUP_CHIP_CLASS,
  TOOLBAR_WORD_BUTTON,
  toolbarChoiceButton,
  ToolbarWordContent,
  ViewToolbarDivider,
} from "@/routes/_protected.workspaces/$workspaceId/-components/view/view-toolbar.pending";

import { useMatterColumnToggleGroups } from "./matter-column-toggle-groups";

const protectedRouteApi = getRouteApi("/_protected");

type ViewToolbarProps = {
  /** The pane this toolbar and its view body share; the find bar's root. */
  paneRef: RefObject<HTMLElement | null>;
  view: WorkspaceView;
  workspaceId: string;
};

const UnknownFilterChip = ({
  count,
  onRemove,
}: {
  count: number;
  onRemove: (() => void) | undefined;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const label = t("workspaces.views.unknownFilter");
  return (
    <ViewToolbarChip>
      <span className="inline-flex h-7 items-center gap-1.5 px-2 text-sm font-medium whitespace-nowrap sm:h-6 sm:text-xs">
        <DottedDetail
          title={label}
          detail={t("workspaces.views.unknownFilterDetail")}
        >
          {label}
          {count > 1 && <> {format.number(count)}</>}
        </DottedDetail>
      </span>
      {onRemove !== undefined && (
        <Button
          aria-label={`${t("common.remove")} ${label}`}
          onClick={onRemove}
          size="icon-xs"
          variant="ghost"
        >
          <XIcon />
        </Button>
      )}
    </ViewToolbarChip>
  );
};

function useViewActions(view: WorkspaceView, workspaceId: string) {
  const propertiesQuery = useQuery(
    resourceQueryOptions(propertiesOptions(workspaceId), {
      resources: [RESOURCE_TYPE.PROPERTY],
      scope: { type: "workspace", workspaceId },
    }),
  );
  const propertiesView = queryView(propertiesQuery);
  const properties =
    propertiesView.type === "items" ? propertiesView.items : [];
  const selectedEntities = useTableStore(
    (s) => s.selectedEntities[workspaceId]?.[view.id],
  );
  const aiProperties =
    view.layout.type === "table"
      ? properties.filter(
          (property) =>
            property.tool.type === "ai-model" &&
            !view.layout.hiddenProperties.includes(property.id),
        )
      : [];

  return { propertiesView, properties, selectedEntities, aiProperties };
}
export const ViewToolbar = ({
  paneRef,
  view,
  workspaceId,
}: ViewToolbarProps) => {
  const { propertiesView, properties, selectedEntities, aiProperties } =
    useViewActions(view, workspaceId);
  const updateView = useUpdateView(workspaceId);
  const { filters, sorts } = view.layout;
  const folderState = useWorkspaceStore((s) => s.folderState);
  const toggleAllFolders = useWorkspaceStore((s) => s.toggleAllFolders);
  // Assignee sub-grouping needs a board scoped to tasks alone (see
  // kanban-view.logic.ts's `assigneeGroup`); a view admitting several kinds,
  // or one that does not provably restrict its kinds, does not offer it.
  const allowAssigneeGrouping = admitsOnlyTaskKind(filters);

  const layoutType = view.layout.type;
  const mayUpdate = usePermissions({ view: ["update"] });
  const readOnlyFiles = layoutType === "filesystem" && !mayUpdate;
  const handleUpdate = (layout: ViewLayoutPatch) => {
    if (readOnlyFiles) {
      return;
    }
    updateView.mutate({ viewId: view.id, layout });
  };
  const columnToggleGroups = useMatterColumnToggleGroups(properties);
  const t = useTranslations();
  const unknownFilterCount = view.unknownFilterCount ?? 0;
  const { addFilter, chips: filterChips } = useFilterControls({
    unknownFilterCount,
    addButton: (disabled) => (
      <Button
        aria-label={t("workspaces.views.filter")}
        disabled={disabled}
        disabledReason={t("workspaces.views.filterLimit", {
          limit: VIEW_FILTERS_MAX,
        })}
        size={TOOLBAR_WORD_BUTTON.size}
        variant={TOOLBAR_WORD_BUTTON.variant}
      >
        <ToolbarWordContent
          icon={<FilterIcon />}
          label={t("workspaces.views.filter")}
        />
      </Button>
    ),
    facetContext: { workspaceId, filters },
    filters,
    onUpdate: (updatedFilters) =>
      handleUpdate({ type: layoutType, filters: updatedFilters }),
    properties,
    removable: true,
    showsTasks: layoutType !== "table" || includesListItems(filters),
  });
  const groupLabel = useTableGroupLabel(
    view.layout.type === "table" ? view.layout.groupByPropertyId : undefined,
    properties,
  );
  const knownChips = (
    <>
      {filterChips}
      <SortChips
        onUpdate={(updatedSorts) =>
          handleUpdate({ type: layoutType, sorts: updatedSorts })
        }
        properties={properties}
        sorts={sorts}
      />
      {groupLabel !== null && (
        <ViewToolbarChip>
          <span className={TOOLBAR_GROUP_CHIP_CLASS}>
            <ListTreeIcon className="text-muted-foreground size-3.5" />
            <span className="text-muted-foreground font-normal">
              {t("workspaces.views.groupBy")}
            </span>
            {groupLabel}
          </span>
          <Button
            aria-label={`${t("common.remove")} ${t("workspaces.views.groupBy")} ${groupLabel}`}
            onClick={() =>
              handleUpdate({ type: "table", groupByPropertyId: null })
            }
            size="icon-xs"
            variant="ghost"
          >
            <XIcon />
          </Button>
        </ViewToolbarChip>
      )}
    </>
  );
  const hasChips =
    unknownFilterCount > 0 ||
    filters.length > 0 ||
    sorts.length > 0 ||
    groupLabel !== null;
  return (
    <>
      {hasChips && (
        <ViewToolbarChips>
          {unknownFilterCount > 0 && (
            <UnknownFilterChip
              count={unknownFilterCount}
              onRemove={
                !mayUpdate
                  ? undefined
                  : () =>
                      updateView.mutate({
                        viewId: view.id,
                        removeUnknownFilters: true,
                      })
              }
            />
          )}
          {readOnlyFiles ? (
            <fieldset className="contents" disabled>
              {knownChips}
            </fieldset>
          ) : (
            knownChips
          )}
        </ViewToolbarChips>
      )}

      <ViewToolbarChrome data-slot="workspace-view-toolbar">
        <QueryViewFeedback view={propertiesView} />
        <ExtractionRunProgress workspaceId={workspaceId} />

        {view.layout.type === "filesystem" && folderState.hasFolders && (
          <>
            <FolderExpandToggle
              allExpanded={folderState.allExpanded}
              onToggle={toggleAllFolders}
            />
            <ViewToolbarDivider />
          </>
        )}

        {isTableView(view) && (
          <ViewToolbarSearch
            paneRef={paneRef}
            properties={properties}
            view={view}
            workspaceId={workspaceId}
          />
        )}

        {!readOnlyFiles && (
          <>
            {addFilter}
            <ViewMenu
              columnGroups={columnToggleGroups}
              onUpdate={handleUpdate}
              properties={properties}
              view={view}
              workspaceId={workspaceId}
            />
          </>
        )}

        {view.layout.type === "kanban" && (
          <>
            <ViewToolbarDivider />
            <KanbanGroupingSettings
              allowAssigneeGrouping={allowAssigneeGrouping}
              groupByPropertyId={view.layout.groupByPropertyId}
              onChange={(change) => handleUpdate({ type: "kanban", ...change })}
              properties={properties}
              subgroupByPropertyId={view.layout.subgroupByPropertyId}
            />
          </>
        )}

        {view.layout.type === "calendar" && (
          <>
            <ViewToolbarDivider />
            <CalendarDatePropertyControl
              datePropertyId={view.layout.datePropertyId}
              onChange={(datePropertyId) =>
                handleUpdate({ type: "calendar", datePropertyId })
              }
              properties={properties}
            />
            <AdditionalDatesControl
              additionalDatePropertyIds={normalizeOptionalArray(
                view.layout.additionalDatePropertyIds,
              )}
              onChange={(additionalDatePropertyIds) =>
                handleUpdate({ type: "calendar", additionalDatePropertyIds })
              }
              primaryDatePropertyId={view.layout.datePropertyId}
              properties={properties}
            />
            <CalendarModeControl
              mode={view.layout.mode}
              onChange={(mode) => handleUpdate({ type: "calendar", mode })}
            />
          </>
        )}

        {view.layout.type === "timeline" && (
          <>
            <ViewToolbarDivider />
            <TimelineDatePropertyControl
              endDatePropertyId={view.layout.endDatePropertyId}
              onChange={(change) =>
                handleUpdate({ type: "timeline", ...change })
              }
              properties={properties}
              startDatePropertyId={view.layout.startDatePropertyId}
            />
            <TimelineZoomControl
              onChange={(zoom) => handleUpdate({ type: "timeline", zoom })}
              zoom={view.layout.zoom}
            />
          </>
        )}

        {view.layout.type === "filesystem" && (
          <>
            <ViewToolbarDivider />
            <FilesystemOrganizerAction workspaceId={workspaceId} />
          </>
        )}

        {view.layout.type === "table" && (
          <>
            <ViewToolbarDivider />
            <RunPlaybookControl workspaceId={workspaceId} />
            <TableExportMenu
              translate={{
                entityIds:
                  selectedEntities !== undefined && selectedEntities.length > 0
                    ? selectedEntities
                        .filter(
                          (entity) =>
                            entity.kind !== "folder" && !entity.readOnly,
                        )
                        .map((entity) => entity.entityId)
                    : undefined,
                language: view.layout.answerLanguage,
                onLanguageChange: (answerLanguage, startedViewId) => {
                  // The toolbar may now show another view; that one keeps its own language.
                  if (startedViewId === view.id) {
                    handleUpdate({ type: "table", answerLanguage });
                  }
                },
                propertyIds: aiProperties.map((property) => property.id),
              }}
              view={view}
              workspaceId={workspaceId}
            />
            {/* The one place a column is added. */}
            <BulkAddColumns
              target={{ kind: "workspace", workspaceId }}
              triggerVariant="primary"
            />
          </>
        )}
      </ViewToolbarChrome>
    </>
  );
};

export const SelectionActions = ({
  view,
  workspaceId,
}: Pick<ViewToolbarProps, "view" | "workspaceId">) => {
  const { aiProperties, selectedEntities } = useViewActions(view, workspaceId);
  const setRowSelection = useTableStore((s) => s.setRowSelection);
  const t = useTranslations();
  const startWorkflow = useStartWorkflow(workspaceId);
  const [isRunningAIColumns, setIsRunningAIColumns] = useState(false);
  const firstSelected = selectedEntities?.at(0);
  if (!firstSelected || selectedEntities === undefined) {
    return null;
  }
  const run = selectedColumnRun(
    selectedEntities,
    aiProperties.map((property) => property.id),
  );
  const runSelectedAIColumns = async () => {
    if (run.running || run.answers === 0) {
      return;
    }
    setIsRunningAIColumns(true);
    try {
      const result = await startWorkflow({
        entityIds: run.entityIds,
        propertyIds: run.propertyIds,
      });
      if (!result) {
        return;
      }
      switch (result.status) {
        case "started":
          stellaToast.add({
            title: t("workspaces.workflow.startedSuccessfully"),
            type: "success",
          });
          return;
        case "already-running":
          stellaToast.add({ title: t("common.running"), type: "info" });
          return;
        case "skipped":
          stellaToast.add({
            title: t("workspaces.workflow.noFieldsToProcess"),
            type: "info",
          });
          return;
        case "ai-unavailable":
        case "failed":
          return;
        default: {
          result satisfies never;
          panic("Unhandled workflow start status");
        }
      }
    } finally {
      setIsRunningAIColumns(false);
    }
  };

  return (
    <FloatingSelectionBar
      count={selectedEntities.length}
      placement="above-footer"
      onClear={() => setRowSelection({ workspaceId, viewId: view.id }, {})}
    >
      <RowActions
        entity={firstSelected}
        selectedEntities={
          selectedEntities.length > 1 ? selectedEntities : undefined
        }
        selectionActions
        triggerClassName="relative"
        workspaceId={workspaceId}
      />
      {(run.answers > 0 || run.running) && (
        <AiColumnSelectionAction
          placement="floating"
          answers={run.answers}
          replacesAnswers={run.replacesAnswers}
          columns={run.propertyIds.length}
          rows={run.entityIds.length}
          disabled={isRunningAIColumns || run.running}
          onRun={() =>
            detached(
              runSelectedAIColumns(),
              "view-toolbar.run-selected-ai-columns",
            )
          }
        />
      )}
    </FloatingSelectionBar>
  );
};

// -- Layout-specific controls --

type TableExportFormat = "csv" | "xlsx" | "docx";

// One row per downloadable format, in menu order. `separatorBefore` splits the
// spreadsheet formats from the document formats.
const TABLE_EXPORT_FORMATS = [
  {
    format: "csv",
    icon: CsvIcon,
    labelKey: "workspaces.views.exportCsv",
    separatorBefore: false,
  },
  {
    format: "xlsx",
    icon: XlsxIcon,
    labelKey: "workspaces.views.exportXlsx",
    separatorBefore: false,
  },
  {
    format: "docx",
    icon: DocxIcon,
    labelKey: "workspaces.views.exportDocxPlain",
    separatorBefore: true,
  },
] as const satisfies readonly {
  format: TableExportFormat;
  icon: ComponentType<{ className?: string }>;
  labelKey: TranslationKey;
  separatorBefore: boolean;
}[];

type ExportFormatIconProps = {
  Icon: ComponentType<{ className?: string }>;
  pending: boolean;
};

// The file-type icons carry their own colours, so `opacity-100` opts them out
// of the menu's default icon dimming. The spinner is the only signal that an
// export is running, so it is labelled rather than left aria-hidden.
const ExportFormatIcon = ({ Icon, pending }: ExportFormatIconProps) => {
  const t = useTranslations();

  if (pending) {
    return (
      <Loader
        className="size-4.5 sm:size-4"
        label={t("common.loading")}
        size="sm"
      />
    );
  }

  return <Icon className="size-4.5 opacity-100 sm:size-4" />;
};

type TableExportMenuProps = {
  translate: Pick<
    ComponentProps<typeof TranslateAnswersControl>,
    "entityIds" | "language" | "onLanguageChange" | "propertyIds"
  >;
  view: Pick<WorkspaceView, "id" | "name" | "unknownFilterCount">;
  workspaceId: string;
};

/** What a table does rarely: leave the product as a file, or be translated. */
const TableExportMenu = ({
  translate,
  view,
  workspaceId,
}: TableExportMenuProps) => {
  const t = useTranslations();
  const locale = useFormattingLocale();
  const analytics = useAnalytics();
  const [exportingFormat, setExportingFormat] =
    useState<TableExportFormat | null>(null);
  const [reportOpen, setReportOpen] = useState(false);
  const [translateOpen, setTranslateOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const handleExport = async (format: TableExportFormat) => {
    const offer = prepareDownload({ kind: "report", id: view.id });
    setExportingFormat(format);
    const result = await Result.tryPromise(async () => {
      const url = new URL(
        apiUrl(`/views/${workspaceId}/view/${view.id}/export`),
      );
      url.searchParams.set("format", format);

      const response = await sessionFetch(url, {
        headers: {
          "Accept-Language": locale,
        },
        timeoutMs: 60_000,
      });
      if (response.status === 413 || response.status === 409) {
        return response.status;
      }
      if (!response.ok) {
        throw new ClientOperationError({
          action: "exportTableView",
          message: "Failed to export table view",
        });
      }

      return {
        blob: await response.blob(),
        fileName:
          getExportFileName(response.headers.get("Content-Disposition")) ??
          `${getExportBaseName(view.name)}.${format}`,
      };
    });

    setExportingFormat(null);

    if (Result.isError(result)) {
      analytics.captureError(result.error, {
        fingerprintKey: "TableExportMenu.handleExport:failure",
        scope: { type: "handler", handlerId: `table-export.${format}` },
      });
      notifyUserError(result.error, t("workspaces.views.exportFailed"));
      return;
    }

    if (typeof result.value === "number") {
      notifyUserProblem(
        "expected",
        result.value === 413
          ? t("settings.organization.auditLogsExportTooLarge")
          : t("workspaces.views.exportRowsChanged"),
      );
      return;
    }
    await offer(result.value.blob, result.value.fileName);
  };

  return (
    <>
      <Menu>
        <MenuTrigger
          render={
            <Button
              aria-busy={exportingFormat !== null}
              aria-label={t("common.actions")}
              ref={triggerRef}
              size={TABLE_MORE_BUTTON.size}
              title={t("common.actions")}
              variant={TABLE_MORE_BUTTON.variant}
            />
          }
        >
          {exportingFormat === null ? (
            <EllipsisIcon className={TABLE_MORE_ICON_CLASS} />
          ) : (
            <Loader className="size-3.5" size="sm" variant="decorative" />
          )}
        </MenuTrigger>
        <MenuPopup align="end" className="min-w-52">
          <MenuSub>
            <MenuSubTrigger>
              <DownloadIcon />
              <span className="flex-1">
                {t("workspaces.views.exportTable")}
              </span>
            </MenuSubTrigger>
            <MenuSubPopup className="min-w-56">
              {(view.unknownFilterCount ?? 0) > 0 && (
                <MenuGroup>
                  <MenuGroupLabel className="max-w-64 whitespace-normal">
                    {t(
                      view.unknownFilterCount === 1
                        ? "workspaces.views.unknownFilterNotApplied"
                        : "workspaces.views.unknownFiltersNotApplied",
                    )}
                  </MenuGroupLabel>
                </MenuGroup>
              )}
              {TABLE_EXPORT_FORMATS.map((option) => (
                <Fragment key={option.format}>
                  {option.separatorBefore ? <MenuSeparator /> : null}
                  <MenuItem
                    closeOnClick={false}
                    disabled={exportingFormat !== null}
                    onClick={() => {
                      detached(
                        handleExport(option.format),
                        "view-toolbar.export",
                      );
                    }}
                  >
                    <ExportFormatIcon
                      Icon={option.icon}
                      pending={exportingFormat === option.format}
                    />
                    {t(option.labelKey)}
                  </MenuItem>
                </Fragment>
              ))}
              <MenuItem onClick={() => setReportOpen(true)}>
                <ExportFormatIcon Icon={DocxIcon} pending={false} />
                {t("workspaces.views.exportDocxTemplate")}
              </MenuItem>
            </MenuSubPopup>
          </MenuSub>
          <MenuItem onClick={() => setTranslateOpen(true)}>
            <LanguagesIcon />
            {t("aiColumns.translateAnswers")}
          </MenuItem>
        </MenuPopup>
      </Menu>
      <TranslateAnswersControl
        {...translate}
        anchor={triggerRef}
        onOpenChange={setTranslateOpen}
        open={translateOpen}
        viewId={view.id}
        workspaceId={workspaceId}
      />
      <ExportReportControl
        initialMode="download"
        onOpenChange={setReportOpen}
        open={reportOpen}
        view={view}
        workspaceId={workspaceId}
      />
    </>
  );
};

/** What a run draws, by where its results land: a column fills in a workflow. */
const PLAYBOOK_RUN_ACTION_KINDS = {
  columns: "workflow.start",
  none: "document-reviews.start",
} as const satisfies Record<PlaybookRunProjection, AIActionKind>;

/** Auto-run always lands in columns, whatever is chosen for one playbook. */
const AUTO_RUN_ACTION_KIND = PLAYBOOK_RUN_ACTION_KINDS.columns;

type RunPlaybookControlProps = {
  workspaceId: string;
};

/**
 * Runs an org playbook over the current table. The top "Auto run" entry
 * auto-detects which playbooks apply to the documents present in the matter and
 * materializes them all at once; each individual entry materializes a single
 * playbook's ASK + verdict columns and starts extraction. New columns appear
 * once the properties query refreshes.
 */
const RunPlaybookControl = ({ workspaceId }: RunPlaybookControlProps) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const activeOrganizationId = protectedRouteApi.useRouteContext({
    select: (ctx) => ctx.user.activeOrganizationId,
  });
  const [open, setOpen] = useState(false);
  const [runningPlaybookId, setRunningPlaybookId] = useState<string | null>(
    null,
  );
  const [isAutoRunning, setIsAutoRunning] = useState(false);
  // Where a run's results land. Sent explicitly on every request: the endpoint
  // takes a named projection, and the client never leaves the choice to a
  // server-side default.
  const [projection, setProjection] =
    useState<PlaybookRunProjection>("columns");

  // Deferred until the menu opens: the org playbook list isn't needed to render
  // the toolbar, and useQuery (not useSuspenseQuery) keeps a cache miss from
  // suspending the toolbar chrome.
  const {
    data: playbooksData,
    isLoading,
    isError,
  } = useQuery({
    ...playbooksOptions(activeOrganizationId),
    enabled: open,
  });
  const playbooks =
    playbooksData && "items" in playbooksData ? playbooksData.items : [];

  // Sends one run request and reports its failure. `onSettled` runs as soon
  // as the request does, before any toast; on success the menu closes and the
  // workspace's properties refetch before the started run is returned.
  const requestRun = async <Data,>(
    request: () => Promise<{
      data: Data | null;
      error: ToAPIErrorProps | null;
    }>,
    onSettled: () => void,
  ): Promise<Data | null> => {
    const result = await Result.tryPromise(request);
    onSettled();

    const reportFailure = (error: unknown, description: string) => {
      notifyUserError(error, t("workspaces.playbooks.runFailed"), {
        description,
      });
    };
    if (Result.isError(result)) {
      analytics.captureError(result.error, {
        fingerprintKey: "RunPlaybookControl.requestRun:failure",
        scope: {
          type: "handler",
          handlerId: "RunPlaybookControl.requestRun:failure",
        },
      });
      reportFailure(result.error, t("common.unexpectedError"));
      return null;
    }

    const response = result.value;
    if (response.error) {
      const refusal = toAPIError(response.error);
      if (isPlaybookMatterRefusal(refusal)) {
        const title = t("workspaces.playbooks.runFailed");
        // A type that no longer exists has no name to give a reason with.
        notifyUserProblem("expected", title, {
          description: refusal.message === title ? undefined : refusal.message,
        });
        return null;
      }
      analytics.captureError(refusal, {
        fingerprintKey: "RunPlaybookControl.requestRun:failure-2",
        scope: {
          type: "handler",
          handlerId: "RunPlaybookControl.requestRun:failure-2",
        },
      });
      reportFailure(
        refusal,
        userErrorMessage(response.error, t("common.unexpectedError")),
      );
      return null;
    }
    if (response.data === null) {
      reportFailure(undefined, t("common.unexpectedError"));
      return null;
    }

    setOpen(false);
    await queryClient.invalidateQueries({
      queryKey: propertiesKeys.all(workspaceId),
    });
    return response.data;
  };

  const handleAutoRun = async () => {
    setIsAutoRunning(true);
    const started = await requestRun(
      async () => {
        const { data, error } = await api
          .workspaces({ workspaceId: toSafeId<"workspace">(workspaceId) })
          .playbooks["auto-run"].post({});
        return { data, error };
      },
      () => setIsAutoRunning(false),
    );
    if (started === null) {
      return;
    }
    for (const notice of autoRunNotices(started)) {
      switch (notice.type) {
        case "started":
          stellaToast.add({
            type: "success",
            title: t("workspaces.playbooks.autoRunStarted", {
              count: notice.count,
            }),
          });
          break;
        case "refused":
          notifyUserProblem(
            "expected",
            t("workspaces.playbooks.autoRunRefused", { count: notice.count }),
            {
              description: started.refusals
                .map((refusal) =>
                  t("workspaces.playbooks.autoRunRefusal", {
                    name: refusal.playbookName,
                    reason: userErrorMessage(
                      { status: refusal.status, value: refusal },
                      t("workspaces.playbooks.runFailed"),
                    ),
                  }),
                )
                .join("\n"),
            },
          );
          break;
        case "no-match":
          stellaToast.add({
            type: "info",
            title: t("workspaces.playbooks.autoRunNoMatch"),
          });
          break;
        default:
          notice satisfies never;
          panic("Unknown auto-run notice", notice);
      }
    }
  };

  const handleRun = async (playbookId: string) => {
    setRunningPlaybookId(playbookId);
    const started = await requestRun(
      async () => {
        const { data, error } = await api
          .workspaces({ workspaceId: toSafeId<"workspace">(workspaceId) })
          .playbooks({ playbookId: toSafeId<"playbookDefinition">(playbookId) })
          .run.post({ projection });
        return { data, error };
      },
      () => setRunningPlaybookId(null),
    );
    if (started === null) {
      return;
    }
    const startedCount =
      projection === "none"
        ? started.documentRunCount
        : started.runPropertyCount;
    stellaToast.add({
      type: startedCount === 0 ? "info" : "success",
      title:
        projection === "none"
          ? t("workspaces.playbooks.reviewStarted", {
              count: started.documentRunCount,
            })
          : t("workspaces.playbooks.runStarted", {
              count: started.runPropertyCount,
            }),
    });
  };

  const isRunning = runningPlaybookId !== null || isAutoRunning;

  return (
    <Menu onOpenChange={setOpen} open={open}>
      <CapabilityAction
        action={{ capability: "ai", actionKind: AUTO_RUN_ACTION_KIND }}
        surface="control"
      >
        {(capabilityProps) => (
          <MenuTrigger
            render={
              <Button
                aria-label={t("workspaces.playbooks.run")}
                disabled={isRunning}
                disabledReason={t("common.running")}
                size={TOOLBAR_WORD_BUTTON.size}
                title={t("workspaces.playbooks.run")}
                variant={TOOLBAR_WORD_BUTTON.variant}
              />
            }
            {...capabilityProps}
          >
            <ToolbarWordContent
              icon={<PlayIcon />}
              from="wide"
              label={t("workspaces.playbooks.run")}
            />
          </MenuTrigger>
        )}
      </CapabilityAction>
      <MenuPopup>
        <CapabilityAction
          action={{ capability: "ai", actionKind: AUTO_RUN_ACTION_KIND }}
          surface="menu"
        >
          {(capabilityProps) => (
            <MenuItem
              closeOnClick={false}
              disabled={isRunning}
              onClick={() => {
                detached(handleAutoRun(), "view-toolbar.auto-run");
              }}
              {...capabilityProps}
            >
              <AiActionIcon className="size-3.5" />
              <span className="flex flex-col">
                <span>{t("workspaces.playbooks.autoRun")}</span>
                <span className="text-muted-foreground text-xs">
                  {t("workspaces.playbooks.autoRunHint")}
                </span>
              </span>
            </MenuItem>
          )}
        </CapabilityAction>
        <MenuSeparator />
        {/* Applies to the individual playbooks below; auto-run always
            materializes columns. */}
        <MenuGroup>
          <MenuGroupLabel>
            {t("workspaces.playbooks.projection")}
          </MenuGroupLabel>
          <MenuRadioGroup onValueChange={setProjection} value={projection}>
            <MenuRadioItem closeOnClick={false} value="columns">
              {t("workspaces.playbooks.projectionColumns")}
            </MenuRadioItem>
            <MenuRadioItem closeOnClick={false} value="none">
              {t("workspaces.playbooks.projectionNone")}
            </MenuRadioItem>
          </MenuRadioGroup>
        </MenuGroup>
        <MenuSeparator />
        {isLoading && (
          <MenuItem disabled>{t("knowledge.playbooks.loading")}</MenuItem>
        )}
        {isError && (
          <MenuItem disabled>{t("knowledge.playbooks.loadFailed")}</MenuItem>
        )}
        {!isLoading && !isError && playbooks.length === 0 && (
          <MenuItem disabled>{t("knowledge.playbooks.empty")}</MenuItem>
        )}
        {playbooks.map((playbook) => (
          <CapabilityAction
            action={{
              capability: "ai",
              actionKind: PLAYBOOK_RUN_ACTION_KINDS[projection],
            }}
            surface="menu"
            key={playbook.id}
          >
            {(capabilityProps) => (
              <MenuItem
                closeOnClick={false}
                disabled={isRunning}
                onClick={() => {
                  detached(handleRun(playbook.id), "view-toolbar.run");
                }}
                {...capabilityProps}
              >
                {playbook.name}
              </MenuItem>
            )}
          </CapabilityAction>
        ))}
      </MenuPopup>
    </Menu>
  );
};

type FilesystemOrganizerActionProps = {
  workspaceId: string;
};

const FilesystemOrganizerAction = ({
  workspaceId,
}: FilesystemOrganizerActionProps) => {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const selectedIds = useWorkspaceStore((state) => state.filesystemSelectedIds);

  // Folders and files are fetched across all paginated organizer pages,
  // independent of the FilesystemView's current page. useQuery (not
  // useSuspenseQuery) keeps a cache miss from suspending the toolbar
  // chrome — the action button just stays disabled until the data resolves.
  const foldersDataQuery = useQuery(workspaceFoldersOptions(workspaceId));
  const foldersDataView = queryView(foldersDataQuery);
  const foldersData =
    foldersDataView.type === "items" ? foldersDataView.items : undefined;
  const allFolders = normalizeOptionalArray(foldersData);
  const filesDataQuery = useQuery(workspaceFilesOptions(workspaceId));
  const filesDataView = queryView(filesDataQuery);
  const filesData =
    filesDataView.type === "items" ? filesDataView.items : undefined;
  const allFiles = normalizeOptionalArray(filesData);
  const workspaceView = queryView(useQuery(workspaceOptions(workspaceId)));

  const existingFolders = (() => {
    const folderById = new Map(
      allFolders.map((folder) => [folder.entityId, folder]),
    );
    // The visited set guards against malformed parent chains
    // (folder A → folder B → folder A) that would otherwise blow the
    // stack. A well-formed DB can't produce cycles, but the data we
    // see here comes from a client cache and is worth defending.
    const resolvePath = (folderId: string, visited: Set<string>): string => {
      if (visited.has(folderId)) {
        return "";
      }
      visited.add(folderId);
      const folder = folderById.get(folderId);
      if (!folder) {
        return "";
      }
      if (!folder.parentId) {
        return folder.name;
      }
      const parentPath = resolvePath(folder.parentId, visited);
      return parentPath ? `${parentPath}/${folder.name}` : folder.name;
    };

    return allFolders.map((folder) => ({
      entityId: folder.entityId,
      name: folder.name,
      path: resolvePath(folder.entityId, new Set()),
      parentId: folder.parentId,
    }));
  })();
  const selectedFiles = allFiles.filter((file) =>
    selectedIds.has(file.entityId),
  );
  // Fall back to all files when the persisted selection no longer
  // matches anything in the workspace; otherwise the organizer would
  // be unusably empty after the user navigates away from the folder
  // where the selection was made.
  const organizerSourceFiles =
    selectedFiles.length > 0 ? selectedFiles : allFiles;
  const organizerFiles = organizerSourceFiles.map((file) => ({
    entityId: file.entityId,
    originalName: file.fileName,
    parentId: file.parentId,
    mimeType: file.mimeType,
  }));

  const resolveOrganizerDisabledReason = () => {
    if (
      foldersDataView.type === "pending" ||
      filesDataView.type === "pending"
    ) {
      return t("common.loading");
    }
    if (foldersDataView.type === "error" || filesDataView.type === "error") {
      return t("common.loadFailed");
    }
    return t("workspaces.importOrganizer.noFilesToOrganize");
  };

  return (
    <>
      {/* The disabled button explains loading. Keep the space beside the tabs stable. */}
      <SettledQueryViewFeedback view={foldersDataView} />
      <SettledQueryViewFeedback view={filesDataView} />
      <Button
        aria-label={
          selectedFiles.length > 0
            ? t("workspaces.importOrganizer.actionSelected", {
                count: organizerFiles.length,
              })
            : t("workspaces.importOrganizer.action")
        }
        disabled={
          organizerFiles.length === 0 ||
          foldersDataView.type === "pending" ||
          foldersDataView.type === "error" ||
          filesDataView.type === "pending" ||
          filesDataView.type === "error"
        }
        disabledReason={resolveOrganizerDisabledReason()}
        onClick={() => setOpen(true)}
        size={FILE_ORGANIZER_BUTTON.size}
        title={
          selectedFiles.length > 0
            ? t("workspaces.importOrganizer.actionSelected", {
                count: organizerFiles.length,
              })
            : t("workspaces.importOrganizer.action")
        }
        type="button"
        variant={FILE_ORGANIZER_BUTTON.variant}
      >
        <FileOrganizerActionContent
          label={
            selectedFiles.length > 0
              ? t("workspaces.importOrganizer.actionSelected", {
                  count: organizerFiles.length,
                })
              : t("workspaces.importOrganizer.action")
          }
        />
      </Button>
      <ExistingFileOrganizerDialog
        existingFolders={existingFolders}
        files={organizerFiles}
        onOpenChange={setOpen}
        open={open}
        suggestMatter={
          workspaceView.type === "items" &&
          workspaceView.items.clientId === null
        }
        workspaceId={workspaceId}
      />
    </>
  );
};

// -- Calendar controls --

type ResolveDatePropertyLabelArgs = {
  dateProperties: WorkspaceProperty[];
  id: string;
};

type DatePropertyLabel =
  | { type: "custom"; value: string }
  | {
      key:
        | (typeof INTERNAL_DATE_OPTIONS)[number]["labelKey"]
        | (typeof TASK_DATE_OPTIONS)[number]["labelKey"]
        | "workspaces.views.selectProperty";
      type: "translated";
    };

const resolveDatePropertyLabel = ({
  dateProperties,
  id,
}: ResolveDatePropertyLabelArgs): DatePropertyLabel => {
  const ownKey = ownDateLabelKey(id);
  if (ownKey !== null) {
    return { key: ownKey, type: "translated" };
  }
  const propertyName = dateProperties.find((p) => p.id === id)?.name;
  if (propertyName) {
    return { type: "custom", value: propertyName };
  }
  return { key: "workspaces.views.selectProperty", type: "translated" };
};

type CalendarDatePropertyControlProps = {
  properties: WorkspaceProperty[];
  datePropertyId: string;
  onChange: (datePropertyId: string) => void;
};

const CalendarDatePropertyControl = ({
  properties,
  datePropertyId,
  onChange,
}: CalendarDatePropertyControlProps) => {
  const t = useTranslations();
  const dateProperties = properties.filter((p) => p.content.type === "date");
  const resolvedDatePropertyLabel = resolveDatePropertyLabel({
    dateProperties,
    id: datePropertyId,
  });
  const datePropertyLabel =
    resolvedDatePropertyLabel.type === "translated"
      ? t(resolvedDatePropertyLabel.key)
      : resolvedDatePropertyLabel.value;

  return (
    <span className={TOOLBAR_FIELD_ROW_CLASS}>
      <span className={CALENDAR_SHOW_BY_LABEL_CLASS}>
        {t("workspaces.views.calendar.showBy")}
      </span>
      <Select
        onValueChange={(v) => {
          if (v !== null) {
            onChange(v);
          }
        }}
        value={datePropertyId}
      >
        <ViewToolbarSelectTrigger className="min-w-24">
          <SelectValue placeholder={datePropertyLabel}>
            {datePropertyLabel}
          </SelectValue>
        </ViewToolbarSelectTrigger>
        <SelectPopup>
          {TASK_DATE_OPTIONS.map((opt) => (
            <SelectItem key={opt.id} value={opt.id}>
              <CalendarIcon className="size-3.5" />
              {t(opt.labelKey)}
            </SelectItem>
          ))}
          {INTERNAL_DATE_OPTIONS.map((opt) => (
            <SelectItem key={opt.id} value={opt.id}>
              <ClockIcon className="size-3.5" />
              {t(opt.labelKey)}
            </SelectItem>
          ))}
          {dateProperties.map((prop) => (
            <SelectItem key={prop.id} value={prop.id}>
              <CalendarIcon className="size-3.5" />
              {prop.name}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </span>
  );
};

type AdditionalDatesControlProps = {
  properties: WorkspaceProperty[];
  primaryDatePropertyId: string;
  additionalDatePropertyIds: string[];
  onChange: (ids: string[]) => void;
};

const AdditionalDatesControl = ({
  properties,
  primaryDatePropertyId,
  additionalDatePropertyIds,
  onChange,
}: AdditionalDatesControlProps) => {
  const t = useTranslations();
  const dateProperties = properties.filter((p) => p.content.type === "date");

  // Eligible: internal date options + custom date properties,
  // excluding the primary one (already shown separately)
  const eligible = [
    ...INTERNAL_DATE_OPTIONS.flatMap((o) =>
      o.id !== primaryDatePropertyId ? [{ id: o.id, name: t(o.labelKey) }] : [],
    ),
    ...dateProperties.flatMap((p) =>
      p.id !== primaryDatePropertyId ? [{ id: p.id, name: p.name }] : [],
    ),
  ];

  if (eligible.length === 0) {
    return null;
  }

  const toggleProperty = (id: string) => {
    if (additionalDatePropertyIds.includes(id)) {
      onChange(additionalDatePropertyIds.filter((x) => x !== id));
    } else {
      onChange([...additionalDatePropertyIds, id]);
    }
  };

  const count = additionalDatePropertyIds.length;

  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            size={ADDITIONAL_DATES_BUTTON.size}
            variant={ADDITIONAL_DATES_BUTTON.variant}
          >
            <CalendarIcon className={ADDITIONAL_DATES_ICON_CLASS} />
            {count > 0
              ? t("workspaces.views.calendar.additionalDates", {
                  count,
                })
              : t("workspaces.views.calendar.addDates")}
          </Button>
        }
      />
      <MenuPopup>
        <MenuGroup>
          <MenuGroupLabel>
            {t("workspaces.views.calendar.showAdditionalDates")}
          </MenuGroupLabel>
          {eligible.map((item) => {
            const isSelected = additionalDatePropertyIds.includes(item.id);
            return (
              <MenuItem
                key={item.id}
                closeOnClick={false}
                onClick={() => toggleProperty(item.id)}
              >
                <CalendarIcon className="size-3.5" />
                <span className="flex-1">{item.name}</span>
                {isSelected && <span className="text-primary">{"\u2713"}</span>}
              </MenuItem>
            );
          })}
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
};

type CalendarMode = keyof typeof CALENDAR_MODE_LABEL_KEYS;

type CalendarModeControlProps = {
  mode: CalendarMode;
  onChange: (mode: CalendarMode) => void;
};

const CALENDAR_MODES = keysOf(CALENDAR_MODE_LABEL_KEYS);

const CalendarModeControl = ({ mode, onChange }: CalendarModeControlProps) => {
  const t = useTranslations();

  return (
    <span className={TOOLBAR_CHOICE_ROW_CLASS}>
      {CALENDAR_MODES.map((m) => {
        const button = toolbarChoiceButton(mode === m);
        return (
          <Button
            key={m}
            onClick={() => onChange(m)}
            size={button.size}
            variant={button.variant}
          >
            {t(CALENDAR_MODE_LABEL_KEYS[m])}
          </Button>
        );
      })}
    </span>
  );
};

// -- Timeline controls --

/** The date a person changed, and that one alone. */
type TimelineDateChange =
  { startDatePropertyId: string } | { endDatePropertyId: string };

type TimelineDatePropertyControlProps = {
  properties: WorkspaceProperty[];
  startDatePropertyId: string;
  endDatePropertyId: string;
  onChange: (change: TimelineDateChange) => void;
};

const TimelineDatePropertyControl = ({
  properties,
  startDatePropertyId,
  endDatePropertyId,
  onChange,
}: TimelineDatePropertyControlProps) => {
  const t = useTranslations();
  const dateProperties = properties.filter((p) => p.content.type === "date");
  const resolvedStartDatePropertyLabel = resolveDatePropertyLabel({
    dateProperties,
    id: startDatePropertyId,
  });
  const startDatePropertyLabel =
    resolvedStartDatePropertyLabel.type === "translated"
      ? t(resolvedStartDatePropertyLabel.key)
      : resolvedStartDatePropertyLabel.value;
  const resolvedEndDatePropertyLabel = resolveDatePropertyLabel({
    dateProperties,
    id: endDatePropertyId,
  });
  const endDatePropertyLabel =
    resolvedEndDatePropertyLabel.type === "translated"
      ? t(resolvedEndDatePropertyLabel.key)
      : resolvedEndDatePropertyLabel.value;

  const dateOptions = (
    <>
      {INTERNAL_DATE_OPTIONS.map((opt) => (
        <SelectItem key={opt.id} value={opt.id}>
          <ClockIcon className="size-3.5" />
          {t(opt.labelKey)}
        </SelectItem>
      ))}
      {dateProperties.map((prop) => (
        <SelectItem key={prop.id} value={prop.id}>
          <CalendarIcon className="size-3.5" />
          {prop.name}
        </SelectItem>
      ))}
    </>
  );

  return (
    <span className={TOOLBAR_FIELD_ROW_CLASS}>
      <span className={TIMELINE_DATE_LABEL_CLASS}>
        {t("workspaces.views.timeline.startDate")}
      </span>
      <Select
        onValueChange={(v) => {
          if (v !== null) {
            onChange({ startDatePropertyId: v });
          }
        }}
        value={startDatePropertyId}
      >
        <ViewToolbarSelectTrigger className="min-w-24">
          <SelectValue placeholder={startDatePropertyLabel}>
            {startDatePropertyLabel}
          </SelectValue>
        </ViewToolbarSelectTrigger>
        <SelectPopup>{dateOptions}</SelectPopup>
      </Select>
      <span className={TIMELINE_DATE_LABEL_CLASS}>
        {t("workspaces.views.timeline.endDate")}
      </span>
      <Select
        onValueChange={(v) => {
          if (v !== null) {
            onChange({ endDatePropertyId: v });
          }
        }}
        value={endDatePropertyId}
      >
        <ViewToolbarSelectTrigger className="min-w-24">
          <SelectValue placeholder={endDatePropertyLabel}>
            {endDatePropertyLabel}
          </SelectValue>
        </ViewToolbarSelectTrigger>
        <SelectPopup>{dateOptions}</SelectPopup>
      </Select>
    </span>
  );
};

type TimelineZoom = keyof typeof TIMELINE_ZOOM_LABEL_KEYS;

type TimelineZoomControlProps = {
  zoom: TimelineZoom;
  onChange: (zoom: TimelineZoom) => void;
};

const ZOOM_OPTIONS = keysOf(TIMELINE_ZOOM_LABEL_KEYS);

const TimelineZoomControl = ({ zoom, onChange }: TimelineZoomControlProps) => {
  const t = useTranslations();

  return (
    <span className={TOOLBAR_CHOICE_ROW_CLASS}>
      {ZOOM_OPTIONS.map((z) => {
        const button = toolbarChoiceButton(zoom === z);
        return (
          <Button
            key={z}
            onClick={() => onChange(z)}
            size={button.size}
            variant={button.variant}
          >
            {t(TIMELINE_ZOOM_LABEL_KEYS[z])}
          </Button>
        );
      })}
    </span>
  );
};
