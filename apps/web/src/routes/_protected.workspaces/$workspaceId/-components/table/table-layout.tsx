import { lazy, Suspense, useDeferredValue, useMemo } from "react";

import {
  useSuspenseInfiniteQuery,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { flexRender, useTable } from "@tanstack/react-table";
import { useTranslations } from "use-intl";

import { VIEW_SORTS_MAX } from "@stll/api-contract";
import { useMountEffect } from "@stll/ui/effects";

import { CollectionEmpty } from "@/components/collection-empty";
import { toSearchQuery } from "@/components/collection-empty.logic";
import { useAIKeyGate } from "@/components/require-ai-key";
import {
  getInternalPropertyId,
  toTableEntities,
} from "@/components/workspaces/entity-utils";
import { useSyncJustificationChunks } from "@/components/workspaces/hooks/use-sync-justifications";
import { FindHighlightScope } from "@/components/workspaces/table/find-highlight";
import { workspaceTableFeatures } from "@/components/workspaces/table/table-features";
import { DEFAULT_TABLE_COLUMN_MIN_SIZE } from "@/components/workspaces/table/table-schema";
import {
  useClearEntityFind,
  useEntityTableFind,
} from "@/components/workspaces/table/use-entity-table-find";
import { getOrderedColumns } from "@/components/workspaces/table/workspace-grid-order";
import { WorkspaceTable } from "@/components/workspaces/table/workspace-table/workspace-table";
import { detached } from "@/lib/detached";
import type { EntityKind, WorkspaceView } from "@/lib/types";
import { useUpdateView } from "@/lib/workspaces/mutations/views";
import { usePageNumbersShown } from "@/lib/workspaces/page-numbers-store";
import {
  DEFAULT_ENTITY_WINDOW_SIZE,
  visibleEntityFieldIds,
} from "@/lib/workspaces/queries/entities";
import { propertiesOptions } from "@/lib/workspaces/queries/properties";
import { workspaceTableAdapter } from "@/lib/workspaces/table-adapter";
import { TableWithUploadFooter } from "@/routes/_protected.workspaces/$workspaceId/-components/bottom-row";
import { useEntityRowHost } from "@/routes/_protected.workspaces/$workspaceId/-components/table/entity-row-host";
import { GroupedTableLayout } from "@/routes/_protected.workspaces/$workspaceId/-components/table/grouped-table-layout";
import { isGroupedTableView } from "@/routes/_protected.workspaces/$workspaceId/-components/table/pending-table-columns.logic";
import { CitedPagesShown } from "@/routes/_protected.workspaces/$workspaceId/-components/table/table-cell-engagement";
import { useTableColumns } from "@/routes/_protected.workspaces/$workspaceId/-components/table/table-columns";
import { TablePhoneList } from "@/routes/_protected.workspaces/$workspaceId/-components/table/table-phone-list";
import { UploadDocumentsFirstUseScreen } from "@/routes/_protected.workspaces/$workspaceId/-components/upload-documents-screen";
import { includesListItems } from "@/routes/_protected.workspaces/$workspaceId/-components/view/view-kind-filters";
import { useSyncSelectedEntities } from "@/routes/_protected.workspaces/$workspaceId/-hooks/use-sync-selected-entities";
import { useViewColumnLayout } from "@/routes/_protected.workspaces/$workspaceId/-hooks/use-view-column-layout";
import { useViewTableState } from "@/routes/_protected.workspaces/$workspaceId/-hooks/use-view-table-state";

const loadTableDevtoolsGate = async () => {
  const tableDevtoolsModule =
    await import("@/routes/_protected.workspaces/$workspaceId/-components/table/table-devtools-gate");

  return tableDevtoolsModule;
};

// Keeps the devtools package out of production bundles.
const TableDevtoolsGate = import.meta.env.DEV
  ? lazy(loadTableDevtoolsGate)
  : null;

type TableLayoutProps = {
  workspaceId: string;
  view: WorkspaceView<"table">;
};

type WorkspaceTableKeyInput = {
  workspaceId: string;
  viewId: string;
};

const getWorkspaceTableKey = ({
  workspaceId,
  viewId,
}: WorkspaceTableKeyInput) => `workspace-table:${workspaceId}:${viewId}`;

export const TableLayout = ({ workspaceId, view }: TableLayoutProps) => {
  const { openIfAIUnavailable } = useAIKeyGate("workflow.start");
  const tableKey = getWorkspaceTableKey({ workspaceId, viewId: view.id });
  const pageNumbers = usePageNumbersShown({ workspaceId, viewId: view.id });

  useMountEffect(() => {
    openIfAIUnavailable();
  });

  return (
    <CitedPagesShown value={pageNumbers}>
      {isGroupedTableView(view) ? (
        <GroupedTableLayout
          key={tableKey}
          view={view}
          workspaceId={workspaceId}
        />
      ) : (
        <FlatTableLayout key={tableKey} view={view} workspaceId={workspaceId} />
      )}
    </CitedPagesShown>
  );
};

const TASK_DETAILS: readonly string[] = [
  getInternalPropertyId("status"),
  getInternalPropertyId("priority"),
  getInternalPropertyId("due-date"),
];

const FlatTableLayout = ({ workspaceId, view }: TableLayoutProps) => {
  const t = useTranslations();
  const columnLayout = useViewColumnLayout({ workspaceId, view });
  const tableState = useViewTableState({ workspaceId, view, columnLayout });
  const updateView = useUpdateView(workspaceId);
  const clearFind = useClearEntityFind({ workspaceId, viewId: view.id });
  const showListItems = includesListItems(view.layout.filters);
  const excludedKinds: EntityKind[] = showListItems
    ? ["folder"]
    : ["folder", "task"];

  const { data: properties } = useSuspenseQuery(propertiesOptions(workspaceId));
  const columns = useTableColumns({ properties, view, workspaceId });
  // Deferred alongside the window key (`useListPage` defers its own), so the
  // marks and the empty state describe the rows on screen, not the term whose
  // fetch is still in flight.
  const find = useDeferredValue(
    useEntityTableFind({
      hasNameColumn: showListItems,
      hiddenProperties: view.layout.hiddenProperties,
      properties,
      view: { workspaceId, viewId: view.id },
    }),
  );
  const fieldIds = visibleEntityFieldIds({
    hiddenProperties: view.layout.hiddenProperties,
    properties,
  });

  const { data, fetchNextPage, hasNextPage, isFetchingNextPage } =
    useSuspenseInfiniteQuery(
      workspaceTableAdapter.useListPage({
        workspaceId,
        filters: view.layout.filters,
        sorts: view.layout.sorts,
        limit: DEFAULT_ENTITY_WINDOW_SIZE,
        excludedKinds,
        fieldMode: "visible",
        fieldIds,
        ...find.request,
      }),
    );

  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- load-bearing, without this memo boundary the React Compiler does not cache this value
  const treeData = useMemo(
    () =>
      toTableEntities(
        data.pages.flatMap((window) =>
          window.entities.filter(
            (entity) =>
              entity.kind !== "folder" &&
              (showListItems || entity.kind !== "task"),
          ),
        ),
      ),
    [data.pages, showListItems],
  );
  const justificationEntityIdChunks = data.pages.map((page) =>
    page.entities.map((entity) => entity.entityId),
  );
  useSyncJustificationChunks({
    workspaceId,
    entityIdChunks: justificationEntityIdChunks,
  });
  useSyncSelectedEntities({ workspaceId, viewId: view.id, treeData });
  const tableKey = getWorkspaceTableKey({ workspaceId, viewId: view.id });

  const table = useTable({
    key: tableKey,
    features: workspaceTableFeatures,
    columnResizeMode: "onChange",
    data: treeData,
    columns,
    defaultColumn: {
      minSize: DEFAULT_TABLE_COLUMN_MIN_SIZE,
    },
    manualSorting: true,
    maxMultiSortColCount: VIEW_SORTS_MAX,
    enableSortingRemoval: false,
    enableSubRowSelection: true,
    getRowId: (row) => row.entityId,
    state: tableState.state,
    ...tableState.listeners,
  });
  const { rowHost, startEditing } = useEntityRowHost({ workspaceId });

  if (table.getRowModel().rows.length === 0) {
    return (
      <CollectionEmpty
        filters={{
          active: view.layout.filters.length > 0,
          onClear: () =>
            updateView.mutate({
              viewId: view.id,
              layout: { type: view.layout.type, filters: [] },
            }),
        }}
        elsewhere={null}
        layout="page"
        noRecords={<UploadDocumentsFirstUseScreen workspaceId={workspaceId} />}
        search={{
          // The deferred find: the term the rows on screen answer.
          query: toSearchQuery(find.highlight?.term ?? ""),
          onClear: clearFind,
          // Clearing a find closes its bar: no field remains to focus.
          field: null,
          missHint: t("workspaces.views.noFindResultsHint"),
        }}
      />
    );
  }

  return (
    <FindHighlightScope highlight={find.highlight}>
      <TablePhoneList
        entities={treeData}
        hasNextPage={hasNextPage}
        isFetchingNextPage={isFetchingNextPage}
        onLoadMore={() => {
          detached(fetchNextPage(), "table-layout.phone-list-next-page");
        }}
        taskDetails={(id) =>
          table
            .getRowModel()
            .rowsById[id]?.getVisibleCells()
            .filter((cell) => TASK_DETAILS.includes(cell.column.id))
            .map((cell) => (
              <span className="text-muted-foreground text-xs" key={cell.id}>
                {flexRender(cell.column.columnDef.cell, cell.getContext())}
              </span>
            ))
        }
        properties={getOrderedColumns({
          startColumns: table.getStartLeafColumns(),
          centerColumns: table.getCenterLeafColumns(),
          endColumns: table.getEndLeafColumns(),
        })
          .filter((column) => column.getIsVisible())
          .map((column) =>
            properties.find((property) => property.id === column.id),
          )
          .filter((property) => property !== undefined)}
        view={{ workspaceId, viewId: view.id }}
      >
        <TableWithUploadFooter
          onFolderCreated={startEditing}
          workspaceId={workspaceId}
        >
          <WorkspaceTable
            hasNextPage={hasNextPage}
            isFetchingNextPage={isFetchingNextPage}
            onLoadMore={() => {
              detached(fetchNextPage(), "table-layout.fetch-next-page");
            }}
            rowHost={rowHost}
            table={table}
            contentMode={tableState.contentMode}
          />
        </TableWithUploadFooter>

        {TableDevtoolsGate ? (
          <Suspense fallback={null}>
            <TableDevtoolsGate table={table} />
          </Suspense>
        ) : null}
      </TablePhoneList>
    </FindHighlightScope>
  );
};
