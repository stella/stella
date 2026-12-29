import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  checkText,
  hasDecodedMarkup,
  hasUnresolvedRepetition,
} from "./text-check";

test("decoded markup and unresolved repetition are held", () => {
  expect(hasDecodedMarkup("<body\n~ in a sentence>")).toBeFalse();
  expect(hasDecodedMarkup('<body class="opinion">')).toBeTrue();
  expect(hasDecodedMarkup("<a true prophecy>")).toBeFalse();
  expect(hasDecodedMarkup("<div><br>body</div>")).toBeTrue();
  const evidence = {
    unresolvedOverlap: true,
    unknownRole: false,
    decodedMarkup: false,
  };
  expect(checkText(evidence)).toEqual({
    status: "held",
    reason: "unresolved-overlap",
  });
});

test("repeated apparatus and sustained body copies are held without suppressing quotations", async () => {
  await assertProperty(
    "repeated apparatus and sustained body copies are held without suppressing quotations",
    fc.property(fc.integer({ min: 3, max: 10 }), (n) => {
      const rows = Array.from({ length: n }, (_, i) => ({
        text: "words of an independent finding ".repeat(9) + i,
        source: "body" as const,
      }));
      expect(hasUnresolvedRepetition([...rows, ...rows])).toBeTrue();
      expect(
        hasUnresolvedRepetition([
          ...rows,
          ...rows.map((row) => ({ ...row, source: "quote" as const })),
        ]),
      ).toBeFalse();
      expect(
        hasUnresolvedRepetition(
          [...rows, ...rows].map((row) => ({
            ...row,
            source: "apparatus" as const,
          })),
        ),
      ).toBeTrue();
      expect(
        hasUnresolvedRepetition(
          Array.from({ length: n + 2 }, () => ({
            text: "same order ".repeat(24),
            source: "body" as const,
          })),
        ),
      ).toBeFalse();
    }),
  );
});
