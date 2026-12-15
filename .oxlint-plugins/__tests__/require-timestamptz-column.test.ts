import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

test("rejects stock timestamps with aliases namespace keys and manual timezone options", async () => {
  expect(
    await lintSingleRule(
      "require-timestamptz-column",
      'import { timestamp as at } from "drizzle-orm/pg-core";\nimport * as pg from "drizzle-orm/pg-core";\nat("at");\nat("at", { withTimezone: true });\npg["timestamp"]("at");\npg[`timestamp`]("at");',
    ),
  ).toEqual([3, 4, 5, 6]);
});

test("rejects naive custom types in callback and static key forms", async () => {
  expect(
    await lintSingleRule(
      "require-timestamptz-column",
      'import { customType } from "drizzle-orm/pg-core";\ncustomType({ dataType: () => " timestamp(6) without time zone " });\ncustomType({ ["dataType"]: function() { return "TIMESTAMP"; } });\ncustomType({ dataType() { return `timestamp`; } });',
    ),
  ).toEqual([2, 3, 4]);
});

test("accepts canonical timestamps explicit zoned custom types and unrelated factories", async () => {
  expect(
    await lintSingleRule(
      "require-timestamptz-column",
      'import { timestamptz } from "@/api/db/columns";\nimport { customType } from "drizzle-orm/pg-core";\nimport { timestamp } from "other-schema";\ntimestamptz("at");\ncustomType({ dataType: () => "timestamp with time zone" });\ncustomType({ dataType: () => "timestamptz" });\ntimestamp("at");',
    ),
  ).toEqual([]);
});

test("exempts only the timestamp helper owner", async () => {
  expect(
    await lintSingleRule(
      "require-timestamptz-column",
      'import { timestamp } from "drizzle-orm/pg-core";\ntimestamp("at");',
      { sourcePath: "apps/api/src/db/columns.ts" },
    ),
  ).toEqual([]);
});

test("does not exempt a columns basename in another directory", async () => {
  expect(
    await lintSingleRule(
      "require-timestamptz-column",
      'import { timestamp } from "drizzle-orm/pg-core";\ntimestamp("at");',
      { sourcePath: "apps/api/src/other/columns.ts" },
    ),
  ).toEqual([2]);
});

test("rejects a namespace timestamp call on drizzle-orm/pg-core", async () => {
  expect(
    await lintSingleRule(
      "require-timestamptz-column",
      'import * as p from "drizzle-orm/pg-core";\nexport const column = p.timestamp("at", { withTimezone: true });',
    ),
  ).toEqual([2]);
});

test("rejects every re-export that would carry pg-core or its timestamp to another file", async () => {
  expect(
    await lintSingleRule(
      "require-timestamptz-column",
      'import * as p from "drizzle-orm/pg-core";\nimport { timestamp as stock, customType } from "drizzle-orm/pg-core";\nexport { p };\nexport { stock };\nexport const alias = p;\nexport * from "drizzle-orm/pg-core";\nexport * as pg from "drizzle-orm/pg-core";\nexport { timestamp as column } from "drizzle-orm/pg-core";\nexport { customType };',
    ),
  ).toEqual([3, 4, 5, 6, 7, 8, 9]);
});

test("accepts type-only re-exports and other pg-core members", async () => {
  expect(
    await lintSingleRule(
      "require-timestamptz-column",
      'import { text } from "drizzle-orm/pg-core";\nexport type { PgColumn } from "drizzle-orm/pg-core";\nexport { integer } from "drizzle-orm/pg-core";\nexport { text };',
    ),
  ).toEqual([]);
});

test("rejects default exports, loaded namespaces and destructured timestamp re-exports", async () => {
  const results = await Promise.all(
    [
      'import * as p from "drizzle-orm/pg-core";\nexport default p;',
      'import * as p from "drizzle-orm/pg-core";\nexport default p.timestamp;',
      'export const pg = require("drizzle-orm/pg-core");',
      'export const pg = await import("drizzle-orm/pg-core");',
      'import * as p from "drizzle-orm/pg-core";\nexport const { timestamp } = p;',
      'import * as p from "drizzle-orm/pg-core";\nexport const { text, ...rest } = p;',
    ].map(
      async (source) =>
        await lintSingleRule("require-timestamptz-column", source),
    ),
  );
  expect(results.map((lines) => lines.length)).toEqual([1, 1, 1, 1, 1, 1]);
});

test("accepts inline type-only specifiers and destructured other members", async () => {
  expect(
    await lintSingleRule(
      "require-timestamptz-column",
      'import * as p from "drizzle-orm/pg-core";\nexport { type timestamp } from "drizzle-orm/pg-core";\nexport { text, type timestamp as Stock } from "drizzle-orm/pg-core";\nexport const { text: column } = p;',
    ),
  ).toEqual([]);
});
