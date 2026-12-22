import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";

import { withGatedTestClients } from "@/api/tests/gated-test-database";

/**
 * A SECURITY DEFINER function runs as the owner of its tables. Where row
 * security is forced, the owner needs a policy of its own, or the function
 * reads and writes nothing without saying so. A superuser never notices, which
 * the embedded test database runs as.
 */
describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "owner functions of skills",
  () => {
    test("can reach the tables they name", async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient({ max: 1 });
        const named = await db.execute<{
          name: string;
          reachable: boolean;
          relation: string;
        }>(sql`
        SELECT routine.proname AS name, relation.relname AS relation,
          EXISTS (
            SELECT 1 FROM pg_catalog.pg_policy AS policy
            WHERE policy.polrelid = relation.oid AND policy.polpermissive
              AND (0 = ANY (policy.polroles)
                OR relation.relowner = ANY (policy.polroles))
          ) AS reachable
        FROM pg_catalog.pg_proc AS routine
        JOIN pg_catalog.pg_class AS relation
          ON relation.relnamespace = routine.pronamespace
          AND relation.relforcerowsecurity
          AND routine.prosrc ~ ('\\m' || relation.relname || '\\M')
        WHERE routine.pronamespace = 'public'::pg_catalog.regnamespace
          AND routine.prosecdef
          AND routine.proname LIKE '%agent\\_skill%'
      `);
        expect(named.map(({ name }) => name)).toContain(
          "detach_agent_skill_draft_file",
        );
        expect(named.filter(({ reachable }) => !reachable)).toEqual([]);
      });
    });
  },
);
