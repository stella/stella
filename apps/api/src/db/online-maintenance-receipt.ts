import * as v from "valibot";

import type { OnlineMigrationConnection } from "./online-migration-connection";

const receiptRowSchema = v.object({ receipt_cursor: v.nullable(v.string()) });

/** What a maintenance unit last recorded, or null before its first run. */
export const readMaintenanceReceipt = async (
  connection: Pick<OnlineMigrationConnection, "query">,
  unitName: string,
): Promise<string | null> => {
  const row = (
    await connection.query(
      "SELECT cursor AS receipt_cursor FROM public.database_backfill_states WHERE name = $1",
      [unitName],
    )
  ).at(0);
  return row === undefined
    ? null
    : v.parse(receiptRowSchema, row).receipt_cursor;
};
