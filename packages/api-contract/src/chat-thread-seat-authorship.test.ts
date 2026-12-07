import { describe, expect, test } from "bun:test";

import { messageAuthors, withOlderAuthors } from "./chat-thread-seat";
import type { ChatThreadAuthorship } from "./chat-thread-shares";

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
    expect(
      ["message-1", "message-2"].map((id) => authorOf({ id, role: "user" })),
    ).toEqual([null, null]);
  });

  test("a shared thread names each message's author as the page gives it", () => {
    const authorship: ChatThreadAuthorship = {
      type: "shared",
      owner: OWNER,
      authors: [
        { messageId: "message-1", author: OWNER, edit: null, rewrite: null },
        {
          messageId: "message-2",
          author: FORMER_COLLEAGUE,
          edit: null,
          rewrite: null,
        },
      ],
    };
    const authorOf = messageAuthors(authorship);
    expect(authorOf({ id: "message-1", role: "user" })).toEqual(OWNER);
    expect(authorOf({ id: "message-2", role: "assistant" })).toEqual(
      FORMER_COLLEAGUE,
    );
  });

  test("an answer the page does not hold yet names no one", () => {
    const authorOf = messageAuthors(
      { type: "shared", owner: OWNER, authors: [] },
      FORMER_COLLEAGUE,
    );
    expect(authorOf({ id: "streaming-answer", role: "assistant" })).toBeNull();
  });

  test("the member's own message on its way names them at once", () => {
    // Only the member's own send puts an unsaved message of theirs on the
    // page, so a message the page does not name yet is theirs.
    const authorOf = messageAuthors(
      { type: "shared", owner: OWNER, authors: [] },
      OWNER,
    );
    expect(authorOf({ id: "optimistic-question", role: "user" })).toEqual(
      OWNER,
    );
  });
});

describe("older pages", () => {
  test("an older page's authors join the newest page's, so its messages stay named", () => {
    const newest: ChatThreadAuthorship = {
      type: "shared",
      owner: OWNER,
      authors: [
        { messageId: "message-9", author: OWNER, edit: null, rewrite: null },
      ],
    };
    const authorOf = messageAuthors(
      withOlderAuthors(newest, [
        {
          messageId: "message-1",
          author: FORMER_COLLEAGUE,
          edit: null,
          rewrite: null,
        },
      ]),
    );
    expect(authorOf({ id: "message-1", role: "user" })).toEqual(
      FORMER_COLLEAGUE,
    );
    expect(authorOf({ id: "message-9", role: "assistant" })).toEqual(OWNER);
  });

  test("a private thread stays private whatever was loaded", () => {
    expect(withOlderAuthors({ type: "private" }, [])).toEqual({
      type: "private",
    });
  });
});
