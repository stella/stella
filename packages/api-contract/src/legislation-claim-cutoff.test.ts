import { expect, test } from "bun:test";

import {
  allowsClaimCutoff,
  CLAIM_CUTOFF_COUNTRIES,
} from "./legislation-publication";
import { PUBLIC_COUNTRIES } from "./public-country-capability";

test("a wording limit is accepted only for the declared jurisdictions", () => {
  expect(PUBLIC_COUNTRIES.filter(allowsClaimCutoff)).toEqual(["AUT", "ITA"]);
  expect(CLAIM_CUTOFF_COUNTRIES).toEqual(["AUT", "ITA"]);
  expect(allowsClaimCutoff("ZZZ")).toBe(false);
});
