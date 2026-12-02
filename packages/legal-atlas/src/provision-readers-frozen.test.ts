import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as v from "valibot";

import { frozenOutputs } from "./provision-readers-frozen.test-support";

const recordSchema = v.object({
  jurisdiction: v.picklist(["CZE", "SVK"]),
  kind: v.picklist(["citation", "subdivisions", "sentence"]),
  text: v.string(),
  outputs: v.unknown(),
});

const records = v.parse(
  v.array(recordSchema),
  JSON.parse(
    readFileSync(
      new URL("__fixtures__/provision-readers-frozen.json", import.meta.url),
      "utf-8",
    ),
  ),
);

describe("Czech and Slovak provision readers", () => {
  test("read the recorded citations exactly as recorded", () => {
    const counts: Record<string, number> = {};
    for (const { jurisdiction, kind } of records) {
      const key = `${jurisdiction} ${kind}`;
      counts[key] = (counts[key] ?? 0) + 1;
    }
    // Every reader keeps its recorded cases: losing one fails here.
    expect(counts).toEqual({
      "CZE citation": 642,
      "CZE sentence": 171,
      "CZE subdivisions": 21,
      "SVK citation": 253,
      "SVK sentence": 70,
      "SVK subdivisions": 22,
    });
    const differing = records.flatMap(({ outputs, ...input }) => {
      const now = JSON.stringify(frozenOutputs(input));
      return now === JSON.stringify(outputs) ? [] : [input.text];
    });
    expect(differing).toEqual([]);
  }, 60_000); // timeout: over a thousand resolver and grammar reads in one pass
});
