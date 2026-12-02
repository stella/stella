/**
 * The profile's decoder and encoder still give, for a fixed set of inputs,
 * exactly the results main 759879c7 gave, before the stored form could be
 * read without a profile: the value, or the whole refusal. The set and its
 * recording command are in `provision-selection-reference.test-support.ts`.
 * Inputs that are not text are left out: main's decoder took text only,
 * and its refusal of anything else (`not-text`) is new.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as v from "valibot";

import {
  REFERENCE_CASES,
  referenceRecordings,
} from "./provision-selection-reference.test-support";

const recorded = v.parse(
  v.array(
    v.object({
      name: v.string(),
      class: v.string(),
      value: v.unknown(),
      error: v.unknown(),
    }),
  ),
  JSON.parse(
    readFileSync(
      new URL(
        "__fixtures__/provision-selection-reference.json",
        import.meta.url,
      ),
      "utf-8",
    ),
  ),
);

describe("the profile's decoder and encoder against main's recorded results", () => {
  test("the recorded set is this set of inputs", () => {
    expect(recorded.map(({ name }) => name)).toEqual(
      REFERENCE_CASES.map(({ name }) => name),
    );
    expect(recorded.length).toBeGreaterThan(50);
  });

  test("every input gives the value or the whole refusal main gave", () => {
    expect(referenceRecordings()).toEqual(recorded);
  });
});
