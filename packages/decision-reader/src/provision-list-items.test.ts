import { expect, test } from "bun:test";

import {
  compareDigits,
  isDigits,
  listContinuationItems,
  type ListReference,
} from "./provision-list-items";

const ref = (
  section: number,
  subsection: string | null = null,
  letter: string | null = null,
  sectionSuffix: string | null = null,
): ListReference => ({
  section: String(section),
  sectionSuffix,
  subsection,
  letter,
});

test("digit strings order by value", () => {
  expect(compareDigits("9", "10")).toBeLessThan(0);
  expect(compareDigits("145", "30")).toBeGreaterThan(0);
  expect(compareDigits("07", "7")).toBe(0);
  expect(compareDigits("26", "28")).toBeLessThan(0);
  expect(isDigits("4")).toBe(true);
  expect(isDigits("4a")).toBe(false);
  expect(isDigits(null)).toBe(false);
});

/** The items after `head`, printed as text with their references. */
const itemsAfter = (text: string, head: string, reference: ListReference) =>
  listContinuationItems(text, text.indexOf(head) + head.length, reference).map(
    ({ start, end, range, signed, ...item }) => ({
      text: text.slice(start, end),
      range,
      ...(signed ? { signed } : {}),
      ...item,
    }),
  );

test("bare items inherit what they do not print", () => {
  expect(itemsAfter("podle § 45 a 46 zákona", "§ 45", ref(45))).toEqual([
    { text: "46", range: false, ...ref(46) },
  ]);
  expect(
    itemsAfter("§ 49 odst. 4 a 5 zákona", "§ 49 odst. 4", ref(49, "4")),
  ).toEqual([{ text: "5", range: false, ...ref(49, "5") }]);
  expect(
    itemsAfter(
      "§ 11 odst. 1 písm. g) a k) a. t.",
      "písm. g)",
      ref(11, "1", "g"),
    ),
  ).toEqual([{ text: "k)", range: false, ...ref(11, "1", "k") }]);
  expect(
    itemsAfter("§ 64b a 68 odst. 2 zákona", "§ 64b", ref(64, null, null, "b")),
  ).toEqual([{ text: "68 odst. 2", range: false, ...ref(68, "2") }]);
});

test("labelled items and signs start a new level", () => {
  expect(
    itemsAfter(
      "§ 207 ods. 1, ods. 3 písm. b) Trestného zákona",
      "ods. 1",
      ref(207, "1"),
    ),
  ).toEqual([{ text: "ods. 3 písm. b)", range: false, ...ref(207, "3", "b") }]);
  expect(
    itemsAfter(
      "§ 2a odst. 4, § 6, § 49 odst. 4 a 5",
      "odst. 4",
      ref(2, "4", null, "a"),
    ),
  ).toEqual([
    { text: "§ 6", range: false, signed: true, ...ref(6) },
    { text: "§ 49 odst. 4", range: false, signed: true, ...ref(49, "4") },
    { text: "5", range: false, ...ref(49, "5") },
  ]);
});

test("ranges mark their closing item", () => {
  expect(
    itemsAfter("§ 29 ods. 1, 2, 4 až 6 zákona", "ods. 1", ref(29, "1")),
  ).toEqual([
    { text: "2", range: false, ...ref(29, "2") },
    { text: "4", range: false, ...ref(29, "4") },
    { text: "6", range: true, ...ref(29, "6") },
  ]);
  expect(itemsAfter("§ 23 a § 26 až 29 CSP", "§ 23", ref(23))).toEqual([
    { text: "§ 26", range: false, signed: true, ...ref(26) },
    { text: "29", range: true, ...ref(29) },
  ]);
});

test("a bare number that cannot be the next subsection ends the list", () => {
  // "§ 142 odst. 1 a 145 o. s. ř." names § 145, not a subsection.
  expect(
    itemsAfter("§ 142 odst. 1 a 145 o. s. ř.", "odst. 1", ref(142, "1")),
  ).toEqual([]);
  expect(
    itemsAfter("§ 61 odst. 5 a 1 zákona", "odst. 5", ref(61, "5")),
  ).toEqual([]);
  // "2 odst. 3" prints its own subsection, so 2 is a section.
  expect(
    itemsAfter("Podle § 1 odst. 1 a 2 odst. 3 zákona.", "odst. 1", ref(1, "1")),
  ).toEqual([]);
  // After a letter a bare number names nothing certain.
  expect(
    itemsAfter("§ 3 odst. 1 písm. a) a 2 zákona", "písm. a)", ref(3, "1", "a")),
  ).toEqual([]);
});

test("text that is not a list item ends the list", () => {
  expect(itemsAfter("§ 45 zákona a 46 dalších", "§ 45", ref(45))).toEqual([]);
  expect(itemsAfter("§ 45 a dále", "§ 45", ref(45))).toEqual([]);
  // Words that start like a label are no label.
  expect(
    itemsAfter("§ 49 odst. 4, odstavil 5 vozů", "odst. 4", ref(49, "4")),
  ).toEqual([]);
  expect(
    itemsAfter("§ 11 písm. g), písma) dále", "písm. g)", ref(11, null, "g")),
  ).toEqual([]);
  expect(
    itemsAfter("§ 52 ods. 1, odseku 3 zákona", "ods. 1", ref(52, "1")),
  ).toEqual([{ text: "odseku 3", range: false, ...ref(52, "3") }]);
  expect(itemsAfter("§ 45 a 46a zákona", "§ 45", ref(45))).toEqual([
    { text: "46a", range: false, ...ref(46, null, null, "a") },
  ]);
});
