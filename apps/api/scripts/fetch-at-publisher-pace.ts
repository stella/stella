/**
 * A plain request for a fixture recorder: the bytes as served, with every
 * request it takes to get them waiting for its own publisher's slot. Only the
 * host the caller named may have no slot: a redirect to any other host without
 * one is refused, and so is a publisher that admits one connection at a time.
 */
import { panic } from "better-result";

import { reservePublisherGateSlot } from "@stll/case-law-adapters/publisher-policy";
import {
  isExclusivePublisherGate,
  publisherGateForUrl,
} from "@stll/case-law-ingestion-core/publisher-gates";

const MAX_REDIRECTS = 10;

/** Redirects that repeat the request; the others ask for the target with GET. */
const REPEATING_REDIRECTS: ReadonlySet<number> = new Set([307, 308]);
const REDIRECTS: ReadonlySet<number> = new Set([
  301,
  302,
  303,
  ...REPEATING_REDIRECTS,
]);

type FetchPage = (
  url: URL,
  init: RequestInit,
) => ReturnType<typeof globalThis.fetch>;

type FetchAtPublisherPaceOptions = {
  url: URL;
  headers: Readonly<Record<string, string>>;
  /** A JSON body, posted. */
  body?: string | undefined;
  /** Bounds each request, apart from its wait for a slot. */
  timeoutMs: number;
  /** The recorder's own transport, sent one request at a time. */
  fetchPage: FetchPage;
};

export const fetchAtPublisherPace = async ({
  url,
  headers,
  body: firstBody,
  timeoutMs,
  fetchPage,
}: FetchAtPublisherPaceOptions): Promise<Response> => {
  let target = url;
  let body = firstBody;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    if (target.protocol !== "https:" && target.protocol !== "http:") {
      return panic(`Not a web address: ${target.href}`);
    }
    const gateId = publisherGateForUrl(target);
    if (gateId === undefined && target.host !== url.host) {
      return panic(
        `${url.href} redirects to ${target.host}, which no publisher gate lists. Add the host to its publisher in PUBLISHER_GATES, or capture the target's own address.`,
      );
    }
    if (gateId !== undefined && isExclusivePublisherGate(gateId)) {
      return panic(
        `${target.host} admits requests only within its hours and on its one connection, which this recorder does not hold. Capture it through its adapter.`,
      );
    }
    if (gateId !== undefined) {
      await reservePublisherGateSlot(gateId);
    }
    const response = await fetchPage(target, {
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        ...headers,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { method: "POST", body }),
    });
    const location = response.headers.get("location");
    if (!REDIRECTS.has(response.status) || location === null) {
      return response;
    }
    await response.body?.cancel();
    target = new URL(location, target);
    if (!REPEATING_REDIRECTS.has(response.status)) {
      body = undefined;
    }
  }
  return panic(`More than ${MAX_REDIRECTS} redirects from ${url.href}`);
};
