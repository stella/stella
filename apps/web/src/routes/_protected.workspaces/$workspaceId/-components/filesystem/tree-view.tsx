import {
  Fragment,
  useCallback,
  useDeferredValue,
  useMemo,
  useRef,
  useState,
} from "react";

import { useHotkey } from "@tanstack/react-hotkeys";
import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useVirtualizer } from "@tanstack/react-virtual";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Temporal } from "@stll/time";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbSeparator,
} from "@stll/ui/breadcrumb";
import { Button } from "@stll/ui/button";
import { DetailsGrid, DetailsItem } from "@stll/ui/details-grid";
import {
  useExternalSyncEffect,
  useLatestCallback,
  useLayoutSyncEffect,
  useMountEffect,
} from "@stll/ui/effects";
import { useLayoutMeasurement } from "@stll/ui/effects-dom";
import {
  ContextMenuSurface,
  type ContextMenuSurfaceOpenEvent,
  EntityActions,
} from "@stll/ui/entity-actions";
import { getFileSizeDisplay } from "@stll/ui/file-size";
import { HorizontalScroller } from "@stll/ui/horizontal-scroller";
import { ArrowDownIcon, ArrowUpIcon, FileIcon, HideIcon } from "@stll/ui/icons";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";
import { RecordFieldValue } from "@stll/workspace-ui/field-value";

import { CollectionEmpty } from "@/components/collection-empty";
import { DocumentIcon } from "@/components/document-icon";
import type { DragPreviewData } from "@/components/drag-preview";
import { FileTreeNameCell } from "@/components/file-tree/file-tree";
import { FileTreeRootDrop } from "@/components/file-tree/file-tree-root-drop";
import { useFileTreeDrag } from "@/components/file-tree/use-file-tree-drag";
import { useFileTreeSelection } from "@/components/file-tree/use-file-tree-selection";
import { openInspectorSelection } from "@/components/inspector/inspector-actions";
import { isPageEscape } from "@/components/page-escape";
import { resolveAncestorIds } from "@/components/workspaces/copy-to-matter-dialog.logic";
import { EntityKindIcon } from "@/components/workspaces/entity-kind-icon";
import {
  buildTree,
  findNode,
  getEntityName,
  getFieldValue,
  getFirstFile,
  getInternalPropertyId,
} from "@/components/workspaces/entity-utils";
import { useEntitiesCountLimit } from "@/components/workspaces/hooks/use-limits";
import type { TableTreeNode } from "@/components/workspaces/table/types";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter, useFormattingLocale } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";
import {
  formatRelativeTime,
  UTC_CALENDAR_DATE_FORMAT,
} from "@/lib/relative-time";
import { toSafeId } from "@/lib/safe-id";
import type { EntityKind, WorkspaceEntity, WorkspaceView } from "@/lib/types";
import { useEffectiveHotkey } from "@/lib/use-effective-shortcuts";
import { ENTITY_DRAG_TYPE } from "@/lib/workspaces/drag-constants";
import {
  useMoveEntity,
  useRenameEntity,
} from "@/lib/workspaces/mutations/entities";
import { useUpdateView } from "@/lib/workspaces/mutations/views";
import {
  filesystemEntitiesOptions,
  visibleEntityFieldIds,
} from "@/lib/workspaces/queries/entities";
import { propertiesOptions } from "@/lib/workspaces/queries/properties";
import { useWorkspaceStore } from "@/lib/workspaces/store";
import { ActiveEditBadge } from "@/routes/_protected.workspaces/$workspaceId/-components/active-edit-badge";
import { AddEntityMenu } from "@/routes/_protected.workspaces/$workspaceId/-components/add-entity-menu";
import {
  EntryNameEditor,
  FileNameEditor,
} from "@/routes/_protected.workspaces/$workspaceId/-components/entry-name-editor";
import { EntryName } from "@/routes/_protected.workspaces/$workspaceId/-components/filesystem/entry-name";
import type { EntryNameFit } from "@/routes/_protected.workspaces/$workspaceId/-components/filesystem/entry-name";
import { calculateFolderStatistics } from "@/routes/_protected.workspaces/$workspaceId/-components/filesystem/folder-statistics.logic";
import type { FolderStatistics } from "@/routes/_protected.workspaces/$workspaceId/-components/filesystem/folder-statistics.logic";
import {
  buildGridTemplate,
  filesCompact,
  FILESYSTEM_CREATED_BY_ID,
  FILESYSTEM_METADATA_LABEL_IDS,
  FILESYSTEM_NAME_MIN_PX,
  FILESYSTEM_UPDATED_AT_ID,
  FILESYSTEM_VERSION_ID,
  filesystemRowContentStyle,
  filesystemRowHeight,
  NAME_COL_ID,
  resolveExtraColumns,
} from "@/routes/_protected.workspaces/$workspaceId/-components/filesystem/tree-view-columns.logic";
import type { ExtraColumn } from "@/routes/_protected.workspaces/$workspaceId/-components/filesystem/tree-view-columns.logic";
import {
  getFileRowClickIntent,
  getFolderClickIntent,
  orderSelectedIds,
} from "@/routes/_protected.workspaces/$workspaceId/-components/filesystem/tree-view-selection.logic";
import {
  FILESYSTEM_BREADCRUMB_ROW_CLASS,
  FILESYSTEM_COLUMN_HEAD_CLASS,
  FILESYSTEM_COLUMN_HEADER_CLASS,
  FILESYSTEM_COLUMN_LABEL_CLASS,
  FILESYSTEM_CONTENT_CLASS,
  FILESYSTEM_EXTRA_CELL_CLASS,
  FILESYSTEM_FOOTER_CLASS,
  FILESYSTEM_ROW_GRID_CLASS,
  FILESYSTEM_ROWS_CLASS,
  FILESYSTEM_SCROLL_CLASS,
  FILESYSTEM_VIEW_CLASS,
} from "@/routes/_protected.workspaces/$workspaceId/-components/filesystem/tree-view.pending";
import {
  flattenFilesystemRows,
  planFilesystemReveal,
} from "@/routes/_protected.workspaces/$workspaceId/-components/filesystem/tree-virtualization";
import { flashElement } from "@/routes/_protected.workspaces/$workspaceId/-components/hooks/use-inspector-flash";
import {
  AuthorCell,
  LastUpdatedCell,
  VersionCell,
} from "@/routes/_protected.workspaces/$workspaceId/-components/metadata-cells";
import { RowActions } from "@/routes/_protected.workspaces/$workspaceId/-components/row-actions";
import { UploadDocumentsFirstUseScreen } from "@/routes/_protected.workspaces/$workspaceId/-components/upload-documents-screen";
import { VersionOrNewFileDialog } from "@/routes/_protected.workspaces/$workspaceId/-components/version-or-new-file-dialog";
import { useVersionOrNewFileDrop } from "@/routes/_protected.workspaces/$workspaceId/-hooks/use-version-or-new-file-drop";

