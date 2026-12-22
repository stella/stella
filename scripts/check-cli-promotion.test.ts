import { describe, expect, test } from "bun:test";

import { checkCliPromotion } from "./check-cli-promotion";
import { type GitRunner, linkedPage } from "./promoted-cli-target";

const NOW = 2_000_000_000;
const DAY = 86_400;
const run = async ({
  installedVersion = "6.0.0",
  age = 1,
  previousAge = age,
  previousVersion = "6.0.2",
  missingHistory = false,
  unavailable = false,
}: {
  installedVersion?: string;
  age?: number;
  previousAge?: number;
  previousVersion?: string;
  missingHistory?: boolean;
  unavailable?: boolean;
} = {}) => {
  const gitRunner: GitRunner = (args) => {
    const ref = args.at(1) ?? "";
    if (missingHistory && ref.startsWith("v1.0.0")) {
      return { exitCode: 1, stdout: "", stderr: "" };
    }
    if (args.at(0) !== "show") {
      return { exitCode: 1, stdout: "", stderr: "" };
    }
    return {
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify({
        name: "@stll/cli",
        version: ref.startsWith("v2.0.0") ? "6.0.2" : previousVersion,
      }),
    };
  };
  return checkCliPromotion({
    installedVersion,
    now: NOW,
    timeoutMs: 50,
    gitRunner,
    promotionFetch: async () =>
      unavailable
        ? new Response(null, { status: 503 })
        : Response.json([
            {
              tag_name: "v2.0.0",
              draft: false,
              prerelease: false,
              published_at: new Date((NOW - age) * 1000).toISOString(),
            },
            {
              tag_name: "v1.0.0",
              draft: false,
              prerelease: false,
              published_at: new Date(
                (NOW - previousAge - 1) * 1000,
              ).toISOString(),
            },
          ]),
  });
};

describe("installed CLI promotion gate", () => {
  test("skips older installed versions only before the publication deadline", async () => {
    expect(await run({ age: DAY - 1, previousVersion: "6.0.1" })).toEqual({
      status: "skipped",
      reason: "pending_release",
      target: "6.0.2",
      deadline: new Date((NOW + 1) * 1000).toISOString(),
    });
    for (const age of [DAY, DAY + 1]) {
      expect(await run({ age, previousVersion: "6.0.1" })).toMatchObject({
        status: "failed",
        reason: "publish_lagging",
        target: "6.0.2",
      });
    }
  });
  test("accepts installed versions that meet the promoted minimum", async () => {
    for (const installedVersion of ["6.0.2", "6.0.3", "7.0.0"]) {
      expect(await run({ installedVersion, age: DAY + 1 })).toMatchObject({
        status: "passed",
        reason: "ok",
      });
    }
  });
  test("another promotion of the same CLI cannot reset the grace", async () => {
    expect(await run({ age: 1, previousAge: DAY })).toMatchObject({
      status: "failed",
      reason: "publish_lagging",
    });
    expect(
      await run({ age: 1, previousAge: DAY, previousVersion: "6.0.1" }),
    ).toMatchObject({ status: "skipped", reason: "pending_release" });
  });
  test("fails closed on missing history, future promotions and unavailable metadata", async () => {
    expect(await run({ missingHistory: true })).toMatchObject({
      status: "failed",
      reason: "contract_error",
    });
    expect(await run({ age: -1 })).toMatchObject({
      status: "failed",
      reason: "contract_error",
    });
    expect(await run({ unavailable: true })).toMatchObject({
      status: "failed",
      reason: "promotion_unavailable",
    });
    expect(await run({ installedVersion: "garbled" })).toMatchObject({
      status: "failed",
      reason: "contract_error",
    });
  });
});

describe("promoted release listing", () => {
  const API = "https://api.invalid/repos/o/r/releases";
  const packageRelease = (index: number) => ({
    tag_name: `@stll/package@0.0.${String(index)}`,
    draft: false,
    prerelease: false,
    published_at: new Date((NOW - DAY) * 1000).toISOString(),
  });
  const linkFor = (page: number, last: number) =>
    [
      ...(page < last
        ? [`<${API}?per_page=100&page=${String(page + 1)}>; rel="next"`]
        : []),
      `<${API}?per_page=100&page=${String(last)}>; rel="last"`,
    ].join(", ");
  /**
   * `pages` full pages of package releases whose only stable release is the
   * last entry; the first page states `statedLast` pages.
   */
  const pagedListing =
    ({ pages, statedLast = pages }: { pages: number; statedLast?: number }) =>
    async (input: string | URL | Request) => {
      const page = Number(
        new URL(input instanceof Request ? input.url : input).searchParams.get(
          "page",
        ),
      );
      const entries: ReturnType<typeof packageRelease>[] = Array.from(
        { length: 100 },
        (_, index) => packageRelease(page * 100 + index),
      );
      if (page === pages) {
        entries[99] = {
          tag_name: "v2.0.0",
          draft: false,
          prerelease: false,
          published_at: new Date((NOW - 1) * 1000).toISOString(),
        };
      }
      return Response.json(entries, {
        headers: { link: linkFor(page, page === 1 ? statedLast : pages) },
      });
    };
  const gitRunner: GitRunner = () => ({
    exitCode: 0,
    stderr: "",
    stdout: JSON.stringify({ name: "@stll/cli", version: "6.0.2" }),
  });
  const check = async (listing: Parameters<typeof pagedListing>[0]) =>
    await checkCliPromotion({
      installedVersion: "6.0.2",
      now: NOW,
      timeoutMs: 50,
      gitRunner,
      releasesApiUrl: API,
      promotionFetch: pagedListing(listing),
    });

  test("reads a stable release on any page of a listing of any length", async () => {
    for (const pages of [1, 11, 25]) {
      expect(await check({ pages })).toMatchObject({
        status: "passed",
        target: "6.0.2",
      });
    }
  });

  test("a listing that grew by a page while read is still read whole", async () => {
    expect(await check({ pages: 12, statedLast: 11 })).toMatchObject({
      status: "passed",
    });
  });

  test("a listing that names pages past its stated count fails closed", async () => {
    expect(await check({ pages: 14, statedLast: 11 })).toMatchObject({
      status: "failed",
      reason: "contract_error",
    });
  });
});

describe("linkedPage", () => {
  test("reads the page a Link header names for a relation", () => {
    const link =
      '<https://api.invalid/r?per_page=100&page=2>; rel="next", <https://api.invalid/r?per_page=100&page=11>; rel="last"';
    expect(linkedPage(link, "next")).toBe(2);
    expect(linkedPage(link, "last")).toBe(11);
    expect(
      linkedPage('<https://api.invalid/r?page=1>; rel="prev"', "next"),
    ).toBe(null);
    expect(linkedPage(null, "last")).toBe(null);
  });
});
