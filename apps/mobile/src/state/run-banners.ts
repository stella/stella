import { CHAT_ACTIVE_RUN_STATE } from "@stll/api-contract/chat-thread-state";

import { runsByThread } from "@/state/chat-runs";
import type { ActiveChatRun } from "@/state/chat-runs";

/**
 * Why a chat earns a banner: its run now waits on the reader, or it left the
 * list of unfinished runs. The list says nothing about how a run ended, so a
 * run that left it has finished, not succeeded.
 */
export const RUN_BANNER_TYPE = {
  needsYou: "needs-you",
  finished: "finished",
} as const;

/** One banner, for one chat. */
export type RunBanner = {
  readonly threadId: string;
  readonly threadTitle: string;
  readonly matterId: string | undefined;
} & (
  | { readonly type: typeof RUN_BANNER_TYPE.finished }
  | { readonly type: typeof RUN_BANNER_TYPE.needsYou; readonly waitId: string }
);

const pendingWaitId = (run: ActiveChatRun | undefined) =>
  run?.state === CHAT_ACTIVE_RUN_STATE.needsYou ? run.waitId : undefined;

/**
 * The banners one read of the unfinished runs owes, against the read
 * before it: a chat with a newly pending request, and a chat that
 * left the list. The first read (`previous` undefined) is the baseline and
 * owes none, so opening the app does not replay what was already open.
 */
export const runBanners = ({
  next,
  previous,
}: {
  readonly next: readonly ActiveChatRun[];
  readonly previous: readonly ActiveChatRun[] | undefined;
}): RunBanner[] => {
  if (previous === undefined) {
    return [];
  }
  const before = runsByThread(previous);
  const after = runsByThread(next);
  const waiting = [...after.values()].flatMap((run) =>
    run.state === CHAT_ACTIVE_RUN_STATE.needsYou &&
    pendingWaitId(before.get(run.threadId)) !== run.waitId
      ? [
          {
            type: RUN_BANNER_TYPE.needsYou,
            matterId: run.matterId,
            threadId: run.threadId,
            threadTitle: run.threadTitle,
            waitId: run.waitId,
          },
        ]
      : [],
  );
  const finished = [...before.values()].flatMap(
    ({ matterId, threadId, threadTitle }) =>
      after.has(threadId)
        ? []
        : [{ type: RUN_BANNER_TYPE.finished, matterId, threadId, threadTitle }],
  );
  return [...waiting, ...finished];
};

/**
 * The banners still to show once a read arrives: one per chat at most, the
 * newest news for a chat replacing older news, and a "waiting for you"
 * dropped once its chat no longer waits.
 */
export const queueRunBanners = ({
  next,
  previous,
  queue,
}: {
  readonly next: readonly ActiveChatRun[];
  readonly previous: readonly ActiveChatRun[] | undefined;
  readonly queue: readonly RunBanner[];
}): RunBanner[] => {
  const after = runsByThread(next);
  const arrived = runBanners({ next, previous });
  const replaced = new Set(arrived.map(({ threadId }) => threadId));
  const current = queue.filter(
    (banner) =>
      !replaced.has(banner.threadId) &&
      (banner.type !== RUN_BANNER_TYPE.needsYou ||
        pendingWaitId(after.get(banner.threadId)) === banner.waitId),
  );
  return [...current, ...arrived];
};
