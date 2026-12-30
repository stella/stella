import { eq, sql } from "drizzle-orm";

import { organization, user } from "@/api/db/auth-schema";
import {
  libraryUsageEvents,
  libraryUsageItems,
  templates,
} from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import { recountLibraryUsage } from "@/api/lib/scheduler/tasks/library-usage-recount";
import {
  LIBRARY_USAGE_PURGE_BATCH_SIZE,
  LIBRARY_USAGE_RECOUNT_BATCH_SIZE,
} from "@/api/lib/templates/library-usage/recount";
import type {
  GatedTestClientScope,
  GatedTestDb,
} from "@/api/tests/gated-test-database";

import { measureScheduledTaskReplay } from "./scheduled-task-replay";
import { vacuumDeletedRows } from "./seeded-tables";
import { QUERY_PERF_CONNECTION_SETTINGS } from "./settings";

const ORGANIZATION_ID = toSafeId<"organization">(
  "01990000-00d2-7000-8000-000000000001",
);
const USER_ID = toSafeId<"user">("01990000-00d2-7000-8000-000000000002");
const NOW = new Date("2026-10-29T06:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;
/** Items whose counts are due: one full recount batch. */
const DUE_ITEMS = LIBRARY_USAGE_RECOUNT_BATCH_SIZE;
/** Uses each due item has inside the window. */
const USES_PER_DUE_ITEM = 4;
/** Uses past the window: one full purge batch. */
const EXPIRED_USES = LIBRARY_USAGE_PURGE_BATCH_SIZE;
/** Current items whose uses the run must not walk. */
const HISTORY_ITEMS = 20;
const INSERT_CHUNK = 1000;

const templateId = (index: number) =>
  toSafeId<"template">(
    `01990000-00d2-7000-8001-${index.toString(16).padStart(12, "0")}`,
  );

type EventRow = typeof libraryUsageEvents.$inferInsert;

const insertEvents = async (db: GatedTestDb, rows: readonly EventRow[]) => {
  for (let start = 0; start < rows.length; start += INSERT_CHUNK) {
    // db-await-in-loop: seeds the uses in bounded chunks before the measured run.
    await db
      .insert(libraryUsageEvents)
      .values(rows.slice(start, start + INSERT_CHUNK));
  }
};

/** A use; earlier recounts have counted it all time unless `counted` is
 *  false, as for the use that made its item due. */
const eventOf = (
  index: number,
  key: string,
  occurredAt: Date,
  counted = true,
): EventRow => ({
  organizationId: ORGANIZATION_ID,
  itemKind: "template",
  itemId: templateId(index),
  operationKey: `entity:${key}`,
  userId: USER_ID,
  occurredAt,
  allTimeCounted: counted,
});

/**
 * One full batch of each queue (due items with 4 uses each, uses past the
 * window) beside `history` current uses of other items, which neither the
 * recount nor the purge may walk.
 */
const seedUsage = async (db: GatedTestDb, history: number) => {
  await db
    .delete(templates)
    .where(eq(templates.organizationId, ORGANIZATION_ID));
  // Each size reseeds the same items, so clear only the rows this fixture just
  // deleted out of their index ranges. Rows seeded below stay unvacuumed, as
  // recent uses are in production.
  await vacuumDeletedRows(db, [libraryUsageItems, libraryUsageEvents]);
  const itemCount = DUE_ITEMS + HISTORY_ITEMS;
  await db.insert(templates).values(
    Array.from({ length: itemCount }, (_, index) => ({
      id: templateId(index),
      organizationId: ORGANIZATION_ID,
      name: `Usage measurement ${String(index)}`,
      fileName: `usage-${String(index)}.docx`,
      s3Key: `${ORGANIZATION_ID}/usage/${String(index)}`,
      sizeBytes: 16,
      createdBy: USER_ID,
    })),
  );
  await db.insert(libraryUsageItems).values(
    Array.from({ length: itemCount }, (_, index) => ({
      organizationId: ORGANIZATION_ID,
      itemKind: "template" as const,
      itemId: templateId(index),
      templateId: templateId(index),
      refreshDueAt:
        index < DUE_ITEMS ? new Date(NOW.getTime() - 60 * 1000) : null,
    })),
  );
  const rows: EventRow[] = [];
  for (let index = 0; index < DUE_ITEMS; index += 1) {
    for (let use = 0; use < USES_PER_DUE_ITEM; use += 1) {
      rows.push(
        eventOf(
          index,
          `due-${String(index)}-${String(use)}`,
          new Date(NOW.getTime() - use * 7 * DAY_MS),
          use !== 0,
        ),
      );
    }
  }
  for (let use = 0; use < EXPIRED_USES; use += 1) {
    rows.push(
      eventOf(
        DUE_ITEMS,
        `expired-${String(use)}`,
        new Date(NOW.getTime() - 120 * DAY_MS),
      ),
    );
  }
  for (let use = 0; use < history; use += 1) {
    rows.push(
      eventOf(
        DUE_ITEMS + (use % HISTORY_ITEMS),
        `history-${String(use)}`,
        new Date(NOW.getTime() - (use % 80) * DAY_MS - 60 * 1000),
      ),
    );
  }
  await insertEvents(db, rows);
  await db.execute(sql`ANALYZE library_usage_items, library_usage_events`);
};

/**
 * The library usage recount's full batches, measured with 1,000 and 10,000
 * current uses of items that are not due.
 */
export const measureLibraryUsageRecountHistory = async (
  openClient: GatedTestClientScope["openClient"],
) => {
  const { db } = openClient({ connection: QUERY_PERF_CONNECTION_SETTINGS });
  await db
    .insert(user)
    .values({
      email: "library-usage-measurement@example.test",
      emailVerified: true,
      id: USER_ID,
      name: "Library usage measurement",
    })
    .onConflictDoNothing();
  await db
    .insert(organization)
    .values({
      createdAt: NOW,
      id: ORGANIZATION_ID,
      name: "Library usage measurement",
      slug: "library-usage-measurement",
    })
    .onConflictDoNothing();
  const measurements = [];
  for (const history of [1000, 10_000]) {
    // db-await-in-loop: each history size is seeded on its own before its run is measured.
    await seedUsage(db, history);
    // db-await-in-loop: one measured run per independently seeded history size.
    measurements.push({
      history,
      ...(await measureScheduledTaskReplay({
        openClient,
        label: "library usage recount",
        task: recountLibraryUsage,
        now: NOW,
      })),
    });
  }
  return measurements;
};
