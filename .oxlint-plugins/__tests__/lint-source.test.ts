import { expect, test } from "bun:test";

import {
  analyzeParsedSqlPerf,
  analyzeSqlPerf,
} from "../../scripts/sql-perf-detector.ts";
import { aggregateLockSites } from "../aggregate-lock-sites.ts";
import { parseLintSource } from "../lint-source.ts";

test("both SQL readers share one parse and preserve locations across source changes", () => {
  const file = "apps/api/src/handlers/orders.ts";
  const code = {
    text: "const query = sql`SELECT id FROM orders WHERE name LIKE '%term' FOR UPDATE`;",
  };
  for (const prefix of ["", "// orders\n", "// 📦\r\n\r\n"]) {
    code.text = prefix + code.text;
    const parsed = parseLintSource(file, code);
    expect(parseLintSource(file, code)).toBe(parsed);
    const locks = aggregateLockSites(file, parsed);
    const scans = analyzeParsedSqlPerf(parsed);
    expect(locks).toHaveLength(1);
    expect(scans.hits).toHaveLength(1);
    expect(locks).toEqual(aggregateLockSites(file, code.text));
    expect(scans).toEqual(analyzeSqlPerf(code.text, file));
    expect(parseLintSource(file, { ...code })).not.toBe(parsed);
  }
  expect(parseLintSource("orders.tsx", code)).not.toBe(
    parseLintSource(file, code),
  );
});
