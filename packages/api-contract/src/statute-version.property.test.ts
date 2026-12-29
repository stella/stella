import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { wordingDayOf } from "./statute-version";

const day = fc
  .integer({ min: 0, max: 60 })
  .map((offset) =>
    new Date(Date.UTC(2027, 1, 1 + offset)).toISOString().slice(0, 10),
  );
const bound = fc.option(day, { nil: null });
const window = fc.record({ opens: bound, closes: bound });

const readOn = (
  { opens, closes }: { opens: string | null; closes: string | null },
  asked: string,
) =>
  wordingDayOf(
    {
      versionValidFrom: opens,
      versionValidTo: closes,
      windowDispositionBasis: null,
    },
    asked,
  );

test("version window: the day read lies in the window and is the asked one inside it", async () => {
  await assertProperty(
    "version window: the day read lies in the window and is the asked one inside it",
    fc.property(window, day, (version, asked) => {
      const { opens, closes } = version;
      const covers = (on: string) =>
        (opens === null || opens <= on) && (closes === null || on < closes);
      const read = readOn(version, asked);
      if (opens !== null && closes !== null && closes <= opens) {
        // No day lies in an empty or inverted window: never before it opens.
        expect(read >= opens).toBe(true);
        return;
      }
      expect(covers(read)).toBe(true);
      expect(covers(asked) ? read : asked).toBe(asked);
    }),
  );
});

test("version window: the day read is a fixed point and keeps the order of days", async () => {
  await assertProperty(
    "version window: the day read is a fixed point and keeps the order of days",
    fc.property(window, day, day, (version, one, other) => {
      const read = (asked: string) => readOn(version, asked);
      expect(read(read(one))).toBe(read(one));
      const [earlier, later] = one <= other ? [one, other] : [other, one];
      expect(read(earlier) <= read(later)).toBe(true);
    }),
  );
});

test("version window: a version that ended on no stated day is read as it opened", async () => {
  await assertProperty(
    "version window: a version that ended on no stated day is read as it opened",
    fc.property(day, day, (opens, asked) => {
      expect(
        wordingDayOf(
          {
            versionValidFrom: opens,
            versionValidTo: null,
            windowDispositionBasis: "missing-end",
          },
          asked,
        ),
      ).toBe(opens);
    }),
  );
});
