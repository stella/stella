import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, asc, eq, gt, or } from "drizzle-orm";

import { timeEntries } from "@/api/db/schema";
import { readInSnapshot } from "@/api/db/scoped";
import type { SafeId } from "@/api/lib/branded-types";
import { readAllPages } from "@/api/lib/db/read-all-pages";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { seedTimeEntryReportScaling } from "@/api/tests/read-scaling/time-entry-report";

const ENTRIES = 10;
const PAGE_ROWS = 4;

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "a complete paged read",
  () => {
    test("keeps an entry moved, removed or edited between its pages exactly once, as first seen", async () => {
      await withGatedTestClients(
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const { db } = openClient({ max: 1 });
          const other = openClient({ max: 1 }).db;
          const fixture = await seedTimeEntryReportScaling(db, ENTRIES);
          try {
            const before = await other
              .select({ id: timeEntries.id, narrative: timeEntries.narrative })
              .from(timeEntries)
              .where(eq(timeEntries.workspaceId, fixture.workspaceId))
              .orderBy(asc(timeEntries.id));
            const first = before.at(0);
            const fifth = before.at(4);
            const last = before.at(-1);
            if (!first || !fifth || !last) {
              panic("Expected the seeded entries");
            }

            // Without one snapshot the first entry would come twice, and the
            // last and the fifth not at all.
            const changeEntries = async () => {
              await other
                .update(timeEntries)
                .set({ dateWorked: "2020-01-20", narrative: "Edited" })
                .where(eq(timeEntries.id, first.id));
              await other
                .update(timeEntries)
                .set({ dateWorked: "2020-01-01" })
                .where(eq(timeEntries.id, last.id));
              await other
                .delete(timeEntries)
                .where(eq(timeEntries.id, fifth.id));
            };

            let pages = 0;
            const read = await readInSnapshot(
              fixture.context.safeDb,
              async (tx) =>
                await readAllPages({
                  tx,
                  pageRows: PAGE_ROWS,
                  maxRows: ENTRIES,
                  pageAfter: (
                    after: {
                      id: SafeId<"timeEntry">;
                      dateWorked: string;
                    } | null,
                  ) => ({
                    limit: async (limit) => {
                      pages += 1;
                      if (pages === 2) {
                        await changeEntries();
                      }
                      return await tx
                        .select({
                          id: timeEntries.id,
                          dateWorked: timeEntries.dateWorked,
                          narrative: timeEntries.narrative,
                        })
                        .from(timeEntries)
                        .where(
                          and(
                            eq(timeEntries.workspaceId, fixture.workspaceId),
                            after === null
                              ? undefined
                              : or(
                                  gt(timeEntries.dateWorked, after.dateWorked),
                                  and(
                                    eq(
                                      timeEntries.dateWorked,
                                      after.dateWorked,
                                    ),
                                    gt(timeEntries.id, after.id),
                                  ),
                                ),
                          ),
                        )
                        .orderBy(
                          asc(timeEntries.dateWorked),
                          asc(timeEntries.id),
                        )
                        .limit(limit);
                    },
                  }),
                }),
            );

            const result = read.unwrap();
            expect(pages).toBe(3);
            if (result.type !== "complete") {
              panic("Expected the whole set");
            }
            expect(
              result.rows.map(({ id, narrative }) => ({ id, narrative })),
            ).toEqual(before);
          } finally {
            await fixture.cleanup();
          }
        },
      );
    }, 120_000); // timeout: seeds a tenant and reads it from two PostgreSQL sessions
  },
);
