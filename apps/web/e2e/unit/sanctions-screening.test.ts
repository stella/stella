import { expect, test } from "bun:test";

import { SANCTIONS_SOURCES } from "@stll/sanctions";

import {
  checkScreening,
  confirmEuFeedFailure,
} from "../helpers/sanctions-screening";

const readiness = {
  state: "eu-fetch-failed",
  jobId: "sanctions.refreshSources.twoHourly",
  startedAt: "2026-11-08T20:25:00.000Z",
  verifiedAt: "2026-11-05T00:00:00.000Z",
} as const;
const stale = {
  source: "eu",
  status: "unavailable",
  reason: "stale",
  verifiedAt: readiness.verifiedAt,
  totalMatches: 0,
  possibleMatches: [],
};
const fresh = {
  ...stale,
  source: "un",
  status: "clear",
  reason: null,
  verifiedAt: readiness.startedAt,
};
const check = (lists: unknown[], status = "unavailable") =>
  checkScreening({ source: "eu", readiness, response: { status, lists } });

test("only a non-clear aggregate with stale EU and a working current list qualifies", () => {
  expect(check([stale, fresh])).toBe("verified");
  expect(
    check(
      [
        stale,
        {
          ...fresh,
          status: "possible-match",
          totalMatches: 1,
          possibleMatches: [{ sourceEntryId: "example" }],
        },
      ],
      "possible-match",
    ),
  ).toBe("verified");
  for (const status of ["clear", "possible-match", "incomplete"]) {
    expect(check([stale, fresh], status)).not.toBe("verified");
  }
  for (const lists of [
    [stale],
    [fresh],
    [stale, stale, fresh],
    [stale, { ...fresh, verifiedAt: readiness.verifiedAt }],
    [stale, { ...fresh, source: "unknown" }],
    [stale, { ...fresh, status: "unavailable" }],
    [{ ...stale, verifiedAt: null }, fresh],
    [{ ...stale, status: "clear" }, fresh],
    [{ ...stale, reason: "load-failed" }, fresh],
    [{ ...stale, totalMatches: 1 }, fresh],
    [{ ...stale, possibleMatches: [{ sourceEntryId: "example" }] }, fresh],
  ]) {
    expect(check(lists)).not.toBe("verified");
  }
});

test("normal screening cannot pass with a stale EU edition", () => {
  const normal = (list: unknown) =>
    checkScreening({
      readiness: { state: "ready" },
      source: "eu",
      response: { status: "unavailable", lists: [list] },
    });
  expect(normal(stale)).not.toBe("verified");
  expect(normal({ ...fresh, source: "eu" })).toBe("verified");
  expect(normal({ ...stale, reason: "warming" })).toBe("warming");
});

test("independent probe requires an explicit feed failure without following redirects or passing secrets", async () => {
  for (const status of [401, 403, 429, 503, 307]) {
    expect(
      await confirmEuFeedFailure(async (url, init) => {
        expect(url).toBe(SANCTIONS_SOURCES.eu.access.feedUrl);
        expect(init.redirect).toBe("manual");
        expect(init.credentials).toBe("omit");
        expect(init.headers).toBeUndefined();
        expect(init.signal).toBeInstanceOf(AbortSignal);
        return new Response(null, { status, headers: { location: url } });
      }),
    ).toBe(status);
  }
  for (const status of [200, 301, 307, 404]) {
    let thrown: unknown;
    try {
      await confirmEuFeedFailure(
        async () =>
          new Response(null, {
            status,
            headers: { location: "https://example.test/" },
          }),
      );
    } catch (error: unknown) {
      thrown = error;
    }
    expect(String(thrown)).toContain("independent feed check");
  }
});
