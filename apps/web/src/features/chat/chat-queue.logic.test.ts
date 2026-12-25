import { describe, expect, test } from "bun:test";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { isChatPastedTextPart } from "@stll/api-contract/chat";
import { createChatPastedTextPart } from "@stll/api-contract/chat-pasted-text";
import {
  CHAT_QUEUE_HOLD_REASONS,
  CHAT_QUEUE_PREVIEW_MAX_CHARS,
  CHAT_QUEUE_SEND_REFUSAL,
  CHAT_SEND_QUEUES_INSTEAD_CODE,
} from "@stll/api-contract/chat-queue";
import {
  CHAT_SEND_WAIT,
  CHAT_TURN_STEERING,
  type ChatThreadSendState,
} from "@stll/api-contract/chat-send-intent";
import { DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH } from "@stll/api-contract/desktop-runner";
import { USER_FILE_URL_PREFIX } from "@stll/api-contract/user-file-url";

import type { ChatQueue, ChatQueueItem } from "@/features/chat/chat-queue";
import {
  CHAT_QUEUE_HOLD_NOTICE_KEYS,
  chatQueueHoldNoticeKey,
  composerDraftOfParts,
  isQueueInsteadRefusal,
  queuedMessageNoticeKey,
  queuedSendNow,
  queuedSteerOf,
  queueMoveTarget,
  snapshotChatRequestOptions,
  steerableMessageText,
  withQueuedMessageMoved,
  withQueuedMessageRemoved,
} from "@/features/chat/chat-queue.logic";
import { APIError } from "@/lib/errors/api";
import { toSafeId } from "@/lib/safe-id";

const item = (
  id: string,
  overrides: Partial<ChatQueueItem> = {},
): ChatQueueItem => ({
  attachmentCount: 0,
  createdAt: "2026-11-15T10:00:00.000Z",
  id: toSafeId<"chatMessage">(id),
  position: 1,
  preview: `Message ${id}`,
  refusalCode: null,
  revision: 0,
  runTarget: null,
  senderUserId: "user-sender",
  sendMode: CHAT_SEND_MODE.rawOverride,
  ...overrides,
});

const queueOf = (...ids: string[]): ChatQueue => ({
  hold: null,
  items: ids.map((id, index) => item(id, { position: index + 1 })),
});

const STATES = {
  idle: { type: "idle" },
  workingSteerable: {
    type: "working",
    steering: CHAT_TURN_STEERING.steerable,
  },
  workingNotSteerable: {
    type: "working",
    steering: CHAT_TURN_STEERING.notSteerable,
  },
  waitingSteerable: {
    type: "waiting_on_member",
    steering: CHAT_TURN_STEERING.steerable,
    wait: CHAT_SEND_WAIT.approval,
  },
  waitingNotSteerable: {
    type: "waiting_on_member",
    steering: CHAT_TURN_STEERING.notSteerable,
    wait: CHAT_SEND_WAIT.approval,
  },
} as const satisfies Record<string, ChatThreadSendState>;

describe("the queue line", () => {
  test("names every reason the server holds a queue for", () => {
    expect(Object.keys(CHAT_QUEUE_HOLD_NOTICE_KEYS).toSorted()).toEqual(
      [...CHAT_QUEUE_HOLD_REASONS].toSorted(),
    );
  });
});

