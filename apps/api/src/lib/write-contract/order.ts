import * as v from "valibot";

import { enforceWritePrecondition } from "@/api/lib/write-contract/write-contract";

export const expectedOrderSchema = v.pipe(
  v.string(),
  v.description(
    "All IDs in the order returned by the last list read, joined by commas without spaces.",
  ),
);

/** PostgreSQL can sort before waiting for a row lock. Re-sort the locked
 * positions, retaining the list endpoint's tie breaker for equal positions. */
export const checkOrder = (
  rows: readonly { id: string; position: number }[],
  expectedOrder: string,
) =>
  enforceWritePrecondition({
    type: "revision",
    field: "expectedOrder",
    resource: "Order",
    storedRevision: rows
      .toSorted((a, b) => a.position - b.position)
      .map((row) => row.id)
      .join(","),
    expectedRevision: expectedOrder,
  });
