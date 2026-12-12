import type { RowSelectionState } from "@tanstack/react-table";

type SelectAllStateInput = {
  selectableRowIds: readonly string[];
  rowSelection: RowSelectionState;
  // All row ids that may legitimately stay selected across the whole view. In a
  // grouped table the sections share one selection, so this is the union of
  // every section's rows; toggling one section keeps selections in the others
  // while still dropping ids that are no longer any row (stale). Omitted by the
  // flat table, whose selectable set already covers every row.
  preservableRowIds?: readonly string[];
};

export type SelectAllState = {
  checked: boolean;
  indeterminate: boolean;
  key: "none" | "some" | "all";
};

export const getSelectAllState = ({
  selectableRowIds,
  rowSelection,
}: SelectAllStateInput): SelectAllState => {
  let hasSelected = false;
  let hasUnselected = false;

  for (const rowId of selectableRowIds) {
    if (rowSelection[rowId]) {
      hasSelected = true;
    } else {
      hasUnselected = true;
    }
    if (hasSelected && hasUnselected) {
      return { checked: false, indeterminate: true, key: "some" };
    }
  }

  if (hasSelected) {
    return { checked: true, indeterminate: false, key: "all" };
  }

  return { checked: false, indeterminate: false, key: "none" };
};

export const getNextSelectAllRowSelection = ({
  selectableRowIds,
  rowSelection,
  preservableRowIds,
}: SelectAllStateInput): RowSelectionState => {
  const state = getSelectAllState({ selectableRowIds, rowSelection });
  const selectable = new Set(selectableRowIds);
  // Without an explicit set, nothing outside the selectable rows survives (the
  // flat table covers every row, so this drops stale ids on clear). With one, a
  // section keeps selections in other sections but still drops stale ids.
  const preservable = preservableRowIds
    ? new Set(preservableRowIds)
    : selectable;

  const next = new Map<string, RowSelectionState[string]>();
  for (const rowId of Object.keys(rowSelection)) {
    if (
      rowSelection[rowId] &&
      !selectable.has(rowId) &&
      preservable.has(rowId)
    ) {
      next.set(rowId, true);
    }
  }

  if (!state.checked) {
    for (const rowId of selectableRowIds) {
      next.set(rowId, true);
    }
  }

  return Object.fromEntries(next);
};
