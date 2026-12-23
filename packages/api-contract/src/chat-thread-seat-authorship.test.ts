import { describe, expect, test } from "bun:test";

import {
  isThreadShared,
  messageAuthors,
  threadAuthorshipOf,
} from "./chat-thread-seat";
import type { ChatThreadAuthorship } from "./chat-thread-shares";

const OWNER = {
  type: "member",
  id: "00000000-0000-7000-8000-0000000000b1",
  name: "Radka Pešlová",
  image: null,
} as const;
const FORMER_COLLEAGUE = {
  type: "former_member",
  id: "00000000-0000-7000-8000-0000000000b9",
} as const;

describe("message authors", () => {
  test("a private thread names no one for any message", () => {
    const authorOf = messageAuthors({ type: "owner" });
    expect(
      ["message-1", "message-2"].map((id) => authorOf({ id, role: "user" })),
    ).toEqual([null, null]);
  });

  test("a shared thread names each message's author as the page gives it", () => {
    const authorship: ChatThreadAuthorship = {
      type: "members",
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
      { type: "members", owner: OWNER, authors: [] },
      FORMER_COLLEAGUE,
    );
    expect(authorOf({ id: "streaming-answer", role: "assistant" })).toBeNull();
  });

  test("the member's own message on its way names them at once", () => {
    // Only the member's own send puts an unsaved message of theirs on the
    // page, so a message the page does not name yet is theirs.
    const authorOf = messageAuthors(
      { type: "members", owner: OWNER, authors: [] },
      OWNER,
    );
    expect(authorOf({ id: "optimistic-question", role: "user" })).toEqual(
      OWNER,
    );
  });
});

describe("the loaded pages together", () => {
  const byMembers: ChatThreadAuthorship = {
    type: "members",
    owner: OWNER,
    authors: [
      {
        messageId: "message-1",
        author: FORMER_COLLEAGUE,
        edit: null,
        rewrite: null,
      },
      { messageId: "message-2", author: OWNER, edit: null, rewrite: null },
    ],
  };
  const membersPage = {
    authorship: byMembers,
    messageIds: ["message-1", "message-2"],
  };
  const ownersPage = {
    authorship: { type: "owner" as const },
    messageIds: ["message-8", "message-9"],
  };

  test("one page members wrote keeps its names, whichever page it is", () => {
    for (const pages of [
      [membersPage, ownersPage],
      [ownersPage, membersPage],
    ]) {
      const authorOf = messageAuthors(threadAuthorshipOf(pages));
      expect(authorOf({ id: "message-1", role: "user" })).toEqual(
        FORMER_COLLEAGUE,
      );
      expect(authorOf({ id: "message-2", role: "assistant" })).toEqual(OWNER);
      // The owner's own page names no one by itself.
      expect(authorOf({ id: "message-8", role: "user" })).toEqual(OWNER);
      expect(authorOf({ id: "message-9", role: "assistant" })).toEqual(OWNER);
    }
  });

  test("pages the owner alone wrote name no one", () => {
    expect(threadAuthorshipOf([ownersPage, ownersPage])).toEqual({
      type: "owner",
    });
    expect(threadAuthorshipOf([])).toEqual({ type: "owner" });
  });
});

describe("whether a thread is shared now", () => {
  test("its access says so, whoever wrote its pages", () => {
    expect(isThreadShared({ type: "owner", sharing: "private" })).toBe(false);
    expect(isThreadShared({ type: "owner", sharing: "shared" })).toBe(true);
    expect(
      isThreadShared({
        type: "participant",
        role: "view",
        owner: OWNER,
        via: "member",
      }),
    ).toBe(true);
  });
});
