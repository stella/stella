import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import { readdirSync, readFileSync } from "node:fs";

import { compareCodeUnit } from "@stll/collation";

import * as schema from "./schema";
import { schemaTables } from "./schema-tables";

/**
 * A check that lists the values a column takes is widened by dropping it and
 * adding it again with the whole list. Two changes that each add a value build
 * their lists apart, so the later one could take the earlier one's value out.
 */
const DRIZZLE = new URL("../../drizzle/", import.meta.url);
const ADDED_CHECK = /\bCONSTRAINT\s+"?(\w+)"?\s+CHECK\s*\(/giu;
const LIST = /\bin\s*\(\s*'/iu;
const LITERAL = /'(?:[^']|'')*'/gu;

/** The text up to the parenthesis that closes the one before `start`. */
const untilClosed = (text: string, start: number): string => {
  let depth = 1;
  let quoted = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (char === "'") {
      quoted = !quoted;
    } else if (!quoted && char === "(") {
      depth += 1;
    } else if (!quoted && char === ")") {
      depth -= 1;
      if (depth === 0) {
        return text.slice(start, index);
      }
    }
  }
  return panic("A check in a migration is never closed");
};

const literalsOf = (text: string): string[] =>
  [...new Set(text.match(LITERAL))].toSorted(compareCodeUnit);

/** Each check as the newest of these migrations leaves it, by name. */
const checksAfter = (migrations: readonly string[]): Map<string, string> => {
  const checks = new Map<string, string>();
  for (const migration of migrations) {
    for (const added of migration.matchAll(ADDED_CHECK)) {
      const name = added[1] ?? panic("The expression names the constraint");
      checks.set(name, untilClosed(migration, added.index + added[0].length));
    }
  }
  return checks;
};

type ListCheck = { name: string; values: string[] };

const listChecksOfSchema = (): ListCheck[] => {
  const dialect = new PgDialect();
  return schemaTables(schema).flatMap((table) =>
    getTableConfig(table).checks.flatMap(({ name, value }) => {
      const { sql: text } = dialect.sqlToQuery(sql`${value}`.inlineParams());
      return LIST.test(text) ? [{ name, values: literalsOf(text) }] : [];
    }),
  );
};

/** The lists the migrations leave other than the schema has them. */
const differing = (
  checks: readonly ListCheck[],
  migrated: ReadonlyMap<string, string>,
) =>
  checks.flatMap(({ name, values }) => {
    const definition = migrated.get(name);
    const stored = definition === undefined ? null : literalsOf(definition);
    return stored !== null && Bun.deepEquals(stored, values)
      ? []
      : [{ name, schema: values, migrated: stored }];
  });

const migrations = readdirSync(DRIZZLE, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map(({ name }) => name)
  .toSorted(compareCodeUnit)
  .map((name) =>
    readFileSync(new URL(`${name}/migration.sql`, DRIZZLE), "utf-8"),
  );

describe("the values a check lists", () => {
  test("are after every migration the ones the schema lists", () => {
    expect(differing(listChecksOfSchema(), checksAfter(migrations))).toEqual(
      [],
    );
  });

  test("differ when a later migration leaves out a value an earlier one added", () => {
    const add = (values: string) =>
      `ALTER TABLE "news" ADD CONSTRAINT "news_kind_check" CHECK ("kind" in (${values})) NOT VALID;`;
    const checks = [{ name: "news_kind_check", values: ["'a'", "'b'", "'c'"] }];
    const earlier = add("'a', 'b'");

    expect(
      differing(checks, checksAfter([earlier, add("'a', 'b', 'c'")])),
    ).toEqual([]);
    expect(differing(checks, checksAfter([earlier, add("'a', 'c'")]))).toEqual([
      {
        name: "news_kind_check",
        schema: ["'a'", "'b'", "'c'"],
        migrated: ["'a'", "'c'"],
      },
    ]);
  });
});
