import { expect, test } from "bun:test";
import * as v from "valibot";

import { decisionFilterValidationQuerySchema } from "@/api/handlers/case-law/decisions/filter-validation";

test("a source filter is read in canonical lowercase whatever case it is sent in", () => {
  const sourceId = "0F3C2B1A-9D8E-4C7B-A6F5-E4D3C2B1A090";
  expect(sourceId).not.toBe(sourceId.toLowerCase());
  expect(
    v.parse(decisionFilterValidationQuerySchema, { country: "CZE", sourceId })
      .sourceId,
  ).toBe(sourceId.toLowerCase());
});
