import { EventType } from "@tanstack/ai";
import type { StreamChunk } from "@tanstack/ai";
import { expect, test } from "bun:test";

import { createRunFailures } from "@/features/chat/chat-run-failure";

const RUN_ERROR = {
  message: "Run failed",
  type: EventType.RUN_ERROR,
} as const satisfies StreamChunk;

/** A page that follows `first` and then `second`, both streams still open. */
const followTwoRuns = () => {
  const first = Symbol("first");
  const second = Symbol("second");
  let current = first;
  const failures = createRunFailures(() => current);
  const streamOf = (run: symbol) => {
    const failing = (async function* () {
      yield await Promise.resolve(RUN_ERROR);
    })();
    const observed = failures.observe(failing, run);
    return observed[Symbol.asyncIterator]();
  };
  const streams = { first: streamOf(first), second: streamOf(second) };
  return {
    failures,
    follow: (run: "first" | "second") => {
      current = run === "first" ? first : second;
    },
    streams,
  };
};

test("a run's failure is its own, not the next run's", async () => {
  const { failures, follow, streams } = followTwoRuns();
  expect(failures.currentRunFailed()).toBe(false);
  await streams.first.next();
  expect(failures.currentRunFailed()).toBe(true);
  // Before the next run's stream is read, and even if it never is.
  follow("second");
  expect(failures.currentRunFailed()).toBe(false);
});

test("a replaced run's late failure changes nothing for the run that replaced it", async () => {
  const { failures, follow, streams } = followTwoRuns();
  follow("second");
  await streams.first.next();
  expect(failures.currentRunFailed()).toBe(false);
});

test("a replaced run's late failure does not hide the next run's own", async () => {
  const { failures, follow, streams } = followTwoRuns();
  follow("second");
  await streams.second.next();
  await streams.first.next();
  expect(failures.currentRunFailed()).toBe(true);
});