describe("Send now on a queued message", () => {
  test("never ends what a turn waits on without the member's confirmation", () => {
    for (const state of [STATES.waitingSteerable, STATES.waitingNotSteerable]) {
      expect(queuedSendNow(state, item("a"))).toEqual({ type: "replace" });
    }
  });

  test("hands a turn that takes messages mid-turn a message of raw text, however long its preview", () => {
    for (const queued of [
      item("a"),
      // The preview is cut at its limit; the turn is handed the message read
      // whole (`queuedSteerOf`).
      item("long", { preview: "x".repeat(CHAT_QUEUE_PREVIEW_MAX_CHARS) }),
    ]) {
      expect(queuedSendNow(STATES.workingSteerable, queued)).toEqual({
        type: "steer",
      });
    }
  });

  test("sends a message the turn cannot take as the next one, stopping the turn", () => {
    const notSteerable = [
      item("files", { attachmentCount: 1 }),
      item("anonymized", { sendMode: CHAT_SEND_MODE.anonymized }),
      item("empty", { preview: "  " }),
    ];
    for (const queued of notSteerable) {
      expect(queuedSendNow(STATES.workingSteerable, queued)).toEqual({
        type: "send",
      });
    }
    expect(queuedSendNow(STATES.workingNotSteerable, item("a"))).toEqual({
      type: "send",
    });
    expect(queuedSendNow(STATES.idle, item("a"))).toEqual({ type: "send" });
  });
});

describe("moving a queued message", () => {
  const ids = ["a", "b", "c"];
  const items = ids.map((id) => item(id));

  test("goes one place up or down, and nowhere past either end", () => {
    expect(queueMoveTarget({ direction: "up", id: "a", items })).toBe(
      undefined,
    );
    expect(queueMoveTarget({ direction: "up", id: "b", items })).toEqual({
      beforeId: "a",
    });
    expect(queueMoveTarget({ direction: "down", id: "a", items })).toEqual({
      beforeId: "c",
    });
    expect(queueMoveTarget({ direction: "down", id: "b", items })).toEqual({
      beforeId: null,
    });
    expect(queueMoveTarget({ direction: "down", id: "c", items })).toBe(
      undefined,
    );
  });

  test("shows the order the server writes, positions 1..n", () => {
    const movedOrder = (id: string, direction: "down" | "up") => {
      const target = queueMoveTarget({ direction, id, items });
      return target === undefined
        ? undefined
        : withQueuedMessageMoved({
            beforeId: target.beforeId,
            id,
            queue: queueOf(...ids),
          }).items.map((queued) => `${queued.id}${String(queued.position)}`);
    };
    expect(movedOrder("b", "up")).toEqual(["b1", "a2", "c3"]);
    expect(movedOrder("c", "up")).toEqual(["a1", "c2", "b3"]);
    expect(movedOrder("a", "down")).toEqual(["b1", "a2", "c3"]);
    expect(movedOrder("b", "down")).toEqual(["a1", "c2", "b3"]);
  });
});

describe("removing a queued message", () => {
  test("keeps the rest in order, and the hold only while something is queued", () => {
    const held: ChatQueue = {
      ...queueOf("a", "b"),
      hold: {
        queuedMessageId: null,
        reason: "member",
        refusalCode: null,
        turnId: null,
      },
    };
    const one = withQueuedMessageRemoved({ id: "a", queue: held });
    expect(
      one.items.map(({ id, position }) => `${id}${String(position)}`),
    ).toEqual(["b1"]);
    expect(one.hold).toEqual(held.hold);
    expect(withQueuedMessageRemoved({ id: "b", queue: one })).toEqual({
      hold: null,
      items: [],
    });
  });
});

