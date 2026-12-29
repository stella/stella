import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import { CountedMap } from "@stll/property-testing/counted-map";

import { claimSectionSlug } from "./section-slug";

const countedIndex = () => {
  const cursor = new CountedMap<string, number>();
  const index = {
    get: (name: string) => cursor.get(name),
    has: (name: string) => cursor.has(name),
    set: (name: string, suffix: number) => {
      cursor.set(name, suffix);
    },
  };
  return { cursor, index };
};

test("library section slug allocation", async () => {
  await assertProperty(
    "library section slug allocation",
    fc.property(
      fc.array(fc.constantFrom("a", "a-2", "a-3", "a-2-2", "b", "b-2"), {
        minLength: 1,
        maxLength: 64,
      }),
      (titles) => {
        const { cursor, index } = countedIndex();
        const assigned = new Set<string>();
        for (const title of titles) {
          const name = claimSectionSlug(index, {
            title,
            fallback: "section",
            maxLength: 120,
          });
          let expected: string = title;
          for (let n = 2; assigned.has(expected); n += 1) {
            expected = `${title}-${String(n)}`;
          }
          expect(name).toBe(expected);
          assigned.add(name);
        }
        expect(cursor.size).toBe(titles.length);
        expect(cursor.operations).toBeLessThanOrEqual(5 * titles.length);
      },
    ),
  );
});

test("numbered headings share a cursor across the whole book", () => {
  for (const size of [16, 64, 256, 1024]) {
    const { cursor, index } = countedIndex();
    const claim = (title: string) =>
      claimSectionSlug(index, { title, fallback: "section", maxLength: 120 });
    for (let n = 2; n <= size; n += 1) {
      claim(`part-${String(n)}`);
    }
    expect(claim("part")).toBe("part");
    for (let n = 1; n <= size; n += 1) {
      expect(claim("part")).toBe(`part-${String(size + n)}`);
    }
    // A get, a candidate lookup and up to two sets per claim. Each
    // previously numbered title can cost one additional lookup in total.
    expect(cursor.operations).toBeGreaterThanOrEqual(2 * size);
    expect(cursor.operations).toBeLessThanOrEqual(5 * 2 * size);
  }
});
