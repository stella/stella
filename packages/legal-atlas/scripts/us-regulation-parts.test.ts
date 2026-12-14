import { describe, expect, test } from "bun:test";

import { US_REGULATION_DASHED_PARTS } from "../src/us-regulation-parts";
import {
  dashedPartsOf,
  digestOfParts,
  sectionsOfStructure,
} from "./us-regulation-parts";

describe("sectionsOfStructure", () => {
  test("names the sections at any depth and leaves out reserved ones", () => {
    expect(
      sectionsOfStructure({
        type: "title",
        identifier: "48",
        children: [
          {
            type: "part",
            identifier: "31",
            children: [
              { type: "section", identifier: "31.205-41", reserved: false },
              { type: "section", identifier: "31.205-9", reserved: true },
            ],
          },
          { type: "section", identifier: "32.1", reserved: false },
          { type: "appendix", identifier: "Appendix A to Part 32" },
        ],
      }),
    ).toEqual(["31.205-41", "32.1"]);
  });
});

describe("dashedPartsOf", () => {
  test("gives the parts in order, and marks the ones with a zero", () => {
    expect(
      dashedPartsOf([
        "86.1811-04",
        "86.1",
        "31.205-41",
        "1.401(k)-1",
        "1.61-1",
        "404.1545",
      ]),
    ).toBe("1 31 86-0");
  });

  test("a part with one dashed section among many is none of them", () => {
    const plain = Array.from(
      { length: 10 },
      (_, index) => `60.${String(index + 1)}`,
    );
    expect(dashedPartsOf([...plain, "60.5-1"])).toBe("");
    expect(dashedPartsOf([...plain.slice(1), "60.5-1"])).toBe("60");
  });
});

test("the committed parts state the digest of what they hold", () => {
  expect(US_REGULATION_DASHED_PARTS.date).toMatch(/^\d{4}-\d\d-\d\d$/u);
  expect(digestOfParts(US_REGULATION_DASHED_PARTS.titles)).toBe(
    US_REGULATION_DASHED_PARTS.digest,
  );
});
