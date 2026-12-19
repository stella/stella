import * as v from "valibot";

import { SANCTIONS_SOURCES } from "@stll/sanctions";

import type { JourneyReadiness } from "./journey-prerequisites";

const FEED_URL = SANCTIONS_SOURCES.eu.access.feedUrl;

// Use a separate unauthenticated request. A staging fetch error alone cannot
// distinguish a publisher outage from an application or configuration defect.
export const confirmEuFeedFailure = async (
  probe: (url: string, init: RequestInit) => Promise<Response> = fetch,
) => {
  const response = await probe(FEED_URL, {
    redirect: "manual",
    credentials: "omit",
    signal: AbortSignal.timeout(10_000),
  });
  await response.body?.cancel();
  const { status } = response;
  // A cookie-less reader cannot follow the publisher's loop back to the same URL.
  if (
    (status === 307 && response.headers.get("location") === FEED_URL) ||
    status === 401 ||
    status === 403 ||
    status === 429 ||
    (status >= 500 && status < 600)
  ) {
    return status;
  }
  throw new Error(
    `The EU refresh failed but the independent feed check returned HTTP ${status}`,
  );
};

const screeningSchema = v.object({
  status: v.picklist(["clear", "possible-match", "unavailable", "incomplete"]),
  lists: v.array(
    v.object({
      source: v.string(),
      status: v.string(),
      reason: v.nullable(v.string()),
      verifiedAt: v.nullable(v.string()),
      totalMatches: v.number(),
      possibleMatches: v.array(v.object({ sourceEntryId: v.string() })),
    }),
  ),
});

type List = v.InferOutput<typeof screeningSchema>["lists"][number];

const screened = (list: List) =>
  list.reason === null &&
  (list.status === "clear" || list.status === "possible-match");

type CheckScreeningOptions = {
  response: unknown;
  source: string;
  readiness: JourneyReadiness;
};

export const checkScreening = ({
  response,
  source,
  readiness,
}: CheckScreeningOptions) => {
  const { status, lists } = v.parse(screeningSchema, response);
  if (lists.some((list) => list.reason === "warming")) {
    return "warming";
  }
  const list = lists.find((entry) => entry.source === source);
  if (
    list === undefined ||
    new Set(lists.map((entry) => entry.source)).size !== lists.length
  ) {
    return "missing or duplicate list";
  }
  if (readiness.state === "ready") {
    return screened(list) ? "verified" : "expected a usable list";
  }
  const expected = lists.some((entry) => entry.status === "possible-match")
    ? "possible-match"
    : "unavailable";
  if (
    source !== "eu" ||
    status !== expected ||
    list.status !== "unavailable" ||
    list.reason !== "stale" ||
    list.verifiedAt !== readiness.verifiedAt ||
    list.totalMatches !== 0 ||
    list.possibleMatches.length !== 0
  ) {
    return "expected stale EU list without a clearance or matches";
  }
  return lists.some(
    (entry) =>
      entry.source !== source &&
      Object.hasOwn(SANCTIONS_SOURCES, entry.source) &&
      screened(entry) &&
      entry.verifiedAt !== null &&
      Date.parse(entry.verifiedAt) >= Date.parse(readiness.startedAt),
  )
    ? "verified"
    : "expected another list verified and screened during this run";
};
