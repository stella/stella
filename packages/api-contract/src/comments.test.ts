import { describe, expect, test } from "bun:test";

import {
  commentContent,
  commentParts,
  sharedByComment,
  threadCommentsByMessage,
} from "./comments";
import type { CommentPart } from "./comments";

const person = (userId: string, name: string): CommentPart => ({
  type: "person",
  userId,
  name,
});
const text = (words: string): CommentPart => ({ type: "text", text: words });

test("a stored comment reads back as the parts it was written in", () => {
  for (const parts of [
    [text("No one here.")],
    [person("a", "Žofie Nováková")],
    [
      text("Ask "),
      person("a", "Eva"),
      person("b", "Eva"),
      text("\nor 😀 "),
      person("a", "Eva"),
    ],
  ]) {
    expect(commentParts(commentContent(parts))).toMatchObject(parts);
  }
});

test("blank space around a comment is left out and its mentions still cover the names", () => {
  const { body, mentions } = commentContent([
    text(" \n "),
    person("a", "Eva"),
    text(" agreed \n"),
  ]);
  expect(body).toBe("@Eva agreed");
  expect(mentions.map(({ end, start }) => body.slice(start, end))).toEqual([
    "@Eva",
  ]);
});

test("a name stored with a space at its end keeps its mention inside the comment", () => {
  const { body, mentions } = commentContent([
    text("Ask "),
    person("a", "Eva "),
  ]);
  expect(body).toBe("Ask @Eva");
  expect(mentions).toEqual([{ userId: "a", start: 4, end: 8 }]);
});

describe("comments in a chat", () => {
  const NAMED = {
    body: "@Eva Nova and @Jan Novy, @Eva Nova",
    mentions: [
      { userId: "eva", start: 0, end: 9 },
      { userId: "jan", start: 14, end: 23 },
      { userId: "eva", start: 25, end: 34 },
    ],
  };

  test("sending shares the chat with those named who cannot open it, each once", () => {
    expect(sharedByComment(NAMED, new Set(["jan"]))).toEqual({
      names: ["Eva Nova"],
      userIds: ["eva"],
    });
    expect(sharedByComment(NAMED, new Set(["eva", "jan"])).userIds).toEqual([]);
  });

  test("each message gets its own comments, in the order written", () => {
    const comments = [
      { id: "1", messageId: "a" },
      { id: "2", messageId: "b" },
      { id: "3", messageId: "a" },
      { id: "4", messageId: null },
    ];
    const ids = [...threadCommentsByMessage(comments)].map(([on, said]) => [
      on,
      said.map(({ id }) => id),
    ]);
    expect(ids).toEqual([
      ["a", ["1", "3"]],
      ["b", ["2"]],
    ]);
  });
});
