import { describe, expect, test } from "bun:test";

import type { ChatThreadAuthorship } from "@stll/api-contract/chat-thread-shares";

import {
  messageAuthors,
  withOlderAuthors,
} from "@/features/chat/thread-shares/thread-authorship.logic";

const OWNER = {
  type: "member",
  id: "00000000-0000-7000-8000-0000000000b1",
  name: "Klára Dvořáková",
  image: null,
} as const;
const FORMER_COLLEAGUE = {
  type: "former_member",
  id: "00000000-0000-7000-8000-0000000000b9",
} as const;

describe("message authors", () => {
  test("a private thread names no one for any message", () => {
    const authorOf = messageAuthors({ type: "private" });
    expect(["message-1", "message-2"].map(authorOf)).toEqual([null, null]);
  });

  test("a shared thread names each message's author as the page gives it", () => {
    const authorship: ChatThreadAuthorship = {
      type: "shared",
      owner: OWNER,
      authors: [
        { messageId: "message-1", author: OWNER },
        { messageId: "message-2", author: FORMER_COLLEAGUE },
      ],
    };
    const authorOf = messageAuthors(authorship);
    expect(authorOf("message-1")).toEqual(OWNER);
    expect(authorOf("message-2")).toEqual(FORMER_COLLEAGUE);
  });

  test("a message the page does not hold yet names no one", () => {
    const authorOf = messageAuthors({
      type: "shared",
      owner: OWNER,
      authors: [],
    });
    expect(authorOf("streaming-answer")).toBeNull();
  });
});

describe("older pages", () => {
  test("an older page's authors join the newest page's, so its messages stay named", () => {
    const newest: ChatThreadAuthorship = {
      type: "shared",
      owner: OWNER,
      authors: [{ messageId: "message-9", author: OWNER }],
    };
    const authorOf = messageAuthors(
      withOlderAuthors(newest, [
        { messageId: "message-1", author: FORMER_COLLEAGUE },
      ]),
    );
    expect(authorOf("message-1")).toEqual(FORMER_COLLEAGUE);
    expect(authorOf("message-9")).toEqual(OWNER);
  });

  test("a private thread stays private whatever was loaded", () => {
    expect(withOlderAuthors({ type: "private" }, [])).toEqual({
      type: "private",
    });
  });
});
