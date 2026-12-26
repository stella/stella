import { TaggedError } from "better-result";
import { expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { withCleanup } from "./with-cleanup";

test("cleans up once after the operation succeeds", async () => {
  const steps: string[] = [];
  const result = await withCleanup(
    async () => {
      await Promise.resolve();
      steps.push("work");
      return 42;
    },
    () => {
      steps.push("cleanup");
    },
  );
  expect(result).toBe(42);
  expect(steps).toEqual(["work", "cleanup"]);
});

class OperationFailure extends TaggedError("OperationFailure")<{
  message: string;
}> {}

const failure = new OperationFailure({ message: "The operation failed" });

test.each([
  ["rejects", async () => await Promise.reject(failure)],
  [
    "throws before it returns a promise",
    () => {
      throw failure;
    },
  ],
])("cleans up once and keeps the failure when it %s", async (_, operation) => {
  let cleanups = 0;
  const reason = await rejectionOf(
    withCleanup(operation, () => {
      cleanups += 1;
    }),
  );
  expect(reason).toBe(failure);
  expect(cleanups).toBe(1);
});
