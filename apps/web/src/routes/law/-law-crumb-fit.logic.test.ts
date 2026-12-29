import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  courtNameFits,
  fitLawCrumb,
  LAW_CRUMB_CUT,
  lawCrumbPart,
} from "./-law-crumb-fit.logic";

const GAP = 6;
const NONE = { full: 0, minimum: 0 };
const whole = (width: number) => ({ full: width, minimum: width });

describe("fitLawCrumb", () => {
  test("shows every part whole when the row has the room", () => {
    expect(
      fitLawCrumb({
        available: 600,
        gap: GAP,
        number: whole(100),
        title: { full: 120, minimum: 60 },
        section: { full: 140, minimum: 90 },
      }),
    ).toEqual({ number: 100, title: 120, section: 140 });
  });

  test("drops the topic and cuts the section beside a whole number", () => {
    expect(
      fitLawCrumb({
        available: 220,
        gap: GAP,
        number: whole(100),
        title: { full: 120, minimum: 60 },
        section: { full: 140, minimum: 90 },
      }),
    ).toEqual({ number: 100, title: 0, section: 114 });
  });

  test("drops a section too short to read", () => {
    expect(
      fitLawCrumb({
        available: 180,
        gap: GAP,
        number: whole(100),
        title: NONE,
        section: { full: 140, minimum: 90 },
      }),
    ).toEqual({ number: 100, title: 0, section: 0 });
  });

  test("keeps a short provision number whole or not at all", () => {
    const fit = (available: number) =>
      fitLawCrumb({
        available,
        gap: GAP,
        number: whole(100),
        title: NONE,
        section: { full: 50, minimum: 90 },
      }).section;
    expect(fit(156)).toBe(50);
    expect(fit(155)).toBe(0);
  });

  test("cuts a number longer than the row, never what stands with it", () => {
    const switcher = 30;
    const number = lawCrumbPart({
      surround: switcher,
      text: 700,
      letters: 70,
      cut: LAW_CRUMB_CUT.readable,
    });
    const fit = fitLawCrumb({
      available: 240,
      gap: GAP,
      number,
      title: { full: 120, minimum: 60 },
      section: { full: 140, minimum: 90 },
    });
    expect(fit).toEqual({ number: 240, title: 0, section: 0 });
    expect(number.minimum).toBeGreaterThan(switcher);
  });

  test("never overruns the row or shows an unreadable part", async () => {
    const width = fc.integer({ min: 0, max: 600 });
    const part = fc.record({ full: width, minimum: width });
    await assertProperty(
      "never overruns the row or shows an unreadable part",
      fc.property(
        width,
        part,
        part,
        part,
        (available, number, title, section) => {
          const fit = fitLawCrumb({
            available,
            gap: GAP,
            number,
            title,
            section,
          });
          const beside = [fit.title, fit.section].filter((shown) => shown > 0);
          const used = beside.reduce(
            (sum, shown) => sum + GAP + shown,
            fit.number,
          );
          // The number is always there, so it alone may ask for more: its fewest
          // readable letters, in a row narrower than those.
          expect(used).toBeLessThanOrEqual(
            Math.max(available, Math.min(number.full, number.minimum)) + 0.001,
          );
          // Room taken from the number would cut it for the sake of another part.
          if (beside.length > 0) {
            expect(fit.number).toBe(number.full);
          }
          for (const [given, uncut] of [
            [fit.number, number],
            [fit.title, title],
            [fit.section, section],
          ] as const) {
            expect(given).toBeLessThanOrEqual(uncut.full);
            if (given > 0) {
              expect(given).toBeGreaterThanOrEqual(
                Math.min(uncut.full, uncut.minimum),
              );
            }
          }
        },
      ),
    );
  });

  test("a topic shows whole or not at all, whatever the room", () => {
    const title = lawCrumbPart({
      surround: 0,
      text: 103,
      letters: 15,
      cut: LAW_CRUMB_CUT.never,
    });
    for (let available = 0; available <= 400; available += 1) {
      const fit = fitLawCrumb({
        available,
        gap: GAP,
        number: whole(98),
        title,
        section: NONE,
      });
      expect(fit.title).toBe(available >= 98 + GAP + 103 ? 103 : 0);
    }
  });

  test("the least readable section grows with its letters", () => {
    const minimum = (text: number) =>
      lawCrumbPart({
        surround: 40,
        text,
        letters: 30,
        cut: LAW_CRUMB_CUT.readable,
      }).minimum;
    expect(minimum(180)).toBe(82);
    expect(minimum(300)).toBe(110);
  });
});

test("a court's name is shown only where it and the whole number both fit", () => {
  const row = { court: 160, number: 100, others: 240 };
  expect(courtNameFits({ ...row, available: 500 })).toBe(true);
  expect(courtNameFits({ ...row, available: 499 })).toBe(false);
});
