import { expect, setSystemTime, spyOn, test } from "bun:test";

import { registerPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { UNPACED_PUBLISHER_GATE } from "@stll/case-law-ingestion-core/test-fixtures/unpaced-publisher-gate";

import { plTkAdapter, plTkSessionCooldown } from "./pl-tk";

registerPublisherRequestGate(UNPACED_PUBLISHER_GATE);

// This package test uses the default runtime; no API gate has been installed.
test("a real 429 yields the response-owned cooldown with no gate configured", async () => {
  const now = new Date("2026-12-04T12:00:00.000Z");
  setSystemTime(now);
  const response = Object.assign(
    async () =>
      new Response(null, { status: 429, headers: { "Retry-After": "60" } }),
    { preconnect: globalThis.fetch.preconnect },
  );
  const fetch = spyOn(globalThis, "fetch").mockImplementation(response);
  try {
    const result = await plTkAdapter.fetchPage("merits:0,0,0", {});
    expect(result.isErr() && result.error).toMatchObject({
      stopKind: "publisher_refusal",
      httpStatus: 429,
      retryAfter: "60",
      cooldownUntil: "2026-12-04T12:01:00.000Z",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(
      (await plTkSessionCooldown.read("merits:0,0,0")).unwrap(),
    ).toBeNull();
  } finally {
    fetch.mockRestore();
    setSystemTime();
  }
});
