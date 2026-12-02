/**
 * The profile's decoder and encoder still give, for a fixed set of inputs,
 * exactly the classes and reasons main 759879c7 gave, before the stored form
 * could be read without a profile.
 *
 * Recorded once, in a checkout of 759879c7 with this file and
 * `provision-selection-reference.test-support.ts` copied in:
 *
 *   RECORD_PROVISION_SELECTION_REFERENCE="$(mktemp)" bun test packages/legal-atlas/src/provision-selection-reference.test.ts
 *
 * then the written file copied to
 * `__fixtures__/provision-selection-reference.json` here. Inputs
 * that are not text are left out: main's decoder took text only, and its
 * refusal of anything else (`not-text`) is new.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import * as v from "valibot";

import {
  REFERENCE_CASES,
  referenceOutcome,
} from "./provision-selection-reference.test-support";

const FIXTURE = new URL(
  "__fixtures__/provision-selection-reference.json",
  import.meta.url,
);

const recordSchema = v.object({
  name: v.string(),
  class: v.string(),
  reason: v.nullable(v.string()),
  value: v.unknown(),
});

const recordings = () =>
  REFERENCE_CASES.map((referenceCase) => ({
    name: referenceCase.name,
    ...referenceOutcome(referenceCase),
  }));

describe("the profile's decoder and encoder against main's recorded outcomes", () => {
  // Recording writes to a file of the caller's, never into the checkout.
  const recordTo = process.env["RECORD_PROVISION_SELECTION_REFERENCE"];
  if (recordTo !== undefined && recordTo !== "") {
    writeFileSync(recordTo, `${JSON.stringify(recordings(), null, 2)}\n`);
  }
  const recorded = v.parse(
    v.array(recordSchema),
    JSON.parse(readFileSync(FIXTURE, "utf-8")),
  );

  test("the recorded set is this set of inputs", () => {
    expect(recorded.map(({ name }) => name)).toEqual(
      REFERENCE_CASES.map(({ name }) => name),
    );
    expect(recorded.length).toBeGreaterThan(50);
  });

  test("every input gives the class, reason and value main gave", () => {
    expect(recordings()).toEqual(recorded);
  });
});
