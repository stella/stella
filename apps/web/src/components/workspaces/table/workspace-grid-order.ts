type ColumnLike = {
  id: string;
  getSize: () => number;
};

type CellLike = {
  column: {
    id: string;
  };
};

export type ColumnDropEdge = "left" | "right";

type OrderedColumnsInput<TColumn extends ColumnLike> = {
  startColumns: readonly TColumn[];
  centerColumns: readonly TColumn[];
  endColumns: readonly TColumn[];
};

export const getOrderedColumns = <TColumn extends ColumnLike>({
  startColumns,
  centerColumns,
  endColumns,
}: OrderedColumnsInput<TColumn>): TColumn[] => [
  ...startColumns,
  ...centerColumns,
  ...endColumns,
];

export const getOrderedCells = <TCell extends CellLike>(
  cells: readonly TCell[],
  columns: readonly ColumnLike[],
): readonly TCell[] => {
  if (cells.length === columns.length) {
    let alreadyOrdered = true;
    for (let i = 0; i < cells.length; i += 1) {
      if (cells[i]?.column.id !== columns[i]?.id) {
        alreadyOrdered = false;
        break;
      }
    }
    if (alreadyOrdered) {
      return cells;
    }
  }

  const cellsByColumnId = new Map<string, TCell>();
  for (const cell of cells) {
    cellsByColumnId.set(cell.column.id, cell);
  }
  const orderedCells: TCell[] = [];

  for (const column of columns) {
    const cell = cellsByColumnId.get(column.id);
    if (cell) {
      orderedCells.push(cell);
    }
  }

  return orderedCells;
};

export const getGridTemplateColumns = (columns: readonly ColumnLike[]) =>
  columns.map((column) => `${column.getSize()}px`).join(" ");

type ReorderColumnIdsOptions = {
  ids: readonly string[];
  sourceId: string;
  targetId: string;
  edge: ColumnDropEdge;
};

export const reorderColumnIds = ({
  ids,
  sourceId,
  targetId,
  edge,
}: ReorderColumnIdsOptions): string[] => {
  if (sourceId === targetId) {
    return [...ids];
  }

  const sourceIndex = ids.indexOf(sourceId);
  const targetIndex = ids.indexOf(targetId);
  if (sourceIndex === -1 || targetIndex === -1) {
    return [...ids];
  }

  const withoutSource = ids.toSpliced(sourceIndex, 1);
  const targetIndexAfterRemoval = withoutSource.indexOf(targetId);
  const insertIndex =
    edge === "left" ? targetIndexAfterRemoval : targetIndexAfterRemoval + 1;

  withoutSource.splice(insertIndex, 0, sourceId);

  return withoutSource;
};
