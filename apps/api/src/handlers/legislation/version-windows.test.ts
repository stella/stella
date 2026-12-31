import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { LEGISLATION_WINDOW_DISPOSITION_BASES } from "@stll/api-contract/legislation-expression";
import { closingDayOf } from "@stll/api-contract/statute-version";
import { assertProperty } from "@stll/property-testing";
import { Temporal } from "@stll/time";

import {
  defectiveJunctions,
  impliedExpressionKind,
  opensBeforeEntryIntoForce,
  settleWindows,
  storedWindow,
  windowDisposition,
  windowJunction,
} from "@/api/handlers/legislation/version-windows";
import type { WorkWindow } from "@/api/handlers/legislation/version-windows";
import type { VersionWindow } from "@/api/lib/legal-search/legislation-ingestion-types";

/** The day so many days into a history that crosses a leap day. */
const dayAt = (offset: number): string =>
  Temporal.PlainDate.from("2024-02-20").add({ days: offset }).toString();

describe("the publisher's window in the corpus's terms", () => {
  test("an unversioned work has no window", () => {
    expect(storedWindow({ type: "unversioned" })).toEqual({
      versionValidFrom: null,
      versionValidTo: null,
    });
  });

  test("an open window has no close", () => {
    expect(
      storedWindow({
        type: "consolidation",
        validFrom: "2027-01-01",
        end: { type: "open" },
      }),
    ).toEqual({ versionValidFrom: "2027-01-01", versionValidTo: null });
  });

  test("an exclusive close is stored as given", () => {
    expect(
      storedWindow({
        type: "consolidation",
        validFrom: "2025-06-01",
        end: { type: "exclusive", on: "2026-01-01" },
      }),
    ).toEqual({ versionValidFrom: "2025-06-01", versionValidTo: "2026-01-01" });
  });

  test.each([
    ["CZ", "2017-01-01", "2017-12-31"],
    ["SK", "2019-07-01", "2020-02-29"],
    ["HU", "2024-01-01", "2025-03-31"],
    ["AT", "2026-12-31", "2026-12-31"],
  ])(
    "%s: a window from %s is labelled with the last day it was stated to, %s",
    (_country, validFrom, on) => {
      const end = { type: "last-day-in-force", on } as const;
      for (const version of [
        { type: "consolidation", validFrom, end },
        {
          type: "never-in-force",
          basis: "publisher-flag",
          validFrom,
          end,
        },
      ] as const) {
        const { versionValidFrom, versionValidTo } = storedWindow(version);
        expect(versionValidTo).not.toBeNull();
        expect(
          closingDayOf({
            ...windowDisposition(version),
            expressionKind: "consolidation",
            versionValidFrom,
            on: versionValidTo ?? "",
          }),
        ).toBe(on);
      }
    },
  );

  test("a last day in force is stored as the day after, across a month and a year", () => {
    expect(
      storedWindow({
        type: "consolidation",
        validFrom: "2025-01-01",
        end: { type: "last-day-in-force", on: "2025-05-31" },
      }),
    ).toEqual({ versionValidFrom: "2025-01-01", versionValidTo: "2025-06-01" });
    expect(
      storedWindow({
        type: "consolidation",
        validFrom: "2025-06-01",
        end: { type: "last-day-in-force", on: "2025-12-31" },
      }),
    ).toEqual({ versionValidFrom: "2025-06-01", versionValidTo: "2026-01-01" });
  });

  test("a window that closes on or before it opens is refused", () => {
    // Exclusive close on the opening day: an empty window. A last day in
    // force the day before the opening: a reversed one. Neither holds a
    // day, and neither is something the junction check could see.
    expect(() =>
      storedWindow({
        type: "consolidation",
        validFrom: "2025-06-01",
        end: { type: "exclusive", on: "2025-06-01" },
      }),
    ).toThrow("closes on or before it opens");
    expect(() =>
      storedWindow({
        type: "consolidation",
        validFrom: "2025-06-01",
        end: { type: "last-day-in-force", on: "2025-05-30" },
      }),
    ).toThrow("closes on or before it opens");
    // The last day in force ON the opening day is a one-day window, which
    // is real: an act in force for a single day.
    expect(
      storedWindow({
        type: "consolidation",
        validFrom: "2025-06-01",
        end: { type: "last-day-in-force", on: "2025-06-01" },
      }),
    ).toEqual({ versionValidFrom: "2025-06-01", versionValidTo: "2025-06-02" });
  });

  test("every declared date is read strictly, not only the shifted one", () => {
    expect(() =>
      storedWindow({
        type: "consolidation",
        validFrom: "1.6.2025",
        end: { type: "open" },
      }),
    ).toThrow("not an ISO calendar day");
    expect(() =>
      storedWindow({
        type: "consolidation",
        validFrom: "2025-06-01",
        end: { type: "exclusive", on: "2026-01-01T00:00:00Z" },
      }),
    ).toThrow("not an ISO calendar day");
  });

  test("a publisher's inclusive history becomes contiguous windows", () => {
    // The zákoník práce capture around the flexinovela, as eSbírka states it.
    const lastDays = [
      ["2024-08-01", "2024-12-31"],
      ["2025-01-01", "2025-05-31"],
      ["2025-06-01", "2025-12-31"],
      ["2026-01-01", null],
    ] as const;
    const windows = lastDays.map(([validFrom, on]) => {
      const stored = storedWindow({
        type: "consolidation",
        validFrom,
        end: on === null ? { type: "open" } : { type: "last-day-in-force", on },
      });
      return {
        validFrom: stored.versionValidFrom ?? "",
        validTo: stored.versionValidTo,
      };
    });
    expect(defectiveJunctions(windows)).toEqual([]);
    expect(
      defectiveJunctions(
        lastDays.map(([validFrom, validTo]) => ({ validFrom, validTo })),
      ).map(({ junction }) => junction),
    ).toEqual([
      { type: "inclusive-end" },
      { type: "inclusive-end" },
      { type: "inclusive-end" },
    ]);
  });
});

