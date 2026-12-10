import { describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { requireCommittedEnqueues } from "@/api/lib/bullmq-queue";
import {
  afterCommit,
  withDeferredCommitEffects,
} from "@/api/lib/idempotency/commit-effects";
import {
  requireCommittedWrites,
  UncommittedSideEffectError,
} from "@/api/lib/idempotency/committed-side-effect";

const recordingQueue = () => {
  const added: string[] = [];
  const queue = requireCommittedEnqueues(
    {
      add: async (name: string) => {
        added.push(name);
        return await Promise.resolve(name);
      },
      addBulk: async (names: readonly string[]) => {
        added.push(...names);
        return await Promise.resolve(names);
      },
    },
    "fixture",
  );
  return { added, queue };
};

describe("committed side effects", () => {
  test("outside any write a side effect proceeds", async () => {
    const { added, queue } = recordingQueue();
    requireCommittedWrites("email.send");
    expect(await queue.add("job")).toBe("job");
    expect(added).toEqual(["job"]);
  });

  test("a job requested before the write commits names its call site", async () => {
    const { added, queue } = recordingQueue();
    const rejection = await rejectionOf(
      withDeferredCommitEffects(
        async () => await queue.add("early"),
        () => true,
      ),
    );
    expect(rejection).toMatchObject({
      cause: expect.any(UncommittedSideEffectError),
    });
    expect(rejection).toMatchObject({
      message: expect.stringContaining("bullmq.fixture.add started before"),
    });
    expect(added).toEqual([]);
  });

  test("the same job requested through afterCommit goes out once the write commits", async () => {
    const { added, queue } = recordingQueue();
    let enqueued: Promise<string> | undefined;
    await withDeferredCommitEffects(
      async () => {
        afterCommit(() => {
          enqueued = queue.add("committed");
        });
        await Promise.resolve();
        expect(added).toEqual([]);
      },
      () => true,
    );
    expect(await enqueued).toBe("committed");
    expect(added).toEqual(["committed"]);
  });
});
