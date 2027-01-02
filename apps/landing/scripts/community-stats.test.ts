import { expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { collect, packages, precedingMonth } from "./community-stats";

const now = new Date("2024-03-01T01:00:00+02:00");
const windowUTC = { start: "2024-01-01", end: "2024-01-31" };
const coverageUrl = "https://api.stll.app/v1/case/coverage";
const coverage = { totals: { searchable: 10_999_999 }, unreadParts: [] };

function npmRow(url: string) {
  return {
    ...windowUTC,
    package: decodeURIComponent(url.slice(url.lastIndexOf("/") + 1)),
    downloads: 3,
  };
}

test("reads searchable decisions and sums each package once for the preceding calendar month in UTC", async () => {
  const requests: string[] = [];
  const stats = await collect(now, (url) => {
    requests.push(url);
    if (url === coverageUrl) {
      return Promise.resolve(coverage);
    }
    return Promise.resolve({
      ...npmRow(url),
      downloads: url.endsWith("%2Fcli") ? 0 : 3,
    });
  });
  expect(requests).toEqual([
    coverageUrl,
    ...Array.from(
      new Set(packages),
      (slug) =>
        `https://api.npmjs.org/downloads/point/2024-01-01:2024-01-31/@stll%2F${slug}`,
    ),
  ]);
  expect(stats).toEqual({
    ...windowUTC,
    decisions: 10_999_999,
    downloads: 3 * (packages.length - 1),
  });
});

test("rejects a failed coverage request or package instead of publishing partial totals", async () => {
  const failure = new TypeError("Unavailable");
  for (const suffix of [coverageUrl, "%2Fcli"]) {
    expect(
      await rejectionOf(
        collect(now, (url) => {
          if (url.endsWith(suffix)) {
            return Promise.reject(failure);
          }
          if (url === coverageUrl) {
            return Promise.resolve(coverage);
          }
          return Promise.resolve(npmRow(url));
        }),
      ),
    ).toBe(failure);
  }
});

test("rejects partial, unavailable or invalid coverage", async () => {
  for (const data of [
    null,
    { message: "Unavailable" },
    { ...coverage, unreadParts: ["countries"] },
    ...[null, 0, -1, 1.5, "12"].map((searchable) => ({
      ...coverage,
      totals: { searchable },
    })),
  ]) {
    expect(
      await rejectionOf(collect(now, () => Promise.resolve(data))),
    ).toMatchObject({
      message: expect.stringMatching(
        /Incomplete case law coverage|Empty case law coverage|Invalid community count/u,
      ),
    });
  }
});

test("rejects mismatched npm data, invalid counts and empty totals", async () => {
  for (const override of [
    { package: "other" },
    { start: "2024-01-31" },
    { end: "2024-02-29" },
    { downloads: "3" },
    { downloads: 1.5 },
    { downloads: 0 },
  ]) {
    expect(
      await rejectionOf(
        collect(now, (url) =>
          Promise.resolve(
            url === coverageUrl ? coverage : { ...npmRow(url), ...override },
          ),
        ),
      ),
    ).toMatchObject({
      message: expect.stringMatching(
        /Incomplete npm statistics|Empty download statistics|Invalid community count/u,
      ),
    });
  }
});

test("uses the full preceding month at year and leap-day boundaries", () => {
  for (const [timestamp, start, end] of [
    ["2027-01-01T00:00:00Z", "2026-12-01", "2026-12-31"],
    ["2024-03-31T23:59:59Z", "2024-02-01", "2024-02-29"],
    ["2025-03-01T00:00:00Z", "2025-02-01", "2025-02-28"],
    ["2026-05-30T12:15:00Z", "2026-04-01", "2026-04-30"],
  ] as const) {
    expect(precedingMonth(new Date(timestamp))).toEqual({ start, end });
  }
});