describe("a text as published, until the first consolidation", () => {
  const asPublished = {
    type: "as-published",
    validFrom: "2011-12-12",
    end: { type: "exclusive", on: "2018-07-01" },
  } as const satisfies VersionWindow;

  test("its window meets the first consolidation and can apply", () => {
    const stored = storedWindow(asPublished);
    expect(stored).toEqual({
      versionValidFrom: "2011-12-12",
      versionValidTo: "2018-07-01",
    });
    expect(windowDisposition(asPublished)).toEqual({
      windowDisposition: "effective",
      windowDispositionBasis: null,
    });
    expect(
      windowJunction(
        { validFrom: "2011-12-12", validTo: stored.versionValidTo },
        { validFrom: "2018-07-01" },
      ),
    ).toEqual({ type: "contiguous" });
  });

  test("it has to hold a day, like a consolidation", () => {
    expect(() =>
      storedWindow({
        ...asPublished,
        end: { type: "exclusive", on: asPublished.validFrom },
      }),
    ).toThrow("closes on or before it opens");
  });

  test("only its own window and an unversioned one name a kind", () => {
    const dates = { validFrom: "2020-01-01", end: { type: "open" } } as const;
    expect(impliedExpressionKind(asPublished)).toBe("as-published");
    expect(impliedExpressionKind({ type: "unversioned" })).toBe("unversioned");
    for (const version of [
      { type: "consolidation", ...dates },
      { type: "never-in-force", basis: "publisher-flag", ...dates },
      { type: "invalid-window", basis: "reversed", ...dates },
    ] as const satisfies readonly VersionWindow[]) {
      expect(impliedExpressionKind(version)).toBe("consolidation");
    }
  });
});

