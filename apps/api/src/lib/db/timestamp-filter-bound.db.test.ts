import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "bun:test";
import { pgTable, text } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";

import { Temporal } from "@stll/time";

import { timestamptz } from "@/api/db/columns";

import { compareTimestampFilterBound } from "./timestamp-filter-bound";

const events = pgTable("filter_events", {
  label: text("label").notNull(),
  createdAt: timestamptz("created_at").notNull(),
});

test("timestamp filter ranges preserve database precision at a millisecond cutoff", async () => {
  const client = new PGlite();
  try {
    const db = drizzle({ client });
    await client.exec(`
      CREATE TABLE filter_events (label text NOT NULL, created_at timestamptz NOT NULL);
      INSERT INTO filter_events VALUES
        ('before', '2026-07-16T11:59:59.999999Z'),
        ('at',     '2026-07-16T12:00:00.000000Z'),
        ('after',  '2026-07-16T12:00:00.000001Z');
      SET TIME ZONE 'America/New_York';
    `);
    const bounds = [
      {
        type: "audit-filter",
        validatedIsoTimestamp: "2026-07-16T14:00:00.000123+02:00",
      },
      {
        type: "usage-window",
        instant: Temporal.Instant.from("2026-07-16T14:00:00+02:00"),
      },
    ] as const;
    for (const bound of bounds) {
      const matching = async (
        operator: Parameters<typeof compareTimestampFilterBound>[1],
      ) =>
        await db
          .select({ label: events.label })
          .from(events)
          .where(compareTimestampFilterBound(events.createdAt, operator, bound))
          .orderBy(events.createdAt);

      expect(await matching("lt")).toEqual([{ label: "before" }]);
      expect(await matching("lte")).toEqual([
        { label: "before" },
        { label: "at" },
      ]);
      expect(await matching("gte")).toEqual([
        { label: "at" },
        { label: "after" },
      ]);
      expect(await matching("gt")).toEqual([{ label: "after" }]);
    }
  } finally {
    await client.close();
  }
});
