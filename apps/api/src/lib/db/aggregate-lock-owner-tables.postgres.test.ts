import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";

import { OWNER_LOCKED_TABLES_OUTSIDE_CENSUS } from "@/api/tests/fixtures/aggregate-lock-order";
import { withGatedTestClients } from "@/api/tests/gated-test-database";

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!databaseUrl || !enabled) {
  describe.skip("tables only the owner locks (postgres)", () => {
    test("requires fixture Postgres", () =>
      expect(enabled && Boolean(databaseUrl)).toBe(false));
  });
} else {
  describe("tables only the owner locks (postgres)", () => {
    test.each(OWNER_LOCKED_TABLES_OUTSIDE_CENSUS)(
      "%s does not hold its owner to row policies",
      async (table) => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const rows = await openClient().db.execute(
            sql`
              SELECT relforcerowsecurity AS forced
              FROM pg_catalog.pg_class
              WHERE oid = to_regclass(${`public.${table}`})
            `,
            "objects",
          );
          expect([...rows]).toEqual([{ forced: false }]);
        });
      },
    );
  });
}