describe("a window that cannot apply, stored as stated", () => {
  test("each basis stores the publisher's dates with its disposition", () => {
    const cases = [
      // Closed the day before it opened, because the next version opened
      // that day: an empty window, never in force.
      [
        {
          type: "never-in-force",
          validFrom: "2019-01-01",
          end: { type: "last-day-in-force", on: "2018-12-31" },
          basis: "replaced-same-day",
        },
        { versionValidFrom: "2019-01-01", versionValidTo: "2019-01-01" },
      ],
      // The publisher's own flag, on a version with no dates at all.
      [
        {
          type: "never-in-force",
          validFrom: null,
          end: { type: "open" },
          basis: "publisher-flag",
        },
        { versionValidFrom: null, versionValidTo: null },
      ],
      [
        {
          type: "invalid-window",
          validFrom: "2017-01-01",
          end: { type: "last-day-in-force", on: "2016-06-30" },
          basis: "reversed",
        },
        { versionValidFrom: "2017-01-01", versionValidTo: "2016-07-01" },
      ],
      [
        {
          type: "invalid-window",
          validFrom: "2022-01-01",
          end: { type: "exclusive", on: "2022-01-01" },
          basis: "zero-length-window",
        },
        { versionValidFrom: "2022-01-01", versionValidTo: "2022-01-01" },
      ],
      [
        {
          type: "invalid-window",
          validFrom: null,
          end: { type: "last-day-in-force", on: "2020-03-31" },
          basis: "missing-start",
        },
        { versionValidFrom: null, versionValidTo: "2020-04-01" },
      ],
      [
        {
          type: "invalid-window",
          validFrom: "2004-01-22",
          end: { type: "open" },
          basis: "missing-end",
        },
        { versionValidFrom: "2004-01-22", versionValidTo: null },
      ],
    ] as const satisfies readonly (readonly [
      VersionWindow,
      ReturnType<typeof storedWindow>,
    ])[];

    for (const [version, stored] of cases) {
      expect(storedWindow(version)).toEqual(stored);
      expect(windowDisposition(version)).toEqual({
        windowDisposition: version.type,
        windowDispositionBasis: version.basis,
      });
    }
    expect(
      windowDisposition({
        type: "consolidation",
        validFrom: "2020-01-01",
        end: { type: "open" },
      }),
    ).toEqual({ windowDisposition: "effective", windowDispositionBasis: null });
  });

  test("a basis its dates contradict is refused", () => {
    const contradicted = [
      // A "reversed" window that holds a day.
      {
        type: "invalid-window",
        validFrom: "2017-01-01",
        end: { type: "exclusive", on: "2017-02-01" },
        basis: "reversed",
      },
      // A "zero-length" window that runs backwards.
      {
        type: "invalid-window",
        validFrom: "2017-01-01",
        end: { type: "exclusive", on: "2016-12-01" },
        basis: "zero-length-window",
      },
      // A "missing-start" window with a start.
      {
        type: "invalid-window",
        validFrom: "2017-01-01",
        end: { type: "open" },
        basis: "missing-start",
      },
      // A "reversed" window with nothing to reverse.
      {
        type: "invalid-window",
        validFrom: null,
        end: { type: "exclusive", on: "2016-12-01" },
        basis: "reversed",
      },
      // Replaced the same day, yet in force for a month.
      {
        type: "never-in-force",
        validFrom: "2019-01-01",
        end: { type: "last-day-in-force", on: "2019-01-31" },
        basis: "replaced-same-day",
      },
    ] as const satisfies readonly VersionWindow[];

    for (const version of contradicted) {
      expect(() => storedWindow(version)).toThrow("does not match its basis");
    }
  });

  test("each basis takes the shapes it names and no other", () => {
    const shapes = {
      "missing-start": { validFrom: null, end: { type: "open" } },
      open: { validFrom: "2017-01-01", end: { type: "open" } },
      positive: {
        validFrom: "2017-01-01",
        end: { type: "exclusive", on: "2017-02-01" },
      },
      "zero-length": {
        validFrom: "2017-01-01",
        end: { type: "exclusive", on: "2017-01-01" },
      },
      reversed: {
        validFrom: "2017-01-01",
        end: { type: "exclusive", on: "2016-12-01" },
      },
    } as const;
    const taken = {
      "zero-length-window": ["zero-length"],
      reversed: ["reversed"],
      "missing-start": ["missing-start"],
      "missing-end": ["open"],
    } as const satisfies Record<
      Extract<VersionWindow, { type: "invalid-window" }>["basis"],
      readonly (keyof typeof shapes)[]
    >;
    for (const basis of LEGISLATION_WINDOW_DISPOSITION_BASES[
      "invalid-window"
    ]) {
      const named: readonly string[] = taken[basis];
      for (const [shape, dates] of Object.entries(shapes)) {
        const read = () =>
          storedWindow({ type: "invalid-window", basis, ...dates });
        if (named.includes(shape)) {
          expect(read).not.toThrow();
        } else {
          expect(read).toThrow("does not match its basis");
        }
      }
    }
  });

  test("a connector's untyped input is named, not stored or thrown as a TypeError", () => {
    // What a connector outside the type system can still pass.
    const untyped = (value: unknown): VersionWindow =>
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stands in for a connector that bypasses the contract's types
      value as VersionWindow;

    expect(() =>
      storedWindow(
        untyped({
          type: "consolidation",
          validFrom: null,
          end: { type: "open" },
        }),
      ),
    ).toThrow("has no start");
    for (const [type, basis] of [
      ["invalid-window", "publisher-flag"],
      ["never-in-force", "reversed"],
      ["never-in-force", "not-a-basis"],
    ] as const) {
      expect(() =>
        storedWindow(
          untyped({ type, validFrom: null, end: { type: "open" }, basis }),
        ),
      ).toThrow("basis is not its disposition's");
    }
  });

  test("a window that cannot apply is still read strictly", () => {
    expect(() =>
      storedWindow({
        type: "invalid-window",
        validFrom: "1.1.2017",
        end: { type: "open" },
        basis: "missing-start",
      }),
    ).toThrow("not an ISO calendar day");
    expect(() =>
      storedWindow({
        type: "never-in-force",
        validFrom: null,
        end: { type: "exclusive", on: "2017-01-01T00:00:00Z" },
        basis: "publisher-flag",
      }),
    ).toThrow("not an ISO calendar day");
  });
});

