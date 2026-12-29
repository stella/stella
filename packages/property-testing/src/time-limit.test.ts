import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  failAfterTimeLimit,
  propertyConfig,
  runDetails,
} from "@stll/property-testing";

import { rejectionOf } from "./rejection";

describe("a property run under a failing time limit", () => {
  const holds = fc.property(fc.integer(), () => true);

  test("fails when its runs outlast the budget", async () => {
    // A million runs cannot finish within a millisecond.
    expect(
      String(
        await rejectionOf(
          runDetails(
            holds,
            propertyConfig({
              numRuns: 1_000_000,
              plugins: [failAfterTimeLimit(1)],
            }),
          ),
        ),
      ),
    ).toContain("Property interrupted");
  });

  test("fails when the budget is spent before the first run", async () => {
    expect(
      String(
        await rejectionOf(
          runDetails(
            holds,
            propertyConfig({ numRuns: 2, plugins: [failAfterTimeLimit(0)] }),
          ),
        ),
      ),
    ).toContain("Property interrupted after 0 tests");
  });

  test("passes when its runs finish within the budget", async () => {
    expect(
      await runDetails(
        holds,
        propertyConfig({ numRuns: 2, plugins: [failAfterTimeLimit(60_000)] }),
      ),
    ).toMatchObject({ failed: false, interrupted: false });
  });
});
