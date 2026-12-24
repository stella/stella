import { expect, test } from "bun:test";

import { UI_LOCALES } from "@stll/locales";

import { BRAND_CLAIM } from "./claim";

test("every interface language has a claim", () => {
  expect(Object.keys(BRAND_CLAIM).toSorted()).toEqual(
    [...UI_LOCALES].toSorted(),
  );
});
