import { expect, test } from "bun:test";
import * as v from "valibot";

import type { Fetch } from "../connection/http";
import { requestPublicApi } from "./api-request";
import { isOffline, subscribeConnectivity } from "./connectivity";

const request = async (fetch: Fetch) =>
  await requestPublicApi({
    fetch,
    path: "/test",
    schema: v.string(),
    serverUrl: "https://example.test",
  });

const reachable = async () => Response.json("online");
const unreachable = async (): Promise<Response> => {
  throw new TypeError("Network request failed");
};

test("cancelled requests preserve the last known connectivity in both directions", async () => {
  await request(reachable);
  const changes: boolean[] = [];
  const unsubscribe = subscribeConnectivity((offline) => {
    changes.push(offline);
  });
  try {
    for (const fetch of [reachable, unreachable]) {
      await request(fetch);
      const before = isOffline();
      const cancelled = await request(async () => {
        throw new DOMException("Aborted", "AbortError");
      });
      expect(cancelled.isErr()).toBe(true);
      expect(isOffline()).toBe(before);
    }
    await request(reachable);
    expect(changes).toEqual([true, false]);
  } finally {
    unsubscribe();
    await request(reachable);
  }
});

test("HTTP errors, unreadable JSON and incompatible responses all prove reachability", async () => {
  for (const response of [
    new Response(null, { status: 503 }),
    new Response("not JSON"),
    Response.json({ unexpected: true }),
  ]) {
    await request(unreachable);
    expect(isOffline()).toBe(true);
    const result = await request(async () => response);
    expect(result.isErr()).toBe(true);
    expect(isOffline()).toBe(false);
  }
});
