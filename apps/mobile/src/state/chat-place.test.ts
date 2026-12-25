import { expect, test } from "bun:test";

import {
  CHAT_CLOUD_RUN_TARGET,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";

import { sendRefusal } from "./chat-attachments";
import { messageTarget, type ReadChatPlace } from "./chat-place";

const CODEX: ChatRunTarget = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
};
const available = (runTarget: ChatRunTarget): ReadChatPlace => ({
  type: "read",
  runTarget,
  source: "available",
});
const never = async () => await Promise.withResolvers<null>().promise;

test("a first message names the place its thread shows, the cloud included", async () => {
  for (const target of [CODEX, CHAT_CLOUD_RUN_TARGET]) {
    const place = available(target);
    expect((await messageTarget(place, never)).unwrap()).toEqual(target);
    const waited = await messageTarget(
      { type: "reading", start: Promise.resolve(place) },
      never,
    );
    expect(waited.unwrap()).toEqual(target);
  }
});

test("a message to a thread with a place of its own names none", async () => {
  const target = await messageTarget({
    type: "read",
    runTarget: CODEX,
    source: "chat",
  });
  expect(target.unwrap()).toBeUndefined();
});

test("a message whose start is not read, in time or at all, is not sent", async () => {
  const late = await messageTarget(
    {
      type: "reading",
      start: Promise.withResolvers<ReadChatPlace | null>().promise,
    },
    async () => await Promise.resolve(null),
  );
  const failed = await messageTarget(
    { type: "reading", start: Promise.resolve(null) },
    never,
  );
  for (const target of [late, failed]) {
    if (target.isOk()) {
      throw new TypeError("The message named a place nobody was shown");
    }
    // What hands the draft back to the box, with the notice that it failed.
    expect(sendRefusal(target.error, false)).toBe("failed");
  }
});
