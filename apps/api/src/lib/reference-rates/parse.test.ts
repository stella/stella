import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  canonicalPercent,
  parseBundesbankBaseRate,
  parseCnbRepoHistory,
  parseEcbSeriesCsv,
} from "@/api/lib/reference-rates/parse";
import { readPublishedFixture } from "@/api/lib/reference-rates/published-history.test-helpers";
import { REFERENCE_RATE_SERIES } from "@/api/lib/reference-rates/series";
import { planRateHistoryUpdate } from "@/api/lib/reference-rates/store";

const cnb = REFERENCE_RATE_SERIES["cz-cnb-repo"];
const ecb = REFERENCE_RATE_SERIES["ecb-mro"];
const bundesbank = REFERENCE_RATE_SERIES["de-bundesbank-base"];

describe("published rate histories", () => {
  test("the ČNB repo history reads every change with its decimal comma", async () => {
    const parsed = parseCnbRepoHistory(
      await readPublishedFixture("cz-cnb-repo"),
      cnb,
    );
    expect(Result.isOk(parsed)).toBe(true);
    const changes = Result.isOk(parsed) ? parsed.value : [];
    expect(changes.at(0)).toEqual({
      effectiveFrom: "1995-12-08",
      ratePercent: "11.3",
    });
    expect(changes).toContainEqual({
      effectiveFrom: "2023-12-22",
      ratePercent: "6.75",
    });
    expect(changes).toContainEqual({
      effectiveFrom: "2024-06-28",
      ratePercent: "4.75",
    });
    expect(changes.at(-1)).toEqual({
      effectiveFrom: "2026-11-06",
      ratePercent: "4",
    });
  });

  test("the ECB main refinancing series reads each change by its effective day", async () => {
    const parsed = parseEcbSeriesCsv(
      await readPublishedFixture("ecb-mro"),
      ecb,
    );
    expect(Result.isOk(parsed)).toBe(true);
    const changes = Result.isOk(parsed) ? parsed.value : [];
    expect(changes).toContainEqual({
      effectiveFrom: "2023-09-20",
      ratePercent: "4.5",
    });
    expect(changes).toContainEqual({
      effectiveFrom: "2024-09-18",
      ratePercent: "3.65",
    });
    expect(changes).toContainEqual({
      effectiveFrom: "2016-03-16",
      ratePercent: "0",
    });
  });

  test("a truncated or malformed answer never reads as a history", async () => {
    const text = await readPublishedFixture("cz-cnb-repo");
    const truncated = text.split("\n").slice(0, 20).join("\n");
    expect(Result.isError(parseCnbRepoHistory(truncated, cnb))).toBe(true);
    expect(
      Result.isError(parseCnbRepoHistory("<html>maintenance</html>", cnb)),
    ).toBe(true);
    const shuffled = text.replace("20231222|6,75", "20251222|6,75");
    expect(Result.isError(parseCnbRepoHistory(shuffled, cnb))).toBe(true);
    const ecbText = await readPublishedFixture("ecb-mro");
    expect(
      Result.isError(
        parseEcbSeriesCsv(ecbText.replace(/,4\.5\r?\n/u, ",\n"), ecb),
      ),
    ).toBe(true);
    expect(
      Result.isError(
        parseEcbSeriesCsv(ecbText.replace(/,4\.5\r?\n/u, ",450\n"), ecb),
      ),
    ).toBe(true);
  });

  test("the Bundesbank page reads every half-year, oldest first, with its sign", async () => {
    const parsed = parseBundesbankBaseRate(
      await readPublishedFixture("de-bundesbank-base"),
      bundesbank,
    );
    const changes = Result.isOk(parsed) ? parsed.value : [];
    expect(changes).toHaveLength(50);
    expect(changes.at(0)).toEqual({
      effectiveFrom: "2002-07-01",
      ratePercent: "2.47",
    });
    expect(changes).toContainEqual({
      effectiveFrom: "2013-01-01",
      ratePercent: "-0.13",
    });
    expect(changes).toContainEqual({
      effectiveFrom: "2022-07-01",
      ratePercent: "-0.88",
    });
    expect(changes.at(-1)).toEqual({
      effectiveFrom: "2027-01-01",
      ratePercent: "2.02",
    });
  });

  test("a Bundesbank page with a missing, odd or repeated half-year is refused", async () => {
    const page = await readPublishedFixture("de-bundesbank-base");
    const row = (date: string) =>
      page.split("<tr>").find((part) => part.includes(date)) ?? "";
    expect(row("01.07.2024")).not.toBe("");
    const altered = [
      page.replace(`<tr>${row("01.07.2024")}`, ""),
      page.replace(row("01.07.2002"), ""),
      page.replace("01.07.2024", "15.07.2024"),
      page.replace("01.07.2024", "01.01.2024"),
      page.replace("3,37", "siehe unten"),
      page.replace("gültig ab", "Datum"),
      page + page,
    ];
    for (const text of altered) {
      expect(text).not.toBe(page);
      expect(Result.isError(parseBundesbankBaseRate(text, bundesbank))).toBe(
        true,
      );
    }
  });

  test("percentages read in one canonical spelling", () => {
    expect(canonicalPercent("11,30")).toBe("11.3");
    expect(canonicalPercent("4.0000")).toBe("4");
    expect(canonicalPercent("-0.0")).toBe("0");
    expect(canonicalPercent("-0,50")).toBe("-0.5");
    expect(canonicalPercent("0.05")).toBe("0.05");
    expect(canonicalPercent("100")).toBeNull();
    expect(canonicalPercent("1.23456")).toBeNull();
    expect(canonicalPercent("")).toBeNull();
  });
});

describe("storing a newly published history", () => {
  const stored = [
    { effectiveFrom: "2025-05-09", ratePercent: "3.5000" },
    { effectiveFrom: "2026-06-19", ratePercent: "3.7500" },
  ];

  test("only the changes not stored yet are added", () => {
    expect(
      planRateHistoryUpdate(stored, [
        { effectiveFrom: "2025-05-09", ratePercent: "3.5" },
        { effectiveFrom: "2026-06-19", ratePercent: "3.75" },
        { effectiveFrom: "2026-11-06", ratePercent: "4" },
      ]),
    ).toEqual({
      type: "apply",
      inserts: [{ effectiveFrom: "2026-11-06", ratePercent: "4" }],
    });
  });

  test("a stored change the publisher drops or alters holds the update", () => {
    expect(
      planRateHistoryUpdate(stored, [
        { effectiveFrom: "2025-05-09", ratePercent: "3.5" },
        { effectiveFrom: "2026-11-06", ratePercent: "4" },
      ]),
    ).toEqual({ type: "diverged", effectiveFrom: "2026-06-19" });
    expect(
      planRateHistoryUpdate(stored, [
        { effectiveFrom: "2025-05-09", ratePercent: "3.25" },
        { effectiveFrom: "2026-06-19", ratePercent: "3.75" },
      ]),
    ).toEqual({ type: "diverged", effectiveFrom: "2025-05-09" });
  });
});
