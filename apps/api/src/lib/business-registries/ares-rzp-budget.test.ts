import { expect, test } from "bun:test";

import { RZP_REQUEST_RESERVATION } from "@stll/business-registries/ares";

import { InMemoryRateLimitContext } from "@/api/lib/rate-limit/rate-limit";

import { reserveAresRzpRequest } from "./ares-rzp-budget";

test("admits 100 concurrent reservations per window and resets after a minute", async () => {
  let now = 0;
  const counter = new InMemoryRateLimitContext(() => now);
  try {
    const reservations = await Promise.all(
      Array.from({ length: 101 }, () => reserveAresRzpRequest(counter)),
    );
    expect(reservations.slice(0, 100)).toEqual(
      Array.from({ length: 100 }, () => RZP_REQUEST_RESERVATION.RESERVED),
    );
    expect(reservations.at(-1)).toBe(RZP_REQUEST_RESERVATION.LIMIT_REACHED);

    now = 59_999;
    expect(await reserveAresRzpRequest(counter)).toBe(
      RZP_REQUEST_RESERVATION.LIMIT_REACHED,
    );
    now = 60_000;
    expect(await reserveAresRzpRequest(counter)).toBe(
      RZP_REQUEST_RESERVATION.RESERVED,
    );
  } finally {
    counter.kill();
  }
});

test("a counter failure prevents RŽP admission", async () => {
  expect(
    await reserveAresRzpRequest({
      increment: () => {
        throw new TypeError("Unavailable quota counter");
      },
    }),
  ).toBe(RZP_REQUEST_RESERVATION.BUDGET_UNAVAILABLE);
});
