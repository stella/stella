import { Result } from "better-result";
import { beforeAll, expect, test } from "bun:test";

import { sendPublisherPart } from "./held-publisher-part";

// A suite may replay recorded fixtures once in a hook, before any test has
// started. That read has no corpus row either, so the runner must let it
// through exactly as it does inside a test.
let hookRead: Result<string, unknown>;

beforeAll(async () => {
  hookRead = await sendPublisherPart(
    "notice",
    "fixture-adapter",
    undefined,
    async () => Result.ok("body"),
  );
});

test("an unbound fixture read in a suite hook reaches the publisher", () => {
  expect(hookRead).toEqual(Result.ok("body"));
});

test("an unbound fixture read inside a test reaches the publisher", async () => {
  const read = await sendPublisherPart(
    "notice",
    "fixture-adapter",
    undefined,
    async () => Result.ok("body"),
  );
  expect(read).toEqual(Result.ok("body"));
});
