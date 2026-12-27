import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { properties } from "@/api/db/schema";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "editor versions",
  () => {
    test("a direct update cannot reuse or rewind the version visible to clients", async () => {
      await withEntityWorkflow(
        process.env["DATABASE_URL"] ?? panic("Missing test database"),
        async ({ scopedDb, propertyIds }) => {
          const id = propertyIds.at(0) ?? panic("Missing property");
          await scopedDb(async (tx) => {
            const write = async (
              values: Partial<typeof properties.$inferInsert>,
            ) => {
              const [row] = await tx
                .update(properties)
                .set(values)
                .where(eq(properties.id, id))
                .returning({ updatedAt: properties.updatedAt });
              return row?.updatedAt ?? panic("Missing version");
            };
            const first = await write({ name: "First" });
            const second = await write({ name: "Second", updatedAt: first });
            const third = await write({ name: "Third", updatedAt: first });
            const fourth = await write({ name: "Fourth" });
            expect(second.getTime()).toBeGreaterThan(first.getTime());
            expect(third.getTime()).toBeGreaterThan(second.getTime());
            expect(fourth.getTime()).toBeGreaterThan(third.getTime());
            const stale = await tx
              .update(properties)
              .set({ name: "Stale" })
              .where(
                sql`${properties.id} = ${id} AND ${properties.updatedAt} = ${first.toISOString()}::timestamptz`,
              )
              .returning({ id: properties.id });
            expect(stale).toEqual([]);
          });
        },
      );
    });
  },
);
