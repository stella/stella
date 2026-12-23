import { panic } from "better-result";

import { isCompleteWithin } from "@/api/lib/db/complete-rows";
import type { CompleteRows } from "@/api/lib/db/complete-rows";

/** Fixture rows standing for a whole set. */
export const completeRows = <TRow>(rows: TRow[]): CompleteRows<TRow> =>
  isCompleteWithin(rows, rows.length)
    ? rows
    : panic("A set is complete within its own size");
