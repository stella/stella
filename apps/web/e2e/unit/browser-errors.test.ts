import { describe, expect, test } from "bun:test";

import { createBrowserErrorCollector } from "../helpers/test";

const STATUS_ERROR =
  "console.error: Failed to load resource: the server responded with a status of 403 (Forbidden)";
const failedAt = (path: string) =>
  `${STATUS_ERROR} (http://localhost:3001${path})`;

describe("declared browser errors", () => {
  test.each([
    /status of 403 \(Forbidden\)/u,
    /Failed to load resource:.*503/u,
    /Failed to load resource/u,
    /status of 4\d\d/u,
    /./u,
  ])("%s names no path and is refused", (pattern) => {
    const errors = createBrowserErrorCollector();
    expect(() => errors.expectCaptured(pattern)).toThrow("add the path");
    expect(() =>
      errors.tolerate({ pattern, reason: "none", removedBy: "none" }),
    ).toThrow("add the path");
  });

  test("a declared failed response excuses only its own path", () => {
    const errors = createBrowserErrorCollector();
    errors.expectCaptured(/status of 403 \(Forbidden\).*\/v1\/shares/u);
    errors.add(failedAt("/v1/shares"));
    expect(() => errors.assertEmpty("declared")).not.toThrow();

    errors.expectCaptured(/status of 403 \(Forbidden\).*\/v1\/shares/u);
    errors.add(failedAt("/v1/shares"));
    errors.add(failedAt("/v1/tasks"));
    expect(() => errors.assertEmpty("undeclared")).toThrow("/v1/tasks");
  });

  test("an error that is no failed response needs no path", () => {
    const errors = createBrowserErrorCollector();
    errors.expectCaptured(/empty_completion/u);
    errors.expectCaptured(/Failed to load resource:.*ERR_FAILED/u);
    errors.add("console.error: empty_completion");
    errors.add("console.error: Failed to load resource: net::ERR_FAILED");
    expect(() => errors.assertEmpty("other")).not.toThrow();
  });
});
