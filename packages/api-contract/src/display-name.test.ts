import { expect, test } from "bun:test";

import { isolatedText } from "./display-name";

test.each([
  { name: "a plain name", value: "Jana Weber", shown: "Jana Weber" },
  { name: "a right-to-left name", value: "دانا", shown: "دانا" },
  { name: "an override", value: "Lease\u202Excod.exe", shown: "Leasexcod.exe" },
  { name: "embeddings", value: "\u202AA\u202BB\u202C", shown: "AB" },
  {
    name: "a closing mark, which would end the isolation early",
    value: "Weber\u2069 and",
    shown: "Weber and",
  },
  { name: "opening marks", value: "\u2066A\u2067B\u2068C", shown: "ABC" },
  {
    name: "implicit marks",
    value: "A\u200E B\u200F",
    shown: "A\u200E B\u200F",
  },
])("$name stays one unit in its line", ({ value, shown }) => {
  const isolated = isolatedText(value);
  expect(isolated).toBe(`\u2068${shown}\u2069`);
  expect(isolatedText(isolated)).toBe(isolated);
});
