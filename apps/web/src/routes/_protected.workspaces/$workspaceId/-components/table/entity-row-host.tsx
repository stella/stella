/**
 * The matter table's rows.
 *
 * Everything the table shell used to know about entities lives here: what a
 * row draws, what an inline rename commits to, which row the inspector is
 * showing, how many rows a collapsed folder stands for, which selections
 * survive a select-all across groups, and the matter's add-column rail.
 */

import { useState } from "react";

import { BulkAddColumns } from "@/components/workspaces/bulk-add-columns";
import { countDescendants } from "@/components/workspaces/entity-utils";
import type { TableRowHost } from "@/components/workspaces/table/row-host";
import type { TableTreeNode } from "@/components/workspaces/table/types";
import { useRenameEntity } from "@/lib/workspaces/mutations/entities";
import { useTableStore } from "@/lib/workspaces/table-store";
import { DraggableRow } from "@/routes/_protected.workspaces/$workspaceId/-components/table/entity-row-cells";

type EntityRowHostInput = {
  workspaceId: string;
  /**
   * A grouped section's view id, so "select all" can read the cross-group
   * row-id union at click time and keep selections in the other sections
   * (they share one selection) while still dropping stale ids. Omitted by the
   * flat table, whose selectable rows already cover every row.
   */
  viewId?: string | undefined;
};

/**
 * The rows a collapsed folder stands for. Module-level, so the shell's row
 * labels memo keeps one identity across renders.
 */
const folderDescendantCount = (row: TableTreeNode): number =>
  row.kind === "folder" ? countDescendants(row) : 0;

export const useEntityRowHost = ({
  workspaceId,
  viewId,
}: EntityRowHostInput) => {
  const [editingEntityId, setEditingEntityId] = useState<string | null>(null);
  const renameMutate = useRenameEntity().mutate;
  const handleRename = (entityId: string, name: string) => {
    renameMutate({ workspaceId, entityId, name });
  };
  const handleStopEditing = () => {
    setEditingEntityId(null);
  };

  const rowHost = {
    renderRow: (input) => (
      <DraggableRow
        {...input}
        isEditing={editingEntityId === input.row.original.entityId}
        onRename={handleRename}
        onStartEditing={setEditingEntityId}
        onStopEditing={handleStopEditing}
        workspaceId={workspaceId}
      />
    ),
    collapsedRowSpan: folderDescendantCount,
    addColumnRail: (
      <BulkAddColumns
        target={{ kind: "workspace", workspaceId }}
        triggerVariant="rail"
      />
    ),
    ...(viewId === undefined
      ? {}
      : {
          // Read at click time, never subscribed, so the table does not
          // re-render as the union grows during load.
          preservableRowIds: () =>
            useTableStore.getState().preservableRowIds[workspaceId]?.[viewId],
        }),
  } satisfies TableRowHost;

  return { rowHost, startEditing: setEditingEntityId };
};
