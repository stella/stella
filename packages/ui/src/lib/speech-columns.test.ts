import { expect, test } from "bun:test";

import { speechColumns } from "./speech-columns";
import cases from "./speech-columns.fixtures.json";

// The iPhone drawing passes the same cases: DotScopeSimulationTests.swift.
test.each(cases.map((item) => [item.name, item] as const))(
  "the same samples give the same bars: %s",
  (_, { bars, ...input }) => {
    const drawn = speechColumns(input);
    expect(drawn).toHaveLength(bars.length);
    for (const [column, level] of bars.entries()) {
      expect(drawn[column]).toBeCloseTo(level, 6);
    }
  },
);
