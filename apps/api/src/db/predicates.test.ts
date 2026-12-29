import { expect, test } from "bun:test";
import { and, or, SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { allOf, anyOf } from "./predicates";

const conditions = fc.array(
  fc.oneof(
    fc.constant(undefined),
    fc.integer().map((value) => sql`${value} > 0`),
    fc.string().map((value) => ({ getSQL: () => sql`${value} IS NOT NULL` })),
  ),
  { maxLength: 8 },
);

test("array predicates preserve Drizzle SQL and parameters", async () => {
  const dialect = new PgDialect();
  const render = (condition: SQL | undefined) =>
    condition === undefined ? undefined : dialect.sqlToQuery(condition);
  await assertProperty(
    "array predicates preserve Drizzle SQL and parameters",
    fc.property(conditions, conditions, (outer, inner) => {
      const innerAnd = allOf(inner);
      const innerOr = anyOf(inner);
      const expectedAnd = and(...inner);
      const expectedOr = or(...inner);
      expect(render(innerAnd)).toEqual(render(expectedAnd));
      expect(render(innerOr)).toEqual(render(expectedOr));
      expect(render(allOf([...outer, innerAnd, innerOr]))).toEqual(
        render(and(...outer, expectedAnd, expectedOr)),
      );
      expect(render(anyOf([...outer, innerAnd, innerOr]))).toEqual(
        render(or(...outer, expectedAnd, expectedOr)),
      );
    }),
  );
});

test("array predicates build 200,000 conditions", () => {
  const predicate = sql`true`;
  const large = Array.from({ length: 200_000 }, () => predicate);
  expect(allOf(large)).toBeInstanceOf(SQL);
  expect(anyOf(large)).toBeInstanceOf(SQL);
});
