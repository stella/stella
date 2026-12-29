type OrderedColumnsOptions<Column> = {
  columns: readonly Column[];
  orderIds: readonly PropertyKey[];
};

/**
 * Apply a saved order to the visible columns of a table. Only the first
 * occurrence of a known id counts. New columns keep their schema order.
 */
export const orderedColumns = <Column extends { id: PropertyKey }>({
  columns,
  orderIds,
}: OrderedColumnsOptions<Column>): Column[] => {
  const remaining = new Map(columns.map((column) => [column.id, column]));
  const ordered: Column[] = [];
  for (const id of orderIds) {
    const column = remaining.get(id);
    if (column === undefined) {
      continue;
    }
    ordered.push(column);
    remaining.delete(id);
  }
  return [...ordered, ...remaining.values()];
};
