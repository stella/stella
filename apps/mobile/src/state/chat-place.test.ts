import { Result } from "better-result";
import { expect, test } from "bun:test";

import {
  CHAT_CLOUD_RUN_TARGET,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";

import { ApiRequestError } from "./api-request";
import { sendRefusal } from "./chat-attachments";
import type { RequestFailure } from "./chat-commands";
import { createChatDrafts } from "./chat-drafts";
import {
  type ChatPlace,
  isShownStale,
  type MessagePlace,
  type ReadChatPlace,
  sendToPlace,
} from "./chat-place";
import { DRAFT_TAKEN } from "./composer-drafts";
import type { DraftContent } from "./draft-content";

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

type SendingOptions = {
  leaves?: AbortController;
  onLeft?: () => void;
  wait?: () => Promise<null>;
};

/** What a message to `place` was sent naming, and what else was heard. */
const sendingTo = async (
  place: ChatPlace,
  {
    leaves = new AbortController(),
    onLeft = () => undefined,
    wait = never,
  }: SendingOptions = {},
) => {
  const sent: MessagePlace[] = [];
  let unread = 0;
  const result = await sendToPlace<null, RequestFailure>(
    {
      onLeft,
      onUnread: () => {
        unread += 1;
      },
      place,
      signal: leaves.signal,
      wait,
    },
    async (named) => {
      sent.push(named);
      return await Promise.resolve(Result.ok(null));
    },
  );
  return { result, sent, unread };
};

test("a first message names the place its thread shows, the cloud included", async () => {
  const named: MessagePlace[] = [
    { runTarget: CODEX, shownPlace: { kind: "local", harness: "codex" } },
    { runTarget: CHAT_CLOUD_RUN_TARGET, shownPlace: { kind: "cloud" } },
  ];
  for (const message of named) {
    const place = available(message.runTarget ?? CHAT_CLOUD_RUN_TARGET);
    const reading = { type: "reading", start: Promise.resolve(place) } as const;
    for (const shown of [place, reading]) {
      expect((await sendingTo(shown)).sent).toEqual([message]);
    }
  }
});

test("a message to a thread with a place of its own says which was shown, and moves nothing", async () => {
  const { sent } = await sendingTo({
    type: "read",
    runTarget: CODEX,
    source: "chat",
  });
  expect(sent).toEqual([
    { runTarget: undefined, shownPlace: { kind: "local", harness: "codex" } },
  ]);
});

test("a message to a server that takes no place names none, and is not held", async () => {
  const { sent, unread } = await sendingTo({
    type: "read",
    runTarget: CODEX,
    source: "not_taken",
  });
  expect(sent).toEqual([{ runTarget: undefined, shownPlace: undefined }]);
  expect(unread).toBe(0);
});

test("a message whose place is not read, in time or at all, is not sent", async () => {
  const late = await sendingTo(
    {
      type: "reading",
      start: Promise.withResolvers<ReadChatPlace | null>().promise,
    },
    { wait: async () => await Promise.resolve(null) },
  );
  const failed = await sendingTo({
    type: "reading",
    start: Promise.resolve(null),
  });
  const unknown = await sendingTo({ type: "unread" });
  for (const { result, sent, unread } of [late, failed, unknown]) {
    if (result.isOk()) {
      throw new TypeError("The message named a place nobody was shown");
    }
    expect(sent).toEqual([]);
    expect(unread).toBe(1);
    // What hands the draft back to the box, with the notice that it failed.
    expect(sendRefusal(result.error, false)).toBe("failed");
  }
});

test("leaving while the place is read sends nothing, and the text is there on return", async () => {
  const session = {
    serverUrl: "https://stella.example.com",
    userId: "person",
    signInId: "grant",
  };
  const files = new Map<string, DraftContent>();
  const drafts = createChatDrafts({
    read: async ({ slot }) => files.get(slot) ?? "",
    write: async ({ slot }, content) => {
      files.set(slot, content);
    },
    forget: async () => undefined,
  });
  const visit = async () => {
    const editor = drafts.open({
      session,
      matterId: undefined,
      threadId: "thread",
      fresh: true,
    });
    const close = editor.subscribe(() => undefined);
    await drafts.settled();
    const box = editor.snapshot()?.drafts;
    if (box === undefined) {
      throw new TypeError("The box has no draft");
    }
    return { box, close };
  };

  const { box, close } = await visit();
  box.setText("Review the lease");
  const start = Promise.withResolvers<ReadChatPlace | null>();
  const leaves = new AbortController();
  let sending: ReturnType<typeof sendingTo> | undefined;
  box.submit(
    box.read().active,
    (_draft, onRefused) => {
      sending = sendingTo(
        { type: "reading", start: start.promise },
        {
          leaves,
          onLeft: () => {
            onRefused("failed");
          },
        },
      );
      return DRAFT_TAKEN;
    },
    "as-thread",
  );
  await drafts.settled();

  leaves.abort();
  close();
  // The start arrives all the same, after the member left.
  start.resolve(available(CODEX));
  expect((await sending)?.sent).toEqual([]);
  await drafts.settled();

  const { box: later } = await visit();
  const { active, pending } = later.read();
  expect([active, ...pending].map(({ text }) => text)).toContain(
    "Review the lease",
  );
});

test("only a chat that changed since it was shown is shown again", () => {
  const refused = (code: string | undefined): RequestFailure => ({
    error: new ApiRequestError({ message: "Refused", status: 409, code }),
    undelivered: "not_sent",
  });
  expect(isShownStale(refused("chat_history_changed"))).toBe(true);
  expect(isShownStale(refused(undefined))).toBe(false);
});