describe("how adjacent consolidation windows meet", () => {
  test("edge to edge is contiguous", () => {
    expect(
      windowJunction(
        { validFrom: "2025-01-01", validTo: "2025-06-01" },
        { validFrom: "2025-06-01" },
      ),
    ).toEqual({ type: "contiguous" });
  });

  test("closing the day before the successor opens is an inclusive end date", () => {
    // eSbírka's `účinnost-znění-do` for the zákoník práce consolidation
    // that the flexinovela replaced: the last day in force, stored as if it
    // were the exclusive bound. 2025-05-31 then belongs to no version.
    expect(
      windowJunction(
        { validFrom: "2025-01-01", validTo: "2025-05-31" },
        { validFrom: "2025-06-01" },
      ),
    ).toEqual({ type: "inclusive-end" });
  });

  test("closing after the successor opens is an overlap", () => {
    expect(
      windowJunction(
        { validFrom: "2025-01-01", validTo: "2025-06-15" },
        { validFrom: "2025-06-01" },
      ),
    ).toEqual({ type: "overlap", days: 14 });
  });

  test("a wider gap is a version not yet ingested", () => {
    expect(
      windowJunction(
        { validFrom: "2024-01-01", validTo: "2024-08-01" },
        { validFrom: "2025-06-01" },
      ),
    ).toEqual({ type: "gap", days: 304 });
  });

  test("an open window before a later version is a defect", () => {
    const earlier = { validFrom: "2025-01-01", validTo: null };
    const later = { validFrom: "2025-06-01", validTo: null };
    expect(windowJunction(earlier, later)).toEqual({ type: "open" });
    expect(defectiveJunctions([later, earlier])).toEqual([
      { earlier, later, junction: { type: "open" } },
    ]);
    expect(defectiveJunctions([later])).toEqual([]);
  });

  test("two versions opening the same day are a defect, whatever their ends", () => {
    for (const ends of [
      [null, null],
      ["2025-02-01", null],
      [null, "2025-02-01"],
      ["2025-01-02", "2025-02-01"],
    ] as const) {
      const windows = ends.map((validTo) => ({
        validFrom: "2025-01-01",
        validTo,
      }));
      expect(
        defectiveJunctions(windows).map(({ junction }) => junction),
      ).toEqual([{ type: "same-day" }]);
    }
  });

  test("legislation windows are reported exactly when a day has two texts or a lone day has none", async () => {
    const window = fc.record({
      opensOn: fc.integer({ min: 0, max: 12 }),
      days: fc.option(fc.integer({ min: 1, max: 8 }), { nil: null }),
    });
    const reached = new Set<boolean>();
    await assertProperty(
      "legislation windows are reported exactly when a day has two texts or a lone day has none",
      fc.property(fc.array(window, { minLength: 1, maxLength: 5 }), (chain) => {
        // Past every possible start and close, so an open window is seen open.
        const texts = Array.from(
          { length: 24 },
          (_, on) =>
            chain.filter(
              ({ opensOn, days }) =>
                opensOn <= on && (days === null || on < opensOn + days),
            ).length,
        );
        const broken = texts.some(
          (count, on) =>
            count > 1 ||
            (count === 0 &&
              (texts[on - 1] ?? 0) > 0 &&
              (texts[on + 1] ?? 0) > 0),
        );
        reached.add(broken);
        expect(
          defectiveJunctions(
            chain.map(({ opensOn, days }) => ({
              validFrom: dayAt(opensOn),
              validTo: days === null ? null : dayAt(opensOn + days),
            })),
          ).length > 0,
        ).toBe(broken);
      }),
      { numRuns: 500 },
    );
    expect(reached).toEqual(new Set([true, false]));
  });
});

