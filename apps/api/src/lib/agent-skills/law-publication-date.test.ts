import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import { Temporal } from "@stll/time";

import { publicationTiming } from "./law-publication-date";

test("a scheduled proposal cannot publish before the legal day starts", async () => {
  await assertProperty(
    "a scheduled proposal cannot publish before the legal day starts",
    fc.property(
      fc.integer({ min: 0, max: 36_524 }),
      fc.integer({ min: 1, max: 2_147_483_647 }),
      fc.constantFrom("CZE", "SVK"),
      (days, leadMs, lawCountry) => {
        const day = Temporal.PlainDate.from("2000-01-01").add({ days });
        const first = day.toZonedDateTime(
          lawCountry === "CZE" ? "Europe/Prague" : "Europe/Bratislava",
        ).epochMilliseconds;
        const proposal = { publishAt: day.toString(), lawCountry };
        expect(publicationTiming(proposal, new Date(first - leadMs))).toBe(
          "future",
        );
        expect(publicationTiming(proposal, new Date(first))).toBe("due");
        expect(
          publicationTiming({ ...proposal, publishAt: null }, new Date(first)),
        ).toBe("undated");
      },
    ),
  );
});
