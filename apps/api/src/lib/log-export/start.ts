import { panic } from "better-result";
import { count, lt, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { PgAsyncDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";

import { allOf } from "@/api/db/predicates";
import { auditLogs } from "@/api/db/schema";
import {
  pgTimestampCursorValue,
  type TimestampIdCursorCodec,
} from "@/api/lib/db-pagination";

/** Before every id, so the start holds no entry of its own instant. */
const LOWEST_ID = "00000000-0000-0000-0000-000000000000";

type ReadLogExportStartOptions = {
  tx: Pick<PgAsyncDatabase<PgQueryResultHKT>, "select">;
  conditions: SQL[];
  codec: Pick<TimestampIdCursorCodec<unknown>, "encode">;
};

/**
 * How many entries the log holds before now, and the cursor an export of
 * exactly these starts from. What is recorded later, the export's own events
 * among it, is newer than the cursor and stays out of both.
 */
export const readLogExportStart = async ({
  tx,
  conditions,
  codec,
}: ReadLogExportStartOptions) => {
  const now = sql`transaction_timestamp()`;
  const [start] = await tx
    .select({ rowCount: count(), instant: pgTimestampCursorValue(now) })
    .from(auditLogs)
    .where(allOf([...conditions, lt(auditLogs.createdAt, now)]));
  if (start === undefined) {
    return panic("A count answers with one row");
  }
  return {
    rowCount: start.rowCount,
    cursor: codec.encode(start.instant, LOWEST_ID),
  };
};