describe("a work's whole history, as its publisher states it", () => {
  /** A text as published, then consolidations, each stated to follow on. */
  const history = fc.record({
    /** Days each version applies; null leaves the last one open. */
    lengths: fc.array(fc.integer({ min: 1, max: 40 }), {
      minLength: 1,
      maxLength: 6,
    }),
    lastIsOpen: fc.boolean(),
    /** How the publisher states an end, which may differ per version. */
    endTypes: fc.array(fc.constantFrom("exclusive", "last-day-in-force"), {
      minLength: 6,
      maxLength: 6,
    }),
  });
  const MARGIN = 3;

  test("legislation history covers each day from entry into force once", async () => {
    await assertProperty(
      "legislation history covers each day from entry into force once",
      fc.property(history, ({ lengths, lastIsOpen, endTypes }) => {
        let opensOn = MARGIN;
        const versions = lengths.map((days, index): VersionWindow => {
          const closesOn = opensOn + days;
          const open = lastIsOpen && index === lengths.length - 1;
          const endType = endTypes[index] ?? "exclusive";
          const version: VersionWindow = {
            type: index === 0 ? "as-published" : "consolidation",
            validFrom: dayAt(opensOn),
            end: open
              ? { type: "open" }
              : {
                  type: endType,
                  on: dayAt(endType === "exclusive" ? closesOn : closesOn - 1),
                },
          };
          opensOn = closesOn;
          return version;
        });
        const stored = versions.map(storedWindow).map((window) => ({
          validFrom: window.versionValidFrom ?? "",
          validTo: window.versionValidTo,
        }));

        for (let on = 0; on < opensOn + MARGIN; on++) {
          const day = dayAt(on);
          const applies = stored.filter(
            ({ validFrom, validTo }) =>
              validFrom <= day && (validTo === null || day < validTo),
          );
          const lives = on >= MARGIN && (lastIsOpen || on < opensOn);
          expect(applies).toHaveLength(lives ? 1 : 0);
        }
        expect(defectiveJunctions(stored)).toEqual([]);
        const [asPublished] = versions;
        expect(
          asPublished !== undefined &&
            opensBeforeEntryIntoForce(asPublished, dayAt(MARGIN)),
        ).toBe(false);
      }),
      { numRuns: 300 },
    );
  });

  /** Versions opening on distinct days, and the order they arrive in. */
  const arrivals = fc
    .uniqueArray(
      fc.record({ opensOn: fc.nat({ max: 40 }), statesEnd: fc.boolean() }),
      {
        selector: ({ opensOn }) => opensOn,
        minLength: 1,
        maxLength: 8,
      },
    )
    .chain((versions) =>
      fc.record({
        versions: fc.constant(
          versions.toSorted((a, b) => a.opensOn - b.opensOn),
        ),
        order: fc.shuffledSubarray([...versions.keys()], {
          minLength: versions.length,
          maxLength: versions.length,
        }),
      }),
    );

  test("legislation windows settle independently of arrival order", async () => {
    await assertProperty(
      "legislation windows settle independently of arrival order",
      fc.property(arrivals, ({ versions, order }) => {
        const stated = versions.map(
          ({ opensOn, statesEnd }, index): WorkWindow => {
            const next = versions[index + 1];
            return {
              validFrom: dayAt(opensOn),
              validTo:
                statesEnd && next !== undefined ? dayAt(next.opensOn) : null,
              closedBySuccessor: false,
            };
          },
        );
        let stored: WorkWindow[] = [];
        for (const index of order) {
          stored = settleWindows([
            ...stored,
            ...stated.slice(index, index + 1),
          ]);
          // After every arrival, not only the last: no day has two texts.
          expect(
            defectiveJunctions(stored)
              .map(({ junction }) => junction.type)
              .filter((type) => type !== "inclusive-end"),
          ).toEqual([]);
          expect(
            stored.filter(({ validTo }) => validTo === null).length,
          ).toBeLessThanOrEqual(1);
        }
        expect(
          stored.toSorted((a, b) => (a.validFrom < b.validFrom ? -1 : 1)),
        ).toEqual(
          versions.map(({ opensOn, statesEnd }, index) => {
            const next = versions[index + 1];
            return {
              validFrom: dayAt(opensOn),
              validTo: next === undefined ? null : dayAt(next.opensOn),
              closedBySuccessor: next !== undefined && !statesEnd,
            };
          }),
        );
        expect(defectiveJunctions(stored)).toEqual([]);
        expect(settleWindows(stored)).toEqual(stored);
      }),
      { numRuns: 500 },
    );
  });

  test("an end the publisher stated is never moved, so its overlap still shows", () => {
    const windows: WorkWindow[] = [
      {
        validFrom: "2020-01-01",
        validTo: "2022-01-01",
        closedBySuccessor: false,
      },
      { validFrom: "2021-01-01", validTo: null, closedBySuccessor: false },
    ];
    expect(settleWindows(windows)).toEqual(windows);
    expect(
      defectiveJunctions(windows).map(({ junction }) => junction.type),
    ).toEqual(["overlap"]);
  });

  test("a text as published may not open before its act takes effect; a consolidation may", () => {
    const dates = { validFrom: "2012-03-22", end: { type: "open" } } as const;
    const asPublished = { type: "as-published", ...dates } as const;
    expect(opensBeforeEntryIntoForce(asPublished, "2014-01-01")).toBe(true);
    expect(opensBeforeEntryIntoForce(asPublished, "2012-03-22")).toBe(false);
    expect(opensBeforeEntryIntoForce(asPublished, null)).toBe(false);
    expect(
      opensBeforeEntryIntoForce(
        { type: "consolidation", ...dates },
        "2014-01-01",
      ),
    ).toBe(false);
  });
});
