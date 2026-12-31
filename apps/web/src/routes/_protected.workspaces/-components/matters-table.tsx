import { useId } from "react";
import type { ReactNode } from "react";

import { useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";
import { useShallow } from "zustand/shallow";

import { DEFAULT_VARCHAR_MAX_LENGTH } from "@stll/api-contract/limits";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { Temporal } from "@stll/time";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { ContextMenuSurface } from "@stll/ui/entity-actions";
import { EllipsisIcon } from "@stll/ui/icons";
import { MatterIcon } from "@stll/ui/matter-icon";
import { SortableHead, TableCell, TableHead, TableRow } from "@stll/ui/table";
import { HEAD_CONTENT_CLASS } from "@stll/ui/table-shell";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { InlineEdit } from "@/components/inline-edit";
import { MatterRef } from "@/components/matter-ref";
import { Timestamp } from "@/components/timestamp";
import Tooltip from "@/components/tooltip";
import { useMatterContextMenu } from "@/components/workspaces/matter-context-menu";
import { TeamAvatars } from "@/features/workspaces/team-avatars";
import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";
import { formatFullTimestamp } from "@/lib/relative-time";
import type { Workspace, WorkspaceGroup } from "@/lib/workspaces/types";
import { isFilterableColumnId } from "@/lib/workspaces/types";
import {
  matterCellClass,
  matterHeadClass,
  MattersTableShell,
  visibleMattersTableColumns,
} from "@/routes/_protected.workspaces/-components/matters-table.pending";
import type {
  MattersTableColumnEntry,
  MattersTableColumnId,
} from "@/routes/_protected.workspaces/-components/matters-table.pending";
import { ColumnFilterButton } from "@/routes/_protected.workspaces/-filters/column-filter-button";
import { useColumnLabels } from "@/routes/_protected.workspaces/-hooks/use-column-labels";
import { useSortLabels } from "@/routes/_protected.workspaces/-hooks/use-sort-labels";
import { useConfigStore } from "@/stores/config-store";

import { ClientGroupHeader } from "./client-group-header";

const MAX_VISIBLE_AVATARS = 3;
const MATTER_INLINE_EDIT_SELECTOR = "[data-matter-inline-edit]";

const isInlineEditEvent = (target: EventTarget | null) =>
  target instanceof Element &&
  target.closest(MATTER_INLINE_EDIT_SELECTOR) !== null;

type MattersTableProps = {
  workspaces: Workspace[];
  /** Full pre-filter pool used to populate filter option lists. */
  allWorkspaces: readonly Workspace[];
  groups: WorkspaceGroup[] | null;
  focusIndex: number;
  collapsedGroups: string[];
  onToggleGroup: (groupId: string) => void;
};

export const MattersTable = ({
  workspaces,
  allWorkspaces,
  groups,
  focusIndex,
  collapsedGroups,
  onToggleGroup,
}: MattersTableProps) => {
  const update = useConfigStore((s) => s.updateMatters);

  const { sortKey, sortDesc, hiddenColumns } = useConfigStore(
    useShallow((s) => ({
      sortKey: s.matters.sortKey,
      sortDesc: s.matters.sortDesc,
      hiddenColumns: s.matters.hiddenColumns,
    })),
  );

  const sortLabels = useSortLabels();
  const columnLabels = useColumnLabels();
  const columns = visibleMattersTableColumns(
    hiddenColumns,
    groups !== null,
  ).map((column) => ({
    ...column,
    Cell: MATTERS_TABLE_CELLS[column.id],
  }));

  const filterTrigger = (id: ColumnDef["id"]) => {
    if (!isFilterableColumnId(id)) {
      return null;
    }
    return <ColumnFilterButton columnId={id} workspaces={allWorkspaces} />;
  };

  if (groups && groups.length > 0) {
    const collapsedSet = new Set(collapsedGroups);
    const indexedGroups: {
      group: WorkspaceGroup;
      collapsed: boolean;
      baseIndex: number;
    }[] = [];
    let offset = 0;
    for (const group of groups) {
      const collapsed = collapsedSet.has(group.groupId);
      const baseIndex = collapsed ? -1 : offset;
      if (!collapsed) {
        offset += group.workspaces.length;
      }
      indexedGroups.push({ group, collapsed, baseIndex });
    }
    return indexedGroups.map(({ group, collapsed, baseIndex }) => (
      <MattersTableGroup
        baseIndex={baseIndex}
        collapsed={collapsed}
        columns={columns}
        focusIndex={focusIndex}
        group={group}
        key={group.groupId}
        onToggle={() => onToggleGroup(group.groupId)}
      />
    ));
  }
  return (
    <MattersTableShell
      columns={columns}
      narrowHeader={<MattersTableLabels columns={columns} />}
      header={columns.map((col) => {
        const trailing = filterTrigger(col.id);
        if (col.sortKey === null) {
          return (
            <TableHead className="group/header" key={col.id}>
              <span className={HEAD_CONTENT_CLASS}>
                <TruncatedText>{columnLabels[col.id]}</TruncatedText>
                {trailing}
              </span>
            </TableHead>
          );
        }
        const key = col.sortKey;
        const direction: "asc" | "desc" | null = (() => {
          if (sortKey !== key) {
            return null;
          }
          return sortDesc ? "desc" : "asc";
        })();
        return (
          <SortableHead
            align={col.id === "lastActivityAt" ? "end" : "start"}
            className={cn(matterHeadClass(col.id))}
            key={col.id}
            onSort={() => {
              if (sortKey === key) {
                update({ sortDesc: !sortDesc });
              } else {
                update({ sortKey: key, sortDesc: true });
              }
            }}
            sortDirection={direction}
            trailing={trailing}
          >
            {sortLabels[key]}
          </SortableHead>
        );
      })}
    >
      {workspaces.map((ws, i) => (
        <MattersTableRow
          columns={columns}
          focusIndex={focusIndex}
          globalIndex={i}
          key={ws.id}
          workspace={ws}
        />
      ))}
    </MattersTableShell>
  );
};

type CellProps = {
  workspace: Workspace;
  grouped?: boolean;
  showDetail?: boolean;
};

const NameCell = ({ workspace, grouped, showDetail }: CellProps) => (
  <div className="relative min-w-0 ps-9">
    <MatterRef
      matter={workspace}
      className="flex rounded-sm font-medium"
      nameClassName="whitespace-pre"
      iconClassName="absolute start-0 top-1/2 size-6 -translate-y-1/2"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === " ") {
          event.preventDefault();
          event.currentTarget.click();
        }
      }}
    />
    {showDetail && (
      <div className="mt-1 text-xs @3xl/matters-page:hidden">
        {grouped ? (
          <EntityCountLabel workspace={workspace} />
        ) : (
          <ClientCell workspace={workspace} />
        )}
      </div>
    )}
  </div>
);

