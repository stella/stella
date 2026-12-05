import { expect, test } from "bun:test";

import wildcardListing from "./__fixtures__/coe-echr/widefields.json";
import {
  HUDOC_FIELDS,
  HUDOC_SELECT,
  HUDOC_UNSELECTED_FIELDS,
} from "./coe-echr-record";

test("accounts for every field in the unfiltered HUDOC listing", () => {
  const observed = [
    ...new Set(
      wildcardListing.results.flatMap(({ columns }) => Object.keys(columns)),
    ),
  ].toSorted();
  const { document: _document, rank: _rank, ...listedFields } = HUDOC_FIELDS;
  const suty = wildcardListing.results.find(
    ({ columns }) => columns.itemid === "001-229896",
  );

  expect(suty?.columns.contentbody?.length).toBe(25_232);
  expect(HUDOC_SELECT.split(",").toSorted()).toEqual(
    Object.keys(listedFields).toSorted(),
  );
  expect(observed).toEqual(
    [
      ...Object.keys(listedFields),
      ...Object.keys(HUDOC_UNSELECTED_FIELDS),
      "rank",
    ].toSorted(),
  );
  expect(
    Object.values(HUDOC_UNSELECTED_FIELDS).every(
      ({ disposition }) => disposition === "excluded",
    ),
  ).toBe(true);
});
