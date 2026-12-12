import { expect, test } from "bun:test";
import * as v from "valibot";

import { numberFromString, wireValueOf } from "@stll/http-wire";

import * as contract from "./http-input";

test("both schema import paths resolve the same marker registry", () => {
  const value = v.number();
  const local = contract.numberFromString(value);
  const shared = numberFromString(value);
  expect(local.pipe.some((step) => wireValueOf(step) === value)).toBe(true);
  expect(shared.pipe.some((step) => contract.wireValueOf(step) === value)).toBe(
    true,
  );
});
