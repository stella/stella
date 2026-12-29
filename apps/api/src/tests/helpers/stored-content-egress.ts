import { Result } from "better-result";

import type { WithThreadStoredContentEgress } from "@/api/lib/chat/thread-stored-content-egress";
import type { ChatStoredContentEgressHold } from "@/api/lib/db/aggregate-lock";

/** A held fence nobody else waits for: the provider call runs to its end. */
export const unwaitedEgressHold: ChatStoredContentEgressHold = {
  giveWay: async (call) => ({
    status: "settled",
    value: await call(new AbortController().signal),
  }),
};

/** The fence without its dedicated connection, free at once. */
export const withFreeStoredContentEgress: WithThreadStoredContentEgress =
  async ({ work }) => Result.ok(await work(unwaitedEgressHold));
