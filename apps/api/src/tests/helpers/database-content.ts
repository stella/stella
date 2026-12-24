import { sql } from "drizzle-orm";

import { compareCodeUnit } from "@stll/collation";

import type { TestDatabase } from "@/api/tests/security/test-utils";

/** What every table holds, so a difference names its table. */
export const databaseContent = async (db: TestDatabase) => {
  const tables = await db.execute<{ name: string }>(sql`
    select format('%I.%I', table_schema, table_name) as name
    from information_schema.tables
    where table_type = 'BASE TABLE'
      and table_schema not in ('pg_catalog', 'information_schema')
    order by 1`);
  const content = await db.execute<{ name: string; digest: string }>(
    sql.join(
      tables.rows.map(
        ({ name }) =>
          sql`select ${name}::text as name, count(*) || ':' || md5(coalesce(string_agg(row::text, '' order by row::text), '')) as digest from ${sql.raw(name)} as row`,
      ),
      sql` union all `,
    ),
  );
  return Object.fromEntries(
    content.rows
      .map(({ name, digest }) => [name, digest] as const)
      .toSorted(([left], [right]) => compareCodeUnit(left, right)),
  );
};
