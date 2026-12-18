import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { createChatPastedTextPart } from "@stll/api-contract/chat-pasted-text";

import {
  urlsOfMessage,
  urlsOfSendersLatestMessage,
} from "@/api/handlers/chat/latest-user-urls";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";

const SENDER = "user-sender";
const OTHER_MEMBER = "user-other-member";
const EARLIER_ID = toSafeId<"chatMessage">(
  "01900000-0000-7000-8000-000000000001",
);
const ANSWER_ID = toSafeId<"chatMessage">(
  "01900000-0000-7000-8000-000000000002",
);
const LATEST_ID = toSafeId<"chatMessage">(
  "01900000-0000-7000-8000-000000000003",
);
const LATEST_URL = "https://rejstrikove-zapisy.invalid/zapis/42";

const thread = [
  {
    id: EARLIER_ID,
    role: "user",
    parts: [{ type: "text", content: "https://starsi-zprava.invalid/a" }],
  },
  {
    id: ANSWER_ID,
    role: "assistant",
    parts: [{ type: "text", content: "https://odpoved.invalid/b" }],
  },
  {
    id: LATEST_ID,
    role: "user",
    parts: [{ type: "text", content: `Shrň ${LATEST_URL}` }],
  },
] satisfies Parameters<typeof urlsOfSendersLatestMessage>[0]["messages"];

const authors =
  (byId: Partial<Record<SafeId<"chatMessage">, string>>) =>
  async (id: SafeId<"chatMessage">) =>
    Result.ok(byId[id] ?? null);

describe("urls of a message", () => {
  test("reads bare URLs and links, not code, mail addresses or pasted text", () => {
    expect(
      urlsOfMessage({
        parts: [
          {
            type: "text",
            content:
              "Shrň https://rejstrikove-zapisy.invalid/zapis/42, a také [tento nález](https://nalezy.invalid/pl-us-7-25). Ne mailto:podatelna@soud.invalid ani `https://kod.invalid/x`.",
          },
          createChatPastedTextPart("Viz https://vlozeny-dokument.invalid/x"),
        ],
      }),
    ).toEqual([
      "https://rejstrikove-zapisy.invalid/zapis/42",
      "https://nalezy.invalid/pl-us-7-25",
    ]);
  });
});

describe("urls of the sender's latest message", () => {
  test("a message this send writes is the sender's", async () => {
    const result = await urlsOfSendersLatestMessage({
      messages: thread,
      persistencePlan: { type: "insert", message: { id: LATEST_ID } },
      senderUserId: SENDER,
      readAuthor: authors({}),
    });
    expect(result.unwrap()).toEqual([LATEST_URL]);
  });

  test("a stored latest message counts only when the sender wrote it", async () => {
    const own = await urlsOfSendersLatestMessage({
      messages: thread,
      persistencePlan: { type: "none" },
      senderUserId: SENDER,
      readAuthor: authors({ [LATEST_ID]: SENDER }),
    });
    expect(own.unwrap()).toEqual([LATEST_URL]);

    const otherMembers = await urlsOfSendersLatestMessage({
      messages: thread,
      persistencePlan: { type: "update" },
      senderUserId: SENDER,
      readAuthor: authors({ [LATEST_ID]: OTHER_MEMBER, [EARLIER_ID]: SENDER }),
    });
    expect(otherMembers.unwrap()).toEqual([]);
  });

  test("a new message other than the latest user message proves nothing", async () => {
    const result = await urlsOfSendersLatestMessage({
      messages: thread,
      persistencePlan: { type: "insert", message: { id: ANSWER_ID } },
      senderUserId: SENDER,
      readAuthor: authors({ [LATEST_ID]: OTHER_MEMBER }),
    });
    expect(result.unwrap()).toEqual([]);
  });
});