const ClientCell = ({ workspace }: CellProps) => {
  const t = useTranslations();
  if (!workspace.client) {
    return (
      <TruncatedText className="text-muted-foreground italic">
        {t("workspaces.parties.personalLabel")}
      </TruncatedText>
    );
  }
  return (
    <TruncatedText
      className="text-muted-foreground"
      render={<BidiText as="span" />}
    >
      {workspace.client.displayName}
    </TruncatedText>
  );
};

const ReferenceCell = ({ workspace }: CellProps) => (
  <TruncatedText className="text-muted-foreground font-mono">
    {workspace.reference}
  </TruncatedText>
);

const EntityCountCell = ({ workspace, grouped }: CellProps) => {
  const format = useFormatter();
  if (grouped) {
    return <EntityCountLabel workspace={workspace} />;
  }
  return (
    <span className="text-muted-foreground tabular-nums">
      {format.number(workspace.entityCount)}
    </span>
  );
};

const EntityCountLabel = ({ workspace }: CellProps) => {
  const t = useTranslations();
  return (
    <span className="text-muted-foreground tabular-nums">
      {t("workspaces.entitiesCount", { count: workspace.entityCount })}
    </span>
  );
};

const LastActivityCell = ({ workspace }: CellProps) => (
  <Timestamp
    className="text-muted-foreground"
    format="relative"
    value={workspace.lastActivityAt}
  />
);

const TeamCell = ({ workspace }: CellProps) => (
  <div className="flex min-w-0 justify-end sm:justify-start">
    <TeamAvatars
      leadUserId={workspace.leadUserId}
      maxVisible={MAX_VISIBLE_AVATARS}
      members={workspace.members}
      size="size-5 sm:size-6"
      textSize="text-(length:--avatar-initials-xs) sm:text-3xs"
    />
  </div>
);

const CreatedAtCell = ({ workspace }: CellProps) => {
  const date = Temporal.Instant.fromEpochMilliseconds(
    new Date(workspace.createdAt).getTime(),
  )
    .toZonedDateTimeISO(Temporal.Now.timeZoneId())
    .toPlainDate();
  return (
    <Tooltip
      content={formatFullTimestamp(workspace.createdAt)}
      render={<span className="text-muted-foreground tabular-nums" />}
    >
      {date.toString()}
    </Tooltip>
  );
};

type ColumnDef = MattersTableColumnEntry & {
  Cell: (props: CellProps) => ReactNode;
};

type MattersTableRowProps = {
  grouped?: boolean;
  workspace: Workspace;
  globalIndex: number;
  columns: readonly ColumnDef[];
  focusIndex: number;
};

