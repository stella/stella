import { Result } from "better-result";
import { expect, test } from "bun:test";

import { ApiRequestError } from "./api-request";
import {
  createEditCheckpointQueue,
  runEditCheckpoint,
} from "./edit-checkpoint-queue";
import type { EditDraft } from "./edit-checkpoint-queue";
import type { EditSession } from "./edit-session";

const OLDER = new Uint8Array([1]);
const NEWER = new Uint8Array([2]);
const UNCERTAIN: EditSession = {
  sessionId: "session-1",
  sessionToken: "first",
  fileName: "Retainer.docx",
  draft: "uncertain",
};

/** A draft whose last save was never answered, and a server that rotates. */
const unansweredDraft = () => {
  const draft: EditDraft = {
    session: { current: UNCERTAIN },
    unanswered: { current: OLDER },
  };
  const sent: Uint8Array[] = [];
  const online = { current: true };
  const firstReply = Promise.withResolvers<undefined>();
  const checkpoint = async (bytes: Uint8Array | null) =>
    (
      await runEditCheckpoint({
        draft,
        bytes,
        alive: () => true,
        send: async (session, upload) => {
          sent.push(upload);
          await firstReply.promise;
          return online.current
            ? Result.ok({
                ...session,
                sessionToken: `after-${sent.length}`,
                draft: "stored" as const,
              })
            : Result.err(
                new ApiRequestError({ message: "offline", status: undefined }),
              );
        },
      })
    )?.outcome ?? "failed";
  return {
    draft,
    sent,
    online,
    answer: () => firstReply.resolve(undefined),
    checkpoint,
    queue: createEditCheckpointQueue(draft),
  };
};

test("a settlement queued behind a save that already settled leaves the draft stored", async () => {
  const { draft, sent, answer, checkpoint, queue } = unansweredDraft();
  const saved = queue.save(NEWER, checkpoint);
  const settled = queue.settle(checkpoint);
  answer();
  expect(await saved).toBe("stored");
  expect(await settled).toBe("stored");
  expect(sent).toEqual([OLDER, NEWER]);
  expect(draft.unanswered.current).toBeNull();
  // Done publishes only a stored draft.
  expect(draft.session.current).toMatchObject({
    draft: "stored",
    sessionToken: "after-2",
  });
});

test("a settlement sends the unanswered save again, until it is answered", async () => {
  const { draft, sent, online, answer, checkpoint, queue } = unansweredDraft();
  answer();
  online.current = false;
  expect(await queue.settle(checkpoint)).toBe("failed");
  expect(draft.unanswered.current).toBe(OLDER);
  online.current = true;
  expect(await queue.settle(checkpoint)).toBe("stored");
  expect(sent).toEqual([OLDER, OLDER]);
  expect(draft.session.current).toMatchObject({ draft: "stored" });
});
