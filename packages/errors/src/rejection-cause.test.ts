import { Result, UnhandledException } from "better-result";
import { expect, test } from "bun:test";

import { MAX_REJECTION_CAUSE_DEPTH, rejectionCause } from "./rejection-cause";

const wrap = (error: unknown, layers: number): unknown => {
  let wrapped = error;
  for (let layer = 0; layer < layers; layer += 1) {
    wrapped = new UnhandledException({ cause: wrapped });
  }
  return wrapped;
};

test("returns the error a tryPromise callback threw", async () => {
  const thrown = new RangeError("out of range");
  const read = await Result.tryPromise(
    async () => await Promise.reject(thrown),
  );

  expect(Result.isError(read) && rejectionCause(read.error)).toBe(thrown);
});

test.each([0, 1, 2, 3, 7, MAX_REJECTION_CAUSE_DEPTH])(
  "removes %i wrappers",
  (layers) => {
    const thrown = new RangeError("out of range");

    expect(rejectionCause(wrap(thrown, layers))).toBe(thrown);
  },
);

test("keeps a cause that is not a wrapper", () => {
  const inner = new Error("inner");
  const outer = new Error("outer", { cause: inner });

  expect(rejectionCause(new UnhandledException({ cause: outer }))).toBe(outer);
  expect(rejectionCause("plain")).toBe("plain");
});

test("stops after the depth bound", () => {
  const thrown = new RangeError("out of range");
  const deep = wrap(thrown, MAX_REJECTION_CAUSE_DEPTH + 1);

  expect(rejectionCause(deep)).toBeInstanceOf(UnhandledException);
});

test("stops at a wrapper it has already seen", () => {
  const first = new UnhandledException({ cause: undefined });
  const second = new UnhandledException({ cause: first });
  Object.assign(first, { cause: second });

  const stopped = rejectionCause(second);

  expect(stopped === first || stopped === second).toBe(true);
});