const MattersTableRow = ({
  grouped = false,
  workspace,
  globalIndex,
  columns,
  focusIndex,
}: MattersTableRowProps) => {
  const t = useTranslations();
  const navigate = useNavigate();
  const ctx = useMatterContextMenu({
    id: workspace.id,
    name: workspace.name,
    color: workspace.color,
    client: workspace.client,
    isArchived: workspace.status === WORKSPACE_STATUS.archived,
  });
  const isEditing = ctx.rename.status === "editing";

  const openMatter = () => {
    if (isEditing) {
      return;
    }
    detached(
      navigate({
        to: "/workspaces/$workspaceId",
        params: { workspaceId: workspace.id },
      }),
      "matters-table.navigate",
    );
  };

  return (
    <ContextMenuSurface
      onOpenContextMenu={ctx.onOpenContextMenu}
      preserveNativeTargets={false}
      render={
        <TableRow
          className={cn(
            "hover:bg-accent/30 cursor-pointer outline-none",
            "focus-visible:ring-ring focus-visible:ring-2 focus-visible:ring-inset",
            focusIndex === globalIndex && "bg-accent/50",
          )}
          onClick={(event) => {
            if (
              !(event.target instanceof Node) ||
              !event.currentTarget.contains(event.target) ||
              isInlineEditEvent(event.target)
            ) {
              return;
            }
            openMatter();
          }}
          onKeyDown={(event) => {
            if (event.currentTarget !== event.target) {
              return;
            }
            if (!isEditing && (event.key === "Enter" || event.key === " ")) {
              event.preventDefault();
              openMatter();
            }
          }}
          // The link owns the tab stop. A menu opened elsewhere returns focus here.
          tabIndex={-1}
        />
      }
    >
      {columns.map((col) => (
        <TableCell key={col.id} className={cn(matterCellClass(col.id))}>
          {col.id === "name" && ctx.rename.status === "editing" ? (
            <div
              data-matter-inline-edit
              className="flex min-w-0 items-center gap-2"
            >
              <MatterIcon className="size-6 shrink-0" matter={workspace} />
              <InlineEdit
                inputAriaLabel={t("workspaces.create.matterName")}
                className="font-medium"
                maxLength={DEFAULT_VARCHAR_MAX_LENGTH}
                onCancel={ctx.rename.cancel}
                onChange={ctx.rename.setDraft}
                onCommit={ctx.rename.commit}
                value={ctx.rename.draft}
              />
            </div>
          ) : (
            <col.Cell
              grouped={grouped}
              showDetail={
                col.id === "name" &&
                columns.some(
                  (column) =>
                    column.id === (grouped ? "entityCount" : "client"),
                )
              }
              workspace={workspace}
            />
          )}
        </TableCell>
      ))}
      <TableCell className="px-1">
        <Button
          size="icon-xs"
          variant="muted"
          aria-label={t("common.actions")}
          tooltip={t("common.actions")}
          aria-expanded={ctx.menuOpen}
          aria-haspopup="menu"
          onClick={(event) => {
            event.stopPropagation();
            ctx.onOpenContextMenu({
              event,
              anchor: event.currentTarget,
              returnFocus: event.currentTarget,
            });
          }}
        >
          <EllipsisIcon />
        </Button>
        {ctx.menu}
        {ctx.dialogs}
      </TableCell>
    </ContextMenuSurface>
  );
};

/** What each column's cell draws for a matter. */
const MATTERS_TABLE_CELLS = {
  name: NameCell,
  client: ClientCell,
  team: TeamCell,
  reference: ReferenceCell,
  entityCount: EntityCountCell,
  lastActivityAt: LastActivityCell,
  createdAt: CreatedAtCell,
} as const satisfies Record<
  MattersTableColumnId,
  (props: CellProps) => ReactNode
>;

/** The heads as plain text, for a table that shows none of its own. */
const MattersTableLabels = ({ columns }: { columns: readonly ColumnDef[] }) => {
  const t = useTranslations();
  const columnLabels = useColumnLabels();
  return columns.map(({ id }) => (
    <TableHead className={cn(matterHeadClass(id))} key={id}>
      {id === "name" ? t("common.matter") : columnLabels[id]}
    </TableHead>
  ));
};

type MattersTableGroupProps = {
  group: WorkspaceGroup;
  baseIndex: number;
  columns: readonly ColumnDef[];
  focusIndex: number;
  collapsed: boolean;
  onToggle: () => void;
};

const MattersTableGroup = ({
  group,
  baseIndex,
  columns,
  focusIndex,
  collapsed,
  onToggle,
}: MattersTableGroupProps) => {
  const t = useTranslations();
  const contentId = useId();
  if (group.workspaces.length === 0) {
    return null;
  }
  return (
    <div className="group/client-section">
      <ClientGroupHeader
        table
        contentId={contentId}
        group={group}
        collapsed={collapsed}
        personalLabel={t("workspaces.parties.personalLabel")}
        onToggle={onToggle}
      />
      <div className="py-1" id={contentId} hidden={collapsed}>
        {!collapsed && (
          <MattersTableShell
            columns={columns}
            grouped
            header={<MattersTableLabels columns={columns} />}
          >
            {group.workspaces.map((ws, i) => (
              <MattersTableRow
                columns={columns}
                focusIndex={focusIndex}
                grouped
                globalIndex={baseIndex + i}
                key={ws.id}
                workspace={ws}
              />
            ))}
          </MattersTableShell>
        )}
      </div>
    </div>
  );
};
