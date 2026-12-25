import { expect, test } from "bun:test";

import {
  CHAT_CLOUD_RUN_TARGET,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";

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
    expect(await messageTarget(place, never)).toEqual(target);
    expect(
      await messageTarget(
        { type: "reading", start: Promise.resolve(place) },
        never,
      ),
    ).toEqual(target);
  }
});

test("a message to a thread with a place of its own names none", async () => {
  expect(
    await messageTarget({ type: "read", runTarget: CODEX, source: "chat" }),
  ).toBeUndefined();
});

test("a start that is not read in time holds no message back", async () => {
  const start = Promise.withResolvers<ReadChatPlace | null>().promise;
  expect(
    await messageTarget(
      { type: "reading", start },
      async () => await Promise.resolve(null),
    ),
  ).toBeUndefined();
  expect(
    await messageTarget(
      { type: "reading", start: Promise.resolve(null) },
      never,
    ),
  ).toBeUndefined();
});