describe("what a message brings to the queue", () => {
  test("a queued message read whole goes to a running turn whole, up to what a steer takes", () => {
    const raw = { revision: 0, sendMode: CHAT_SEND_MODE.rawOverride };
    const textOf = (
      parts: readonly unknown[],
      queued: Pick<ChatQueueItem, "revision" | "sendMode"> = raw,
    ) =>
      queuedSteerOf({
        item: queued,
        read: { message: { parts }, revision: 0 },
      })?.text ?? null;
    const long = "Clause ".repeat(CHAT_QUEUE_PREVIEW_MAX_CHARS);
    expect(long.length).toBeGreaterThan(CHAT_QUEUE_PREVIEW_MAX_CHARS);
    expect(textOf([{ type: "text", content: long }])).toBe(long.trim());
    const tooLong = "x".repeat(DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH + 1);
    expect(textOf([{ type: "text", content: tooLong }])).toBeNull();
    expect(
      textOf([
        { type: "text", content: "Go" },
        createChatPastedTextPart("pasted"),
      ]),
    ).toBeNull();
    expect(
      textOf([{ type: "text", content: "Go" }], {
        revision: 0,
        sendMode: CHAT_SEND_MODE.anonymized,
      }),
    ).toBeNull();
    expect(
      textOf([
        { type: "text", content: "Go" },
        {
          type: "file",
          url: "stella-user-file://f",
          mimeType: "application/pdf",
        },
      ]),
    ).toBeNull();
  });

  test("Send now steers only the revision the queue showed; one changed since is sent next", () => {
    const shown = item("a", { revision: 0 });
    const parts = [{ type: "text", content: "Go" }];
    expect(
      queuedSteerOf({ item: shown, read: { message: { parts }, revision: 0 } }),
    ).toEqual({
      revision: 0,
      text: "Go",
    });
    // Switched to anonymized on another device: the read is of the next
    // revision, whose mode the queue's read never showed.
    expect(
      queuedSteerOf({ item: shown, read: { message: { parts }, revision: 1 } }),
    ).toBeNull();
  });

  test("a running turn takes raw text alone", () => {
    const id = toSafeId<"chatMessage">("message");
    expect(
      steerableMessageText({ content: " <p>Go</p> ", id }, undefined),
    ).toBe("<p>Go</p>");
    expect(
      steerableMessageText(
        { content: "<p>Go</p>", id },
        { body: { sendMode: CHAT_SEND_MODE.anonymized } },
      ),
    ).toBeNull();
    expect(
      steerableMessageText(
        {
          content: [
            { type: "text", content: "<p>Go</p>" },
            createChatPastedTextPart("pasted"),
          ],
          id,
        },
        undefined,
      ),
    ).toBeNull();
  });

  test("goes back into the composer as its markup, its pasted texts and its stored files by reference", () => {
    const pasted = createChatPastedTextPart("a long paste");
    // The fixture reaches the split: a pasted text is a text part too.
    expect(isChatPastedTextPart(pasted)).toBe(true);
    expect(pasted.type).toBe("text");
    const storedUrl = `${USER_FILE_URL_PREFIX}00000000-0000-7000-8000-0000000000f1`;
    const draft = composerDraftOfParts([
      { type: "text", content: "<p>One</p>" },
      pasted,
      {
        type: "document",
        source: { type: "url", value: storedUrl, mimeType: "application/pdf" },
        metadata: { filename: "lease.pdf" },
      },
      // Never stored: nothing of it can come back.
      {
        type: "image",
        source: { type: "url", value: "data:image/png;base64,AA" },
      },
    ]);
    expect(draft).toEqual({
      html: "<p>One</p>",
      pastedTexts: ["a long paste"],
      storedFiles: [
        {
          type: "stored_file",
          filename: "lease.pdf",
          id: expect.any(String),
          mimeType: "application/pdf",
          url: storedUrl,
        },
      ],
    });
  });
});

describe("a refused send", () => {
  test("is queued on every code the server refuses a new message with for the queue's sake", () => {
    for (const code of Object.values(CHAT_SEND_QUEUES_INSTEAD_CODE)) {
      const error = new Error("refused", {
        cause: new APIError({ code, message: "Refused", status: 409 }),
      });
      expect(isQueueInsteadRefusal({ error, undelivered: "not_sent" })).toBe(
        true,
      );
      // An earlier attempt of it may be what is ahead in the thread.
      expect(isQueueInsteadRefusal({ error, undelivered: "unknown" })).toBe(
        false,
      );
    }
    expect(
      isQueueInsteadRefusal({
        error: new APIError({
          code: "chat_edit_turn_running",
          message: "No",
          status: 409,
        }),
        undelivered: "not_sent",
      }),
    ).toBe(false);
  });
});

