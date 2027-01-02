import { expect, test } from "bun:test";
import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";

import * as schema from "@/api/db/schema";
import { CASE_LAW_RAW_KEY_COLUMNS } from "@/api/lib/legal-search/case-law-raw-key-columns";

/** Names a column that holds an address, or a record that may hold one, has. */
const MAY_HOLD_ADDRESS =
  /(?:^|_)(?:key|address|location|payload|source_raw|details?)$/u;

const candidates = [
  ...new Set(
    Object.values(schema)
      .filter((value) => is(value, PgTable))
      .map((table) => getTableConfig(table))
      .filter(({ name }) => /^(?:case_law|eu)_/u.test(name))
      .flatMap(({ name: table, columns }) =>
        columns
          .filter(
            (column) =>
              column.getSQLType() === "jsonb" ||
              MAY_HOLD_ADDRESS.test(column.name),
          )
          .map(({ name }) => `${table}.${name}`),
      ),
  ),
].toSorted();

test("every column that may hold a raw object's address says what the sweep does about it", () => {
  // A new column belongs on the list: asked by the sweep, or exempt with why.
  expect(Object.keys(CASE_LAW_RAW_KEY_COLUMNS).toSorted()).toEqual(candidates);
});
