import { expect, mock, test } from "bun:test";

import {
  RECOVERABLE_ERROR_EVENT,
  type RecoverableErrorEventDetail,
} from "@/lib/analytics/recoverable-error-event";
import { createRootRecoverableErrorHandler } from "@/lib/analytics/root-recoverable-error";
import type { Analytics } from "@/lib/analytics/types";

const setup = () => {
  const analytics = {
    captureError: mock<Analytics["captureError"]>(() => undefined),
  };
  const events = new EventTarget();
  const surfaced: RecoverableErrorEventDetail[] = [];
  events.addEventListener(RECOVERABLE_ERROR_EVENT, (event) => {
    if (event instanceof CustomEvent) {
      surfaced.push(event.detail);
    }
  });
  return {
    analytics,
    surfaced,
    handle: createRootRecoverableErrorHandler(() => analytics, events),
  };
};

// React wraps an error thrown while hydrating, with the thrown value as cause.
const hydrationFailure = (routeError: Error) =>
  new Error("There was an error while hydrating.", { cause: routeError });

test("route errors from different pages share one declared key", () => {
  const { analytics, handle } = setup();

  handle(hydrationFailure(new Error("Statute alpha failed")), {});
  handle(hydrationFailure(new Error("Statute beta failed")), {});

  expect(
    analytics.captureError.mock.calls.map(
      ([, { fingerprintKey }]) => fingerprintKey,
    ),
  ).toEqual(["hydrate:onRecoverableError", "hydrate:onRecoverableError"]);
});

test("the component stack wraps the recovered error", () => {
  const { analytics, handle } = setup();
  const recovered = hydrationFailure(new Error("Statute failed"));

  handle(recovered, { componentStack: "\n    at MatchInner" });

  const captured = analytics.captureError.mock.calls.at(0)?.[0];
  expect(captured).toBeInstanceOf(Error);
  expect(captured instanceof Error && captured.cause).toBe(recovered);
});

test("the page sees each recovered error once it is captured", () => {
  const { analytics, handle, surfaced } = setup();

  handle(hydrationFailure(new Error("Statute failed")), {
    componentStack: "\n    at MatchInner",
  });

  expect(analytics.captureError).toHaveBeenCalledTimes(1);
  expect(surfaced).toEqual([
    { message: "There was an error while hydrating.\n    at MatchInner" },
  ]);
});
