import { describe, expect, test } from "bun:test";

import { MATTER_VISIBILITY_WIDENING_UNCONFIRMED_CODE } from "@stll/api-contract/matter-visibility";
import { SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE } from "@stll/api-contract/sharepoint-access";

import { APIError } from "@/lib/errors/api";

import {
  isSharepointAccessPolicy,
  isSharepointAccessWarningRefusal,
  sharepointReadersPreview,
} from "./sharepoint-access-warning.logic";

describe("the refusal that asks for a confirmation", () => {
  test("is the API's unconfirmed access warning", () => {
    expect(
      isSharepointAccessWarningRefusal(
        new APIError({
          status: 409,
          code: SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE,
          message: "Confirm who can read these files",
        }),
      ),
    ).toBe(true);
  });

  test("is not another conflict, nor a failure that never reached the API", () => {
    expect(
      isSharepointAccessWarningRefusal(
        new APIError({
          status: 409,
          code: MATTER_VISIBILITY_WIDENING_UNCONFIRMED_CODE,
          message: "Confirm the wider visibility",
        }),
      ),
    ).toBe(false);
    expect(isSharepointAccessWarningRefusal(new Error("offline"))).toBe(false);
  });
});

describe("the names a confirmation lists", () => {
  const people = (count: number) =>
    Array.from({ length: count }, (_, index) => `Person ${String(index + 1)}`);

  test("lists everyone up to the limit", () => {
    expect(sharepointReadersPreview(people(3), 8)).toEqual({
      shown: people(3),
      more: 0,
    });
  });

  test("lists one more name rather than counting a single other", () => {
    expect(sharepointReadersPreview(people(9), 8)).toEqual({
      shown: people(9),
      more: 0,
    });
  });

  test("counts the rest past the limit", () => {
    expect(sharepointReadersPreview(people(30), 8)).toEqual({
      shown: people(8),
      more: 22,
    });
  });
});

test("a policy read from a select is one the API takes", () => {
  expect(isSharepointAccessPolicy("warn")).toBe(true);
  expect(isSharepointAccessPolicy("off")).toBe(true);
  expect(isSharepointAccessPolicy("block")).toBe(false);
});