describe("the options a message is queued with", () => {
  test("keep the send mode and edit preferences of the moment it was queued", () => {
    expect(
      snapshotChatRequestOptions({
        docxEditRepresentation: "direct",
        editApplyMode: "auto",
        options: undefined,
        sendMode: CHAT_SEND_MODE.anonymized,
      }),
    ).toEqual({
      body: {
        docxEditRepresentation: "direct",
        editApplyMode: "auto",
        sendMode: CHAT_SEND_MODE.anonymized,
      },
    });
    expect(
      snapshotChatRequestOptions({
        docxEditRepresentation: undefined,
        editApplyMode: undefined,
        options: undefined,
        sendMode: undefined,
      }),
    ).toBeUndefined();
  });
});

describe("what the queue says of messages that do not go", () => {
  const EXPIRED = CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired;
  const expired = item("expired", {
    refusalCode: EXPIRED,
    senderUserId: "user-viewer",
  });
  const waiting = item("waiting");
  const isViewer = (senderUserId: string) => senderUserId === "user-viewer";
  const refusedAs = (refusalCode: string) => ({
    reason: "send-refused" as const,
    turnId: null,
    queuedMessageId: expired.id,
    refusalCode,
  });
  const computerAway = {
    reason: "computer-away" as const,
    turnId: null,
    queuedMessageId: null,
    refusalCode: null,
  };

  test.each([null, computerAway])(
    "names the reason on the expired message alone while others still go (%p)",
    (hold) => {
      const maySend = true;
      expect(queuedMessageNoticeKey({ hold, item: expired, maySend })).toBe(
        "chat.queue.notSentComputerAway",
      );
      expect(
        queuedMessageNoticeKey({ hold, item: waiting, maySend }),
      ).toBeNull();
      // Whoever cannot send it is not told to.
      expect(
        queuedMessageNoticeKey({ hold, item: expired, maySend: false }),
      ).toBe("chat.queue.notSent");
    },
  );

  test("marks every expired message under the queue's own notice", () => {
    const hold = refusedAs(EXPIRED);
    const second = item("second", { refusalCode: EXPIRED });
    for (const marked of [expired, second]) {
      expect(
        queuedMessageNoticeKey({ hold, item: marked, maySend: true }),
      ).toBe("chat.queue.notSent");
    }
  });

  test("marks the message another refusal names", () => {
    const hold = refusedAs("send_refused");
    const refused = { id: expired.id, refusalCode: null };
    expect(queuedMessageNoticeKey({ hold, item: refused, maySend: true })).toBe(
      "chat.queue.notSent",
    );
    expect(
      queuedMessageNoticeKey({ hold, item: waiting, maySend: true }),
    ).toBeNull();
  });

  test("names the member's computer only where an expired message is theirs", () => {
    const hold = refusedAs(EXPIRED);
    expect(
      chatQueueHoldNoticeKey({ hold, items: [expired], maySend: isViewer }),
    ).toBe("chat.queue.heldComputerAwayExpired");
    expect(
      chatQueueHoldNoticeKey({
        hold,
        items: [{ ...expired, senderUserId: "user-sender" }],
        maySend: isViewer,
      }),
    ).toBe("chat.queue.heldByMember");
  });

  test("names the first message only where the refused one is first", () => {
    const hold = refusedAs("unknown_future_code");
    expect(
      chatQueueHoldNoticeKey({
        hold,
        items: [expired, waiting],
        maySend: isViewer,
      }),
    ).toBe("chat.queue.heldSendRefused");
    expect(
      chatQueueHoldNoticeKey({
        hold,
        items: [waiting, expired],
        maySend: isViewer,
      }),
    ).toBe("chat.queue.heldByMember");
  });

  test("names the computer it waits for", () => {
    expect(
      chatQueueHoldNoticeKey({
        hold: computerAway,
        items: [waiting],
        maySend: isViewer,
      }),
    ).toBe("chat.queue.heldComputerAway");
  });
});
