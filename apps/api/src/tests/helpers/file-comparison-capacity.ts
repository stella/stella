import { sql } from "drizzle-orm";
import path from "node:path";

import { installPgliteMigration } from "@/api/tests/pglite-schema";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/**
 * Installs the committed function that counts temporary storage. Only its
 * migration defines it, so a database built from the schema has none.
 */
export const installFileComparisonCapacity = async (
  database: TestDatabase,
): Promise<void> => {
  await database.transaction(async (db) => {
    const [census] = await db
      .select({
        installed: sql<boolean>`to_regprocedure('public.file_comparison_outstanding_capacity()') IS NOT NULL`,
      })
      .from(sql`(values (1)) as probe(id)`);
    if (!census?.installed) {
      await installPgliteMigration({
        db,
        migrationPath: path.resolve(
          import.meta.dir,
          "../../../drizzle/20261120170600_file_comparison_capacity_census/migration.sql",
        ),
      });
    }
  });
};
