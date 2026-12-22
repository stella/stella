import { panic } from "better-result";

// Keep the DELETE in its owning transaction so the write and audit guards
// can inspect it. A missing row may be an ordinary concurrent removal.
export const singleDeletedRow = <Row extends { id: string }>(
  rows: readonly Row[],
  expectedId: NoInfer<Row["id"]>,
): Row | null => {
  const row = rows.at(0);
  if (rows.length > 1 || (row && row.id !== expectedId)) {
    return panic("Single-row deletion affected an unexpected set of rows");
  }
  return row ?? null;
};
