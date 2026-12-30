import { expect, test } from "bun:test";

import { findingPlaces } from "./word-download-question.logic";

test("changes and comments in the main text alone need no location line", () => {
  expect(findingPlaces("changes", ["body"])).toEqual([]);
  expect(findingPlaces("comments", ["body"])).toEqual([]);
});
test("mixed locations name every place, including the main text", () => {
  expect(findingPlaces("changes", ["body", "header", "footnote"])).toEqual([
    "body",
    "header",
    "footnote",
  ]);
  expect(findingPlaces("comments", ["footer", "body"])).toEqual([
    "footer",
    "body",
  ]);
  expect(findingPlaces("comments", ["footer"])).toEqual(["footer"]);
});
test("hidden text keeps every location, including the main text", () => {
  expect(findingPlaces("hidden", ["body"])).toEqual(["body"]);
  expect(findingPlaces("hidden", ["body", "footer"])).toEqual([
    "body",
    "footer",
  ]);
  expect(findingPlaces("hidden", [])).toEqual([]);
});
