import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { CHAT_ACTIVE_RUN_STATE } from "@stll/api-contract/chat-thread-state";
import { assertProperty } from "@stll/property-testing";

import type { ActiveChatRun } from "./chat-runs";
import { queueRunBanners, RUN_BANNER_TYPE, runBanners } from "./run-banners";

const THREAD_IDS = ["a", "b", "c", "d", "e"] as const;

const makeRun = (
  threadId: string,
  state: ActiveChatRun["state"],
  waitId = `approval-${threadId}`,
): ActiveChatRun => ({
  matterId: undefined,
  since: "2026-11-10T08:00:00.000Z",
  threadId,
  threadTitle: `Thread ${threadId}`,
  ...(state === CHAT_ACTIVE_RUN_STATE.needsYou ? { state, waitId } : { state }),
});

/** A read of the unfinished runs, several runs per thread allowed. */
const snapshot = fc
  .array(
    fc.record({
      state: fc.constantFrom(...Object.values(CHAT_ACTIVE_RUN_STATE)),
      threadId: fc.constantFrom(...THREAD_IDS),
      waitId: fc.constantFrom("approval-1", "approval-2"),
    }),
    { maxLength: 8 },
  )
  .map((runs) =>
    runs.map(({ state, threadId, waitId }) => makeRun(threadId, state, waitId)),
  );

/** The run the chats list shows for each thread in a read. */
const shownRuns = (runs: readonly ActiveChatRun[]) => {
  const shown = new Map<string, ActiveChatRun>();
  for (const run of runs) {
    if (!shown.has(run.threadId)) {
      shown.set(run.threadId, run);
    }
  }
  return shown;
};

const shape = (banners: ReturnType<typeof runBanners>) =>
  banners.map(({ threadId, type }) => [threadId, type]);

describe("banners for chat runs", () => {
  test("a run that comes to wait on the reader, and one that leaves the list", () => {
    expect(
      shape(
        runBanners({
          previous: [
            makeRun("a", CHAT_ACTIVE_RUN_STATE.working),
            makeRun("b", CHAT_ACTIVE_RUN_STATE.needsYou),
            makeRun("c", CHAT_ACTIVE_RUN_STATE.working),
          ],
          next: [
            makeRun("a", CHAT_ACTIVE_RUN_STATE.needsYou),
            makeRun("b", CHAT_ACTIVE_RUN_STATE.working),
            makeRun("d", CHAT_ACTIVE_RUN_STATE.needsYou),
          ],
        }),
      ),
    ).toEqual([
      ["a", RUN_BANNER_TYPE.needsYou],
      ["d", RUN_BANNER_TYPE.needsYou],
      ["c", RUN_BANNER_TYPE.finished],
    ]);
  });

  test("no banner on the first snapshot", async () => {
    await assertProperty(
      "no banner on the first snapshot",
      fc.property(snapshot, (next) => {
        expect(runBanners({ next, previous: undefined })).toEqual([]);
      }),
    );
  });

  test("a replacement request earns its own banner, even within the same timestamp", () => {
    const first = makeRun("a", CHAT_ACTIVE_RUN_STATE.needsYou, "approval-1");
    const second = makeRun("a", CHAT_ACTIVE_RUN_STATE.needsYou, "approval-2");
    const queued = queueRunBanners({
      next: [first],
      previous: [makeRun("a", CHAT_ACTIVE_RUN_STATE.working)],
      queue: [],
    });
    const replaced = queueRunBanners({
      next: [second],
      previous: [first],
      queue: queued,
    });
    expect(replaced).toEqual([
      expect.objectContaining({
        threadId: "a",
        type: RUN_BANNER_TYPE.needsYou,
        waitId: "approval-2",
      }),
    ]);
    expect(runBanners({ next: [second], previous: [second] })).toEqual([]);
  });

  test("each transition produces at most one banner", async () => {
    await assertProperty(
      "each transition produces at most one banner",
      fc.property(snapshot, snapshot, (previous, next) => {
        const threads = runBanners({ next, previous }).map(
          ({ threadId }) => threadId,
        );
        expect(new Set(threads).size).toBe(threads.length);
      }),
    );
  });

  test("a read alerts once for each thread whose pending request changed", async () => {
    await assertProperty(
      "a read alerts once for each thread whose pending request changed",
      fc.property(snapshot, snapshot, (previous, next) => {
        const alerts = runBanners({ next, previous }).filter(
          (banner) => banner.type === RUN_BANNER_TYPE.needsYou,
        );
        const oldRequests = new Map(
          [...shownRuns(previous)].flatMap(([threadId, run]) =>
            run.state === CHAT_ACTIVE_RUN_STATE.needsYou
              ? [[threadId, run.waitId] as const]
              : [],
          ),
        );
        const newRequests = [...shownRuns(next)].flatMap(([threadId, run]) =>
          run.state === CHAT_ACTIVE_RUN_STATE.needsYou &&
          run.waitId !== oldRequests.get(threadId)
            ? [[threadId, run.waitId]]
            : [],
        );
        expect(
          alerts.map(({ threadId, waitId }) => [threadId, waitId]),
        ).toEqual(newRequests);
      }),
    );
  });
});

describe("the banners still to show", () => {
  test("newer news replaces older news for the same chat", () => {
    const queue = queueRunBanners({
      previous: [makeRun("a", CHAT_ACTIVE_RUN_STATE.working)],
      next: [makeRun("a", CHAT_ACTIVE_RUN_STATE.needsYou)],
      queue: [],
    });
    expect(
      shape(
        queueRunBanners({
          previous: [makeRun("a", CHAT_ACTIVE_RUN_STATE.needsYou)],
          next: [],
          queue,
        }),
      ),
    ).toEqual([["a", RUN_BANNER_TYPE.finished]]);
  });

  test("a chat answered elsewhere no longer waits in the queue", () => {
    const queue = queueRunBanners({
      previous: [makeRun("a", CHAT_ACTIVE_RUN_STATE.working)],
      next: [makeRun("a", CHAT_ACTIVE_RUN_STATE.needsYou)],
      queue: [],
    });
    expect(
      queueRunBanners({
        previous: [makeRun("a", CHAT_ACTIVE_RUN_STATE.needsYou)],
        next: [makeRun("a", CHAT_ACTIVE_RUN_STATE.working)],
        queue,
      }),
    ).toEqual([]);
  });

  test("holds at most one banner per chat, and only true waits", async () => {
    await assertProperty(
      "holds at most one banner per chat, and only true waits",
      fc.property(fc.array(snapshot, { maxLength: 6 }), (reads) => {
        let previous: readonly ActiveChatRun[] | undefined;
        let queue: ReturnType<typeof queueRunBanners> = [];
        for (const next of reads) {
          queue = queueRunBanners({ next, previous, queue });
          previous = next;
          const threads = queue.map(({ threadId }) => threadId);
          expect(new Set(threads).size).toBe(threads.length);
          const shown = shownRuns(next);
          for (const banner of queue) {
            if (banner.type === RUN_BANNER_TYPE.needsYou) {
              expect(shown.get(banner.threadId)).toMatchObject({
                state: CHAT_ACTIVE_RUN_STATE.needsYou,
                waitId: banner.waitId,
              });
            }
          }
        }
      }),
    );
  });
});
