import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { alignImportRows } from "./import-rows.ts";

const batches = fc
  .uniqueArray(fc.nat(), { minLength: 2, maxLength: 64 })
  .chain((inputs) =>
    fc
      .shuffledSubarray(inputs, { minLength: inputs.length })
      .map((positions) => ({
        inputs,
        results: positions.map((position) => ({ position })),
      })),
  );

const keys = {
  inputKey: (position: number) => position,
  resultKey: (row: { position: number }) => row.position,
};

test("aligns any permutation of sparse positions without changing the submission or receipt", async () => {
  await assertProperty(
    "aligns any permutation of sparse positions without changing the submission or receipt",
    fc.property(batches, ({ inputs, results }) => {
      const actual = alignImportRows({
        inputs: Object.freeze(inputs),
        results: Object.freeze(results),
        ...keys,
      });
      expect(actual).toEqual(inputs.map((position) => ({ position })));
    }),
  );
});

test("incomplete or ambiguous positions cannot identify a submission", async () => {
  await assertProperty(
    "incomplete or ambiguous positions cannot identify a submission",
    fc.property(batches, ({ inputs, results }) => {
      expect(
        alignImportRows({ inputs, results: results.slice(1), ...keys }),
      ).toBeNull();
      expect(
        alignImportRows({ inputs: inputs.slice(1), results, ...keys }),
      ).toBeNull();
      expect(
        alignImportRows({
          inputs,
          results: results.with(0, { position: Number.MAX_SAFE_INTEGER }),
          ...keys,
        }),
      ).toBeNull();
      expect(
        alignImportRows({
          inputs: inputs.slice().fill(0, 0, 2),
          results,
          ...keys,
        }),
      ).toBeNull();
    }),
  );
});

test("matching keys must still be valid positions", () => {
  for (const position of [
    -1,
    0.1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    expect(
      alignImportRows({ inputs: [position], results: [{ position }], ...keys }),
    ).toBeNull();
  }
  expect(
    alignImportRows({
      inputs: [0, 1],
      results: [{ position: 0 }, { position: 0 }],
      ...keys,
    }),
  ).toBeNull();
  expect(
    alignImportRows({
      inputs: [0, 0],
      results: [{ position: 0 }, { position: 0 }],
      ...keys,
    }),
  ).toBeNull();
});