import { useFilesColumnsMenu } from "./files-columns-menu";
import { useColumnWidths } from "./use-column-widths";

const FILESYSTEM_ROW_OVERSCAN = 16;

// -- Component --

/** A reveal scrolls the virtualized list to the row and flashes the row once
 * it has mounted; the row clears it when the flash has run. */
type RevealState = { entityId: string; rowIndex: number } | null;

type FilesystemViewProps = {
  workspaceId: string;
  view: WorkspaceView<"filesystem">;
};

/** Collect all folder entity IDs from a flat entity list. */
const collectFolderIds = (
  entities: readonly WorkspaceEntity[],
): Set<string> => {
  const ids = new Set<string>();
  for (const e of entities) {
    if (e.kind === "folder") {
      ids.add(e.entityId);
    }
  }
  return ids;
};

export const FilesystemView = ({ workspaceId, view }: FilesystemViewProps) => {
  const t = useTranslations();
  const { data: properties } = useSuspenseQuery(propertiesOptions(workspaceId));
  const moveEntity = useMoveEntity();
  const renameEntity = useRenameEntity();
  const queryClient = useQueryClient();
  const updateView = useUpdateView(workspaceId);
  const [editingEntityId, setEditingEntityId] = useState<string | null>(null);
  const setFilesystemSelectedIds = useWorkspaceStore(
    (s) => s.setFilesystemSelectedIds,
  );
  const clearFilesystemSelectedIds = useWorkspaceStore(
    (s) => s.clearFilesystemSelectedIds,
  );

  // Background right-click context menu
  const [bgContextAnchor, setBgContextAnchor] = useState<{
    getBoundingClientRect: () => DOMRect;
  } | null>(null);
  const isBgContextOpen = bgContextAnchor !== null;

  const { filters, sorts, hiddenProperties } = view.layout;
  const primarySort = sorts.at(0) ?? null;
  const fieldIds = useMemo(
    () => visibleEntityFieldIds({ hiddenProperties, properties }),
    [hiddenProperties, properties],
  );

  const handleSortColumn = (propertyId: string) => {
    const desc =
      primarySort?.propertyId === propertyId ? !primarySort.desc : false;
    updateView.mutate({
      viewId: view.id,
      layout: {
        type: view.layout.type,
        sorts: [
          { propertyId, desc },
          ...view.layout.sorts.filter((sort) => sort.propertyId !== propertyId),
        ],
      },
    });
  };

  // Defers the key so useSuspenseQuery keeps showing stale data instead of
  // triggering the suspense boundary when filters or sorts change.
  const filesystemQueryInput = useDeferredValue({
    workspaceId,
    filters,
    sorts,
    fieldMode: "visible",
    fieldIds,
  } satisfies Parameters<typeof filesystemEntitiesOptions>[0]);
  // False while the deferred input still trails a view switch, i.e. the
  // rendered tree belongs to the previous view's filters or sorts.
  const isTreeDataCurrent =
    filesystemQueryInput.workspaceId === workspaceId &&
    filesystemQueryInput.filters === filters &&
    filesystemQueryInput.sorts === sorts &&
    filesystemQueryInput.fieldIds === fieldIds;
  const { data: entityData } = useSuspenseQuery(
    filesystemEntitiesOptions(filesystemQueryInput),
  );
  const data = entityData.entities;
  // Parent links of ancestor folders the API backfills when a filter/search
  // hides an intermediate folder. They complete the ancestor lookup below and
  // connect filtered folder statistics, but remain unrendered and unselectable.
  const ancestorLinks = entityData.ancestorLinks;

  // Build a lookup for drag preview data from selected entities.
  const entityMap = useMemo(() => {
    const map = new Map<string, WorkspaceEntity>();
    for (const e of data) {
      map.set(e.entityId, e);
    }
    return map;
  }, [data]);
  // Spans matched rows plus backfilled ancestor links (not just the selection)
  // so a dragged descendant's ancestor chain stays unbroken across intermediate
  // folders hidden by a filter or never selected.
  const parentById = useMemo(
    () =>
      new Map([
        ...data.map((e) => [e.entityId, e.parentId] as const),
        ...ancestorLinks.map((l) => [l.entityId, l.parentId] as const),
      ]),
    [data, ancestorLinks],
  );
  const getAncestorIds = useCallback(
    (id: string) => resolveAncestorIds(id, parentById),
    [parentById],
  );
  const tree = useMemo(() => buildTree(data), [data]);
  const folderStatistics = useMemo(
    () => calculateFolderStatistics(data, ancestorLinks),
    [data, ancestorLinks],
  );
  const treeNodeMap = useMemo(() => {
    const map = new Map<string, TableTreeNode>();
    const visit = (nodes: readonly TableTreeNode[]) => {
      for (const node of nodes) {
        map.set(node.entityId, node);
        visit(node.children);
      }
    };
    visit(tree);
    return map;
  }, [tree]);

  const getSelectedDragItems = useCallback(
    (entityIds: Set<string>): DragPreviewData[] => {
      const items: DragPreviewData[] = [];
      for (const id of entityIds) {
        const entity = entityMap.get(id);
        if (entity) {
          const f = getFirstFile(entity);
          items.push({
            name: getEntityName(entity),
            kind: entity.kind,
            mimeType: f?.mimeType ?? null,
          });
        }
      }
      return items;
    },
    [entityMap],
  );

  // Drill-down navigation (persisted in URL search params)
  const currentFolderId = useSearch({
    from: "/_protected/workspaces/$workspaceId/$viewId",
    select: (s) => s.folder,
  });
  // One-shot "show me this entity" from outside the tree (chat mentions).
  const revealEntityId = useSearch({
    from: "/_protected/workspaces/$workspaceId/$viewId",
    select: (s) => s.reveal,
  });
  const navigate = useNavigate();

  // A filter can leave the open folder itself out. The list then shows the
  // whole matter, and what is added goes there too.
  const shownFolder = useMemo(
    () => (currentFolderId ? findNode(tree, currentFolderId) : undefined),
    [tree, currentFolderId],
  );
  const shownFolderId = shownFolder?.entityId ?? null;
  const visibleNodes = shownFolder ? shownFolder.children : tree;
  const setFilesystemFolder = useWorkspaceStore((s) => s.setFilesystemFolder);
  useExternalSyncEffect(() => {
    setFilesystemFolder({ viewId: view.id, folderId: shownFolderId });
    return () => setFilesystemFolder(null);
  }, [setFilesystemFolder, shownFolderId, view.id]);

  // Cmd+A: select all visible entities.
  const allVisibleIds = useMemo(() => {
    const ids = new Set<string>();
    const collect = (nodes: readonly TableTreeNode[]) => {
      for (const n of nodes) {
        ids.add(n.entityId);
        if (n.children.length > 0) {
          collect(n.children);
        }
      }
    };
    collect(visibleNodes);
    return ids;
  }, [visibleNodes]);

  const breadcrumbs = useMemo(() => {
    if (!currentFolderId) {
      return [];
    }
    const trail: { id: string; name: string }[] = [];
    const nodeMap = new Map(data.map((e) => [e.entityId, e]));
    let current = nodeMap.get(toSafeId<"entity">(currentFolderId));
    while (current) {
      trail.unshift({
        id: current.entityId,
        name: getEntityName(current),
      });
      current = current.parentId ? nodeMap.get(current.parentId) : undefined;
    }
    return trail;
  }, [currentFolderId, data]);

  const navigateToFolder = async (folderId?: string) => {
    await navigate({
      from: "/workspaces/$workspaceId/$viewId",
      search: (prev) => ({ ...prev, folder: folderId }),
      replace: true,
    });
  };

  // Expanded folders state: starts with all folders expanded.
  const allFolderIds = useMemo(() => collectFolderIds(data), [data]);
  const [expandedIds, setExpandedIds] = useState(allFolderIds);
  const allExpanded =
    allFolderIds.size > 0 &&
    [...allFolderIds].every((id) => expandedIds.has(id));

  const toggleFolder = (folderId: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(folderId)) {
        next.delete(folderId);
      } else {
        next.add(folderId);
      }
      return next;
    });
  };

  const toggleAll = () => {
    if (allExpanded) {
      setExpandedIds(new Set());
    } else {
      setExpandedIds(new Set(allFolderIds));
    }
  };

  const setFolderState = useWorkspaceStore((s) => s.setFolderState);

  const handleToggleAll = useLatestCallback(toggleAll);
  useExternalSyncEffect(() => {
    let previousToggleVersion =
      useWorkspaceStore.getState().folderState.toggleVersion;
    return useWorkspaceStore.subscribe((state) => {
      const nextToggleVersion = state.folderState.toggleVersion;
      if (nextToggleVersion === previousToggleVersion) {
        return;
      }
      previousToggleVersion = nextToggleVersion;
      if (nextToggleVersion > 0) {
        handleToggleAll();
      }
    });
  }, [handleToggleAll]);

  useExternalSyncEffect(() => {
    setFolderState({
      allExpanded,
      hasFolders: allFolderIds.size > 0,
    });
  }, [allExpanded, allFolderIds.size, setFolderState]);

  const metadataLabels = useMemo(
    () => ({
      [FILESYSTEM_CREATED_BY_ID]: t(
        FILESYSTEM_METADATA_LABEL_IDS[FILESYSTEM_CREATED_BY_ID],
      ),
      [FILESYSTEM_UPDATED_AT_ID]: t(
        FILESYSTEM_METADATA_LABEL_IDS[FILESYSTEM_UPDATED_AT_ID],
      ),
      [FILESYSTEM_VERSION_ID]: t(
        FILESYSTEM_METADATA_LABEL_IDS[FILESYSTEM_VERSION_ID],
      ),
    }),
    [t],
  );

  const extraColumns = useMemo(
    () => resolveExtraColumns(hiddenProperties, properties, metadataLabels),
    [hiddenProperties, properties, metadataLabels],
  );

  const { widths: columnWidths, setWidth: setColumnWidth } = useColumnWidths(
    `stella.tree-view.column-widths.${view.id}`,
  );

  const canEditView = usePermissions({ view: ["update"] });
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const width = useLayoutMeasurement(viewport, (el) => el.clientWidth, [], 0);
  const compact = filesCompact(width);
  const gridTemplate = useMemo(
    () => buildGridTemplate(extraColumns, columnWidths, width),
    [columnWidths, extraColumns, width],
  );

  const handleHideColumn = (propertyId: string) => {
    updateView.mutate({
      viewId: view.id,
      layout: {
        type: view.layout.type,
        hiddenProperties: [...new Set([...hiddenProperties, propertyId])],
      },
    });
  };

  const handleBgContextMenu = ({ anchor }: ContextMenuSurfaceOpenEvent) => {
    setBgContextAnchor(anchor);
  };

  const handleFolderCreated = (entityId: string) => {
    setEditingEntityId(entityId);
    setExpandedIds((prev) => new Set(prev).add(entityId));
  };

  const handleSubfolderCreated = (
    entityId: string,
    parentId: string | null,
  ) => {
    setEditingEntityId(entityId);
    setExpandedIds((prev) => {
      const next = new Set(prev).add(entityId);
      return parentId === null ? next : next.add(parentId);
    });
  };

  const flattenedRows = useMemo(
    () => flattenFilesystemRows(visibleNodes, expandedIds),
    [visibleNodes, expandedIds],
  );

  const orderedEntityIds = useMemo(
    () => flattenedRows.map((row) => row.node.entityId),
    [flattenedRows],
  );

  const getSelectedEntities = useCallback(
    (ids: Set<string>): WorkspaceEntity[] => {
      const entities: WorkspaceEntity[] = [];
      for (const id of orderSelectedIds(ids, orderedEntityIds)) {
        const entity = treeNodeMap.get(id);
        if (entity) {
          entities.push(entity);
        }
      }
      return entities;
    },
    [treeNodeMap, orderedEntityIds],
  );

  const {
    selectedIds,
    onSelect: handleSelect,
    selectAll,
    clearSelection,
  } = useFileTreeSelection(orderedEntityIds);
  useHotkey(useEffectiveHotkey("selectAll"), () => selectAll(allVisibleIds), {
    ignoreInputs: true,
  });
  useHotkey(
    "Escape",
    (event) => {
      if (isPageEscape(event)) {
        clearSelection();
      }
    },
    { ignoreInputs: true },
  );

  const rowVirtualizer = useVirtualizer({
    count: flattenedRows.length,
    getScrollElement: () => viewport,
    estimateSize: (index) =>
      filesystemRowHeight({
        compact,
        kind: flattenedRows.at(index)?.node.kind ?? "document",
      }),
    getItemKey: (index) => flattenedRows.at(index)?.node.entityId ?? index,
    overscan: FILESYSTEM_ROW_OVERSCAN,
  });
  const virtualRows = rowVirtualizer.getVirtualItems();
  // A row measured at one width and then scrolled away keeps that height.
  useLayoutSyncEffect(() => {
    rowVirtualizer.measure();
  }, [compact, rowVirtualizer]);

  // Consume `reveal`: drop the param so reloads and back-navigation don't
  // replay it, then expand the path to the entity, scroll its row into view,
  // and flash it once it renders.
  const [revealState, setRevealState] = useState<RevealState>(null);
  // Planned against the tree and expansion current when the param is gone.
  const revealEntity = useLatestCallback((entityId: string) => {
    const reveal = planFilesystemReveal({
      ancestorIds: getAncestorIds(entityId),
      entityId,
      expandedIds,
      roots: visibleNodes,
    });
    if (reveal) {
      setExpandedIds(reveal.expandedIds);
      setRevealState({ entityId, rowIndex: reveal.rowIndex });
    }
  });
  // The param lingers until the replace-navigation lands; handle it once.
  const handledRevealRef = useRef<string | null>(null);
  useExternalSyncEffect(() => {
    if (!revealEntityId) {
      handledRevealRef.current = null;
      return;
    }
    // A miss against a trailing tree is not final; wait for the current one.
    if (handledRevealRef.current === revealEntityId || !isTreeDataCurrent) {
      return;
    }
    handledRevealRef.current = revealEntityId;
    const entityId = revealEntityId;
    detached(
      navigate({
        from: "/workspaces/$workspaceId/$viewId",
        search: (prev) => ({ ...prev, reveal: undefined }),
        replace: true,
      }).then(() => {
        revealEntity(entityId);
        return undefined;
      }),
      "tree-view.clear-reveal",
    );
  }, [revealEntityId, isTreeDataCurrent, navigate, revealEntity]);
  // Scroll once per reveal; the row flashes when it renders.
  useExternalSyncEffect(() => {
    if (revealState === null) {
      return;
    }
    rowVirtualizer.scrollToIndex(revealState.rowIndex, { align: "center" });
  }, [revealState, rowVirtualizer]);

  const handleMoveEntitiesToRoot = useLatestCallback((entityIds: string[]) => {
    for (const entityId of entityIds) {
      moveEntity.mutate({ workspaceId, entityId, parentId: null });
    }
  });

  useExternalSyncEffect(() => {
    setFilesystemSelectedIds(selectedIds);
  }, [selectedIds, setFilesystemSelectedIds]);

  useMountEffect(() => clearFilesystemSelectedIds);

  // A matter known to be full offers nothing to add, so it has no toolbar.
  const isEntitiesLimitReached = useEntitiesCountLimit(workspaceId);

  const columnsMenu = useFilesColumnsMenu({ properties, view, workspaceId });

  if (
    data.length === 0 &&
    !canEditView &&
    filesystemQueryInput.filters.length > 0
  ) {
    return (
      <p className="text-muted-foreground p-4 text-center text-sm">
        {t("workspaces.views.noFilterResults")}
      </p>
    );
  }
  if (data.length === 0) {
    return (
      <div className={FILESYSTEM_VIEW_CLASS}>
        {canEditView && (
          <div className="flex justify-end px-2 pt-2">{columnsMenu}</div>
        )}
        <CollectionEmpty
          filters={{
            // The filters `data` was read with, not ones still in flight.
            active: filesystemQueryInput.filters.length > 0,
            onClear: () =>
              updateView.mutate({
                viewId: view.id,
                layout: { type: view.layout.type, filters: [] },
              }),
          }}
          elsewhere={null}
          layout="page"
          noRecords={
            <UploadDocumentsFirstUseScreen workspaceId={workspaceId} />
          }
          search={null}
        />
      </div>
    );
  }

  return (
    <ContextMenuSurface onOpenContextMenu={handleBgContextMenu}>
      {/* oxlint-disable-next-line jsx-a11y/no-static-element-interactions, jsx-a11y/click-events-have-key-events -- layout container; click-empty-to-deselect is a mouse convenience, keyboard deselect is the Escape hotkey */}
      <div
        className={FILESYSTEM_VIEW_CLASS}
        onClick={(e) => {
          // Clear selection when clicking empty background
          // (not inside a row).
          if (
            e.target instanceof HTMLElement &&
            !e.target.closest("[data-entity-row]")
          ) {
            clearSelection();
          }
        }}
      >
        <div className={FILESYSTEM_BREADCRUMB_ROW_CLASS}>
          <div className={cn("min-w-0", currentFolderId && "pt-2")}>
            {currentFolderId && (
              <Breadcrumb aria-label={t("common.breadcrumb")}>
                <BreadcrumbList>
                  <BreadcrumbItem>
                    <Button
                      aria-label={t("workspaces.copyToMatter.rootFolder")}
                      onClick={() => {
                        detached(
                          navigateToFolder(),
                          "tree-view.navigate-to-folder",
                        );
                      }}
                      size="inline"
                      tooltip={t("workspaces.copyToMatter.rootFolder")}
                      variant="muted"
                    >
                      <EntityKindIcon className="size-3.5" kind="folder" />
                    </Button>
                  </BreadcrumbItem>
                  {breadcrumbs.map((crumb, i) => {
                    const isLast = i === breadcrumbs.length - 1;
                    const isEditingCrumb =
                      isLast && editingEntityId === crumb.id;
                    return (
                      <Fragment key={crumb.id}>
                        <BreadcrumbSeparator />
                        <BreadcrumbItem>
                          {(() => {
                            if (isEditingCrumb) {
                              return (
                                <EntryNameEditor
                                  name={crumb.name}
                                  onClose={() => setEditingEntityId(null)}
                                  onRename={(typed) =>
                                    renameEntity.mutate({
                                      workspaceId,
                                      entityId: crumb.id,
                                      name: typed,
                                    })
                                  }
                                />
                              );
                            }
                            if (isLast) {
                              return (
                                <Button
                                  onClick={() => {
                                    detached(
                                      navigateToFolder(),
                                      "tree-view.navigate-to-folder",
                                    );
                                  }}
                                  onDoubleClick={(e) => {
                                    e.stopPropagation();
                                    setEditingEntityId(crumb.id);
                                  }}
                                  size="inline"
                                  variant="link"
                                >
                                  <span className="text-xs font-medium whitespace-pre">
                                    {crumb.name}
                                  </span>
                                </Button>
                              );
                            }
                            return (
                              <Button
                                onClick={() => {
                                  detached(
                                    navigateToFolder(crumb.id),
                                    "tree-view.navigate-to-folder",
                                  );
                                }}
                                size="inline"
                                variant="muted"
                              >
                                <span className="text-xs">{crumb.name}</span>
                              </Button>
                            );
                          })()}
                        </BreadcrumbItem>
                      </Fragment>
                    );
                  })}
                </BreadcrumbList>
              </Breadcrumb>
            )}
          </div>
        </div>
        <FileTreeRootDrop
          dragType={ENTITY_DRAG_TYPE}
          onMove={handleMoveEntitiesToRoot}
        />
        <div className={FILESYSTEM_SCROLL_CLASS} ref={setViewport}>
          <div className={FILESYSTEM_CONTENT_CLASS}>
            <div
              className={FILESYSTEM_COLUMN_HEADER_CLASS}
              style={{ gridTemplateColumns: gridTemplate }}
            >
              <div className="bg-background sticky start-0 z-10 -ms-2 min-w-0 ps-2">
                <ColumnHeaderCell
                  activeSort={primarySort}
                  currentWidth={columnWidths[NAME_COL_ID]}
                  label={t("common.name")}
                  onResize={
                    compact
                      ? undefined
                      : (next) =>
                          setColumnWidth(
                            NAME_COL_ID,
                            Math.max(next, FILESYSTEM_NAME_MIN_PX),
                          )
                  }
                  onSort={canEditView ? handleSortColumn : undefined}
                  propertyId={getInternalPropertyId("name")}
                />
              </div>
              {!compact &&
                extraColumns.map((col) => (
                  <ColumnHeaderCell
                    activeSort={primarySort}
                    align="start"
                    // Unset, a drag starts from the width the column has yielded
                    // to, not from its default.
                    currentWidth={columnWidths[col.id]}
                    key={col.id}
                    label={col.label}
                    onHide={
                      canEditView ? () => handleHideColumn(col.id) : undefined
                    }
                    onResize={(next) => setColumnWidth(col.id, next)}
                    onSort={canEditView ? handleSortColumn : undefined}
                    propertyId={col.id}
                  />
                ))}
              <div className="bg-background sticky end-0 z-10 -me-2 flex justify-end pe-2">
                {canEditView && columnsMenu}
              </div>
            </div>
            <div
              className={FILESYSTEM_ROWS_CLASS}
              style={{ height: rowVirtualizer.getTotalSize() }}
            >
              {virtualRows.map((virtualRow) => {
                const row = flattenedRows.at(virtualRow.index);
                if (!row) {
                  return null;
                }

                return (
                  <div
                    className="absolute inset-x-0 top-0 w-full"
                    data-index={virtualRow.index}
                    ref={rowVirtualizer.measureElement}
                    key={row.node.entityId}
                    style={{
                      transform: `translateY(${virtualRow.start}px)`,
                    }}
                  >
                    <FilesystemRow
                      compact={compact}
                      ancestorIds={row.ancestorIds}
                      currentFolderId={currentFolderId}
                      depth={row.depth}
                      editingEntityId={editingEntityId}
                      expandedIds={expandedIds}
                      extraColumns={extraColumns}
                      flash={revealState?.entityId === row.node.entityId}
                      folderStatistics={folderStatistics.get(row.node.entityId)}
                      getSelectedDragItems={getSelectedDragItems}
                      getSelectedEntities={getSelectedEntities}
                      getAncestorIds={getAncestorIds}
                      gridTemplate={gridTemplate}
                      isFiltered={entityData.isFiltered}
                      node={row.node}
                      onFlashed={() => setRevealState(null)}
                      onNavigateToFolder={(folderId) => {
                        detached(
                          navigateToFolder(folderId),
                          "tree-view.navigate-to-folder",
                        );
                      }}
                      onRename={(entityId, name, { onError, onSuccess }) => {
                        renameEntity.mutate(
                          { workspaceId, entityId, name },
                          {
                            onError,
                            onSuccess: () => {
                              queryClient.setQueryData(
                                filesystemEntitiesOptions(filesystemQueryInput)
                                  .queryKey,
                                (current) => {
                                  if (!current) {
                                    return current;
                                  }
                                  return {
                                    ...current,
                                    entities: current.entities.map((entity) =>
                                      entity.entityId === entityId
                                        ? { ...entity, name }
                                        : entity,
                                    ),
                                  };
                                },
                              );
                              onSuccess();
                            },
                          },
                        );
                      }}
                      onClearSelection={clearSelection}
                      onSelect={handleSelect}
                      onStartEditing={setEditingEntityId}
                      onSubfolderCreated={handleSubfolderCreated}
                      onToggleFolder={toggleFolder}
                      selectedIds={selectedIds}
                      workspaceId={workspaceId}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        </div>
        {!isEntitiesLimitReached && (
          <div className={FILESYSTEM_FOOTER_CLASS}>
            <HorizontalScroller
              nextLabel={t("common.next")}
              previousLabel={t("common.previous")}
            >
              <AddEntityMenu
                onFolderCreated={setEditingEntityId}
                parentId={shownFolderId}
                showTaskOption={false}
                toolbarMode="files-bar"
                workspaceId={workspaceId}
              />
            </HorizontalScroller>
          </div>
        )}
        {/* Background right-click context menu (same items as "+") */}
        <AddEntityMenu
          anchor={bgContextAnchor}
          onFolderCreated={handleFolderCreated}
          onOpenChange={(o) => {
            if (!o) {
              setBgContextAnchor(null);
            }
          }}
          open={isBgContextOpen}
          parentId={shownFolderId}
          showTaskOption={false}
          render={
            <Button
              aria-label={t("common.add")}
              className="sr-only"
              tabIndex={-1}
              variant="plain"
            />
          }
          workspaceId={workspaceId}
        />
      </div>
    </ContextMenuSurface>
  );
};

// -- Row --

type ColumnHeaderCellProps = {
  activeSort: WorkspaceView<"filesystem">["layout"]["sorts"][number] | null;
  currentWidth?: number | undefined;
  label: string;
  propertyId: string;
  onSort: ((propertyId: string) => void) | undefined;
  onResize: ((width: number) => void) | undefined;
  onHide?: (() => void) | undefined;
  align?: "start" | "end" | undefined;
};

const ColumnHeaderCell = ({
  activeSort,
  currentWidth,
  label,
  propertyId,
  onSort,
  onResize,
  onHide,
  align = "start",
}: ColumnHeaderCellProps) => {
  const t = useTranslations();
  const containerRef = useRef<HTMLDivElement>(null);

  const isActive = activeSort?.propertyId === propertyId;
  const SortIcon = activeSort?.desc ? ArrowDownIcon : ArrowUpIcon;

  const handleResizePointerDown = (
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    const startX = event.clientX;
    const startWidth =
      containerRef.current?.getBoundingClientRect().width ?? currentWidth ?? 0;
    const rtl =
      containerRef.current?.closest("[dir]")?.getAttribute("dir") === "rtl";
    const handleMove = (moveEvent: PointerEvent) => {
      moveEvent.preventDefault();
      const delta = moveEvent.clientX - startX;
      onResize?.(startWidth + (rtl ? -delta : delta));
    };
    const handleUp = () => {
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleUp);
      document.body.style.cursor = "";
    };
    document.body.style.cursor = "col-resize";
    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleUp);
  };

  return (
    <EntityActions
      actions={
        onHide
          ? [
              {
                label: t("workspaces.views.hideColumn"),
                icon: <HideIcon className="size-4" />,
                onClick: onHide,
              },
            ]
          : []
      }
      label={t("workspaces.views.hideColumn")}
      render={
        <div
          className={cn(
            FILESYSTEM_COLUMN_HEAD_CLASS,
            align === "end" ? "justify-end" : "justify-start",
          )}
          ref={containerRef}
        />
      }
    >
      {onSort ? (
        <Button
          className={cn(
            "flex min-w-0 shrink",
            align === "end" ? "justify-end" : "justify-start",
          )}
          onClick={() => onSort(propertyId)}
          variant="plain"
        >
          <span
            className={cn(
              FILESYSTEM_COLUMN_LABEL_CLASS,
              align === "end"
                ? "justify-end text-end"
                : "justify-start text-start",
              isActive && "text-foreground",
            )}
          >
            <TruncatedText className="font-medium">{label}</TruncatedText>
            {isActive && <SortIcon className="size-3 shrink-0" />}
          </span>
        </Button>
      ) : (
        <TruncatedText>{label}</TruncatedText>
      )}
      {onResize && (
        <div
          aria-hidden="true"
          className="absolute -end-2 top-0 z-10 h-full w-2 cursor-col-resize touch-none select-none"
          onPointerDown={handleResizePointerDown}
        >
          <div className="bg-border/0 group-hover/column:bg-border/60 hover:bg-primary/60 mx-auto h-full w-px" />
        </div>
      )}
    </EntityActions>
  );
};

type FilesystemRowProps = {
  compact?: boolean;
  node: TableTreeNode;
  depth: number | undefined;
  workspaceId: string;
  extraColumns: ExtraColumn[];
  /** Flash this row once it is mounted, then report back via `onFlashed`. */
  flash?: boolean;
  onFlashed?: () => void;
  folderStatistics: FolderStatistics | undefined;
  gridTemplate: string;
  isFiltered: boolean;
  ancestorIds: Set<string>;
  expandedIds: Set<string>;
  selectedIds: Set<string>;
  editingEntityId: string | null;
  currentFolderId: string | undefined;
  onToggleFolder: (folderId: string) => void;
  onNavigateToFolder: (folderId: string) => void;
  onStartEditing: (entityId: string | null) => void;
  onRename: (
    entityId: string,
    name: string,
    callbacks: { onError: () => void; onSuccess: () => void },
  ) => void;
  onClearSelection: () => void;
  onSelect: (entityId: string, mods: { meta: boolean; shift: boolean }) => void;
  onSubfolderCreated: (entityId: string, parentId: string | null) => void;
  getSelectedDragItems: (ids: Set<string>) => DragPreviewData[];
  getSelectedEntities: (ids: Set<string>) => WorkspaceEntity[];
  getAncestorIds: (id: string) => string[];
};

const fileRowLayout = ({
  compact,
  depth,
  kind,
  isSelected,
  isBulkSelected,
  isEditing,
  isFolderDropTarget,
  isExternalDropTarget,
}: {
  compact: boolean;
  depth: number;
  kind: EntityKind;
  isSelected: boolean;
  isBulkSelected: boolean;
  isEditing: boolean;
  isFolderDropTarget: boolean;
  isExternalDropTarget: boolean;
}) => {
  const summary = compact && kind !== "folder";
  const active = isSelected || isFolderDropTarget || isExternalDropTarget;
  const details = summary && isSelected && !isBulkSelected && !isEditing;
  const openedFit = details ? "full" : "wrapped";
  const nameFit: EntryNameFit = compact ? openedFit : "line";

  return {
    height: filesystemRowHeight({ compact, kind }),
    background: active && "before:bg-accent",
    depth: Math.min(depth, compact ? 3 : 6),
    summary: summary && (!isSelected || isBulkSelected),
    details,
    nameFit,
  };
};

const FolderSummary = ({
  folderStatistics,
  isFiltered,
}: {
  folderStatistics: FolderStatistics;
  isFiltered: boolean;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const size = getFileSizeDisplay(folderStatistics.totalSizeBytes);
  const formattedFolderSize = format.number(size.value, {
    maximumFractionDigits: 1,
    style: "unit",
    unit: size.unit,
    unitDisplay: "short",
  });
  return (
    <span className="text-muted-foreground flex min-w-0 items-center gap-1 text-xs tabular-nums">
      <TruncatedText>
        {t(
          isFiltered
            ? "workspaces.filesystem.matchingFileCount"
            : "workspaces.filesystem.fileCount",
          { count: folderStatistics.fileCount },
        )}
      </TruncatedText>
      <span className="hidden shrink-0 items-center gap-1 whitespace-nowrap group-focus-within/row:flex group-hover/row:flex pointer-coarse:flex">
        <span aria-hidden="true">·</span>
        <span>{formattedFolderSize}</span>
      </span>
    </span>
  );
};

const FileSummary = ({
  columns,
  node,
}: {
  columns: ExtraColumn[];
  node: TableTreeNode;
}) => {
  const values = columns.flatMap((column) => {
    if (column.id === FILESYSTEM_CREATED_BY_ID && node.createdBy) {
      return [{ id: column.id, text: node.createdBy }];
    }
    if (column.id === FILESYSTEM_UPDATED_AT_ID) {
      return [
        {
          id: column.id,
          text: formatRelativeTime(node.updatedAt ?? node.createdAt),
        },
      ];
    }
    return [];
  });
  return values.length > 0 ? (
    // The line reads in the interface's direction, whatever script the author's
    // name is in: cut text otherwise takes the direction of its first letter.
    <TruncatedText className="text-muted-foreground text-xs [unicode-bidi:isolate]">
      {values.map(({ id, text }, index) => (
        <Fragment key={id}>
          {index > 0 && " · "}
          <bdi>{text}</bdi>
        </Fragment>
      ))}
    </TruncatedText>
  ) : null;
};

export const FilesystemRow = ({
  compact = false,
  node,
  depth = 0,
  workspaceId,
  extraColumns,
  flash = false,
  onFlashed,
  folderStatistics,
  gridTemplate,
  isFiltered,
  ancestorIds,
  expandedIds,
  selectedIds,
  editingEntityId,
  currentFolderId,
  onToggleFolder,
  onNavigateToFolder,
  onStartEditing,
  onRename,
  onClearSelection,
  onSelect,
  onSubfolderCreated,
  getSelectedDragItems,
  getSelectedEntities,
  getAncestorIds,
}: FilesystemRowProps) => {
  const t = useTranslations();
  // RowActions can open via two paths: a trigger-button click (anchors
  // the menu to the ellipsis button) or a right-click on the row (anchors
  // to the cursor position). Model both with a discriminated union so the
  // anchor and open state stay in sync.
  const [menuState, setMenuState] = useState<
    | { type: "closed" }
    | { type: "trigger" }
    | { type: "context"; anchor: { getBoundingClientRect: () => DOMRect } }
  >({ type: "closed" });
  const isContextOpen = menuState.type !== "closed";
  const contextAnchor =
    menuState.type === "context" ? menuState.anchor : undefined;
  const [optimisticRename, setOptimisticRename] = useState<{
    previousName: string;
    name: string;
  } | null>(null);
  const isFolder = node.kind === "folder";
  const isEditing = editingEntityId === node.entityId;
  const isSelected = selectedIds.has(node.entityId);
  const expanded = isFolder && expandedIds.has(node.entityId);
  const persistedName = getEntityName(node);
  const name =
    optimisticRename?.previousName === persistedName
      ? optimisticRename.name
      : persistedName;
  const file = isFolder ? null : getFirstFile(node);

  const RenameEditor = isFolder ? EntryNameEditor : FileNameEditor;
  const startEditing = () => {
    if (optimisticRename !== null) {
      return;
    }
    onStartEditing(node.entityId);
  };

  const commitRename = (typed: string) => {
    const pendingRename = { previousName: name, name: typed };
    setOptimisticRename(pendingRename);
    const clearPendingRename = () => {
      setOptimisticRename((current) =>
        current === pendingRename ? null : current,
      );
    };
    onRename(node.entityId, pendingRename.name, {
      onError: clearPendingRename,
      onSuccess: clearPendingRename,
    });
  };

  const isBulkSelected = selectedIds.size > 1 && isSelected;
  const [bulkEntities, setBulkEntities] = useState<
    WorkspaceEntity[] | undefined
  >(undefined);
  const getBulkSelectedEntities = () =>
    isBulkSelected ? getSelectedEntities(selectedIds) : undefined;

  const handleContextMenu = ({ anchor }: ContextMenuSurfaceOpenEvent) => {
    // If right-clicking an unselected item, select only it.
    if (!isSelected) {
      onSelect(node.entityId, { meta: false, shift: false });
    }
    setBulkEntities(getBulkSelectedEntities());
    setMenuState({
      type: "context",
      anchor,
    });
  };

  // Drag + drop support via pragmatic-drag-and-drop.
  const rowRef = useRef<HTMLDivElement>(null);

  useExternalSyncEffect(() => {
    if (flash && rowRef.current) {
      flashElement(rowRef.current);
      onFlashed?.();
    }
  }, [flash, onFlashed]);

  const moveEntity = useMoveEntity();
  const { isDropTarget: isExternalDropTarget, pendingDrop } =
    useVersionOrNewFileDrop({
      entity: node,
      workspaceId,
      rowRef,
    });

  const isFolderDropTarget = useFileTreeDrag({
    rowRef,
    dragType: ENTITY_DRAG_TYPE,
    item: {
      entityId: node.entityId,
      name,
      kind: node.kind,
      mimeType: file?.mimeType ?? null,
      parentId: node.parentId ?? null,
    },
    getAncestorIds,
    isFolder,
    canDrag: !isEditing,
    canReceive: true,
    expanded,
    onExpand: () => onToggleFolder(node.entityId),
    selectedIds,
    getSelectedItems: (ids) =>
      getSelectedEntities(ids).map((entity) => ({
        entityId: entity.entityId,
        name: getEntityName(entity),
        kind: entity.kind,
        mimeType: getFirstFile(entity)?.mimeType ?? null,
        parentId: entity.parentId ?? null,
        ancestorIds: getAncestorIds(entity.entityId),
      })),
    getSelectedDragItems,
    canMove: (id) => !ancestorIds.has(id),
    onMove: (entityIds) => {
      for (const entityId of entityIds) {
        if (ancestorIds.has(entityId) || entityId === node.entityId) {
          continue;
        }
        moveEntity.mutate({ workspaceId, entityId, parentId: node.entityId });
      }
    },
  });

  const layout = fileRowLayout({
    compact,
    depth,
    kind: node.kind,
    isSelected,
    isBulkSelected,
    isEditing,
    isFolderDropTarget,
    isExternalDropTarget,
  });
  // An opaque base masks the scrolling cells beneath the translucent row tint.
  const pinned = cn(
    "bg-background group-hover/row:before:bg-muted sticky z-1 flex h-full min-w-0 items-center before:pointer-events-none before:absolute before:inset-0 before:-z-1",
    layout.background,
  );
  // Under the name in a narrow list, as a file's details are; beside it where
  // the column has room for both.
  const folderSummary = folderStatistics && (
    <FolderSummary
      folderStatistics={folderStatistics}
      isFiltered={isFiltered}
    />
  );
  const nameCell = (
    <span className={cn(pinned, "start-0 -ms-2 ps-2")}>
      <FileTreeNameCell
        depth={layout.depth}
        expanded={expanded}
        icon={(() => {
          if (isFolder) {
            return (
              <EntityKindIcon
                className="text-muted-foreground size-4 shrink-0"
                folderState={expanded ? "expanded" : "collapsed"}
                kind="folder"
              />
            );
          }
          if (file) {
            return (
              <DocumentIcon
                className="size-4 shrink-0"
                fileName={file.fileName}
                mimeType={file.mimeType}
                thumbnail={{
                  fieldId: file.fieldId,
                  hasThumbnail: file.hasThumbnail,
                  workspaceId,
                }}
              />
            );
          }
          return <FileIcon className="text-muted-foreground size-4 shrink-0" />;
        })()}
        isFolder={isFolder}
      >
        {isEditing ? (
          <RenameEditor
            className="max-w-full min-w-0"
            name={name}
            onClose={() => onStartEditing(null)}
            onRename={commitRename}
          />
        ) : (
          <span className="flex min-w-0 items-center gap-1.5">
            <span
              className={cn(
                "flex min-w-0 flex-col gap-0.5",
                layout.details && "py-2",
              )}
            >
              <EntryName fit={layout.nameFit} kind={node.kind} name={name} />
              {layout.summary && (
                <FileSummary columns={extraColumns} node={node} />
              )}
              {compact && folderSummary}
            </span>
            {!compact && folderSummary}
            {node.activeEditBy && (
              <ActiveEditBadge
                className="shrink-0"
                image={node.activeEditBy.image}
                name={node.activeEditBy.name}
              />
            )}
          </span>
        )}
      </FileTreeNameCell>
    </span>
  );

  const extraCells = compact
    ? null
    : extraColumns.map((col) => (
        <span className={FILESYSTEM_EXTRA_CELL_CLASS} key={col.id}>
          <ExtraColumnCell column={col} entity={node} />
        </span>
      ));

  const gridCls = cn(
    FILESYSTEM_ROW_GRID_CLASS,
    (isFolderDropTarget || isExternalDropTarget) && "bg-accent",
    isSelected && "bg-accent",
  );
  const rowButtonCls =
    "min-w-0 rounded-sm text-start outline-none focus-visible:bg-muted";

  // Content area: Name + Type + extras (interactive, clickable)
  // gridColumn spans all content columns (excluding the actions column)
  const contentSpanStyle = filesystemRowContentStyle(gridTemplate);
  const contentCells = (
    <>
      {nameCell}
      {extraCells}
    </>
  );

  // `click` fires before `dblclick` and collapses a multi-row selection onto
  // this row, so the opening click records the set it is about to collapse.
  const dblClickSelectionRef = useRef<WorkspaceEntity[] | undefined>(undefined);

  // Double-click opens the whole selection, focusing the node clicked. The
  // context menu takes the same path through RowActions' `selectedEntities`.
  const openInInspector = () => {
    if (optimisticRename !== null) {
      return;
    }
    openInspectorSelection({
      entities: dblClickSelectionRef.current ??
        getBulkSelectedEntities() ?? [node],
      anchor: node,
      workspaceId,
    })?.();
  };

  const rowActionsNode = (
    <span className={cn(pinned, "end-0 -me-2 justify-end pe-2")}>
      <RowActions
        anchor={contextAnchor}
        duplicatePresentation="primary"
        entity={node}
        getAncestorIds={getAncestorIds}
        onOpenChange={(o) => {
          if (!o) {
            setMenuState({ type: "closed" });
            setBulkEntities(undefined);
          } else if (menuState.type === "closed") {
            setBulkEntities(getBulkSelectedEntities());
            // Trigger-button click: Base UI positions the menu against
            // the trigger element, so no virtual anchor is needed.
            setMenuState({ type: "trigger" });
          }
        }}
        onRename={startEditing}
        onSubfolderCreated={onSubfolderCreated}
        open={isContextOpen}
        selectedEntities={isContextOpen ? bulkEntities : undefined}
        workspaceId={workspaceId}
      />
    </span>
  );

  const contentControl = isEditing ? (
    <div className={rowButtonCls} style={contentSpanStyle}>
      {contentCells}
    </div>
  ) : (
    <Button
      className="min-w-0"
      onClick={(event) => {
        if (!isFolder) {
          const intent = getFileRowClickIntent({
            clickCount: event.detail,
            hasMeta: event.metaKey || event.ctrlKey,
            hasShift: event.shiftKey,
          });
          switch (intent.type) {
            case "select":
              dblClickSelectionRef.current = intent.snapshotSelection
                ? getBulkSelectedEntities()
                : undefined;
              onSelect(node.entityId, {
                meta: intent.meta,
                shift: intent.shift,
              });
              return;
            case "keep-selection":
              return;
            default:
              intent satisfies never;
              panic(`Unhandled intent: ${String(intent)}`);
          }
        }

        // Shift extends a range like the file rows, taking priority
        // over folder navigation/toggle.
        if (event.shiftKey) {
          onSelect(node.entityId, { meta: false, shift: true });
          return;
        }
        const intent = getFolderClickIntent({
          currentFolderId,
          hasModifier: event.metaKey || event.ctrlKey,
        });

        if (intent.type === "toggle-selection") {
          onSelect(node.entityId, { meta: true, shift: false });
          return;
        }

        onClearSelection();
        if (intent.type === "clear-and-navigate") {
          onNavigateToFolder(node.entityId);
        } else {
          onToggleFolder(node.entityId);
        }
      }}
      onKeyDown={(event) => {
        if (
          isFolder ||
          event.defaultPrevented ||
          event.key !== "Enter" ||
          event.shiftKey ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey
        ) {
          return;
        }
        event.preventDefault();
        if (!event.repeat) {
          dblClickSelectionRef.current = undefined;
          openInInspector();
        }
      }}
      onDoubleClick={() => {
        if (isFolder) {
          onNavigateToFolder(node.entityId);
          return;
        }
        openInInspector();
      }}
      focusRing="inside"
      style={contentSpanStyle}
      variant="plain"
    >
      {contentCells}
    </Button>
  );

  return (
    <>
      <ContextMenuSurface onOpenContextMenu={handleContextMenu}>
        <div className="group/row relative" data-entity-row ref={rowRef}>
          <div
            className={gridCls}
            style={{
              gridTemplateColumns: gridTemplate,
              // An opened row grows with a name of more than two lines.
              [layout.details ? "minHeight" : "height"]: layout.height,
            }}
          >
            {contentControl}
            {rowActionsNode}
          </div>
          {layout.details && (
            <div className="space-y-2 border-b px-3 py-2">
              <DetailsGrid variant="list" labelWidth="md">
                {extraColumns.map((column) => (
                  <DetailsItem
                    key={column.id}
                    label={<TruncatedText>{column.label}</TruncatedText>}
                  >
                    <ExtraColumnCell column={column} entity={node} />
                  </DetailsItem>
                ))}
              </DetailsGrid>
              <Button
                variant="muted"
                size="inline"
                disabled={optimisticRename !== null}
                disabledReason={t("common.saving")}
                onClick={() => {
                  dblClickSelectionRef.current = undefined;
                  openInInspector();
                }}
              >
                {t("common.open")}
              </Button>
            </div>
          )}
        </div>
      </ContextMenuSurface>
      {pendingDrop && <VersionOrNewFileDialog {...pendingDrop} />}
    </>
  );
};

// -- Extra column cell renderer --

type ExtraColumnCellProps = {
  column: ExtraColumn;
  entity: WorkspaceEntity;
};

const formatDateValue = (
  value: string | null | undefined,
  locale: string,
): string => {
  if (value === undefined || value === null) {
    return "";
  }
  const formatter = new Intl.DateTimeFormat(locale, UTC_CALENDAR_DATE_FORMAT);
  if (/^\d{4}-\d{2}-\d{2}$/u.test(value)) {
    return formatter.format(
      Temporal.PlainDate.from(value).toZonedDateTime({
        plainTime: Temporal.PlainTime.from("00:00"),
        timeZone: "UTC",
      }).epochMilliseconds,
    );
  }
  return formatter.format(Temporal.Instant.from(value).epochMilliseconds);
};

const ExtraColumnCell = ({ column, entity }: ExtraColumnCellProps) => {
  const locale = useFormattingLocale();
  if (column.type === "metadata") {
    switch (column.id) {
      case FILESYSTEM_CREATED_BY_ID:
        return (
          <span className="flex w-fit max-w-full min-w-0">
            <AuthorCell entity={entity} />
          </span>
        );
      case FILESYSTEM_UPDATED_AT_ID:
        return <LastUpdatedCell entity={entity} />;
      case FILESYSTEM_VERSION_ID:
        return <VersionCell entity={entity} />;
      default:
        return null;
    }
  }

  if (entity.kind === "folder") {
    return null;
  }

  // Regular property
  const field = entity.fields[toSafeId<"property">(column.id)];

  // Date fields need explicit formatting; raw Date objects
  // crash React ("Objects are not valid as a React child").
  if (field?.content.type === "date") {
    const formatted = formatDateValue(field.content.value, locale);
    return (
      <TruncatedText className="text-muted-foreground text-xs">
        {formatted || "-"}
      </TruncatedText>
    );
  }

  // A record's state (candidates to choose, a count, review) is part of
  // what it says; the flat text would hide it behind "-".
  if (field?.content.type === "record") {
    return (
      <TruncatedText className="text-muted-foreground text-xs">
        <RecordFieldValue content={field.content} variant="table" />
      </TruncatedText>
    );
  }

  const value = getFieldValue(field);

  return (
    <TruncatedText className="text-muted-foreground text-xs">
      {value || "-"}
    </TruncatedText>
  );
};
