import { describe, expect, test } from "bun:test";

import {
  commentContent,
  commentParts,
  sharedByComment,
  threadCommentPlaces,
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

test("mentions read in body order without changing their stored order", () => {
  const parts = [person("a", "Eva"), text(" and "), person("b", "Sam")];
  const { body, mentions } = commentContent(parts);
  const stored = Object.freeze(mentions.toReversed());
  expect(commentParts({ body, mentions: stored })).toMatchObject(parts);
  expect(stored.map(({ userId }) => userId)).toEqual(["b", "a"]);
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

  const placed = (hasOlder: boolean) => {
    const { afterMessage, atEnd, onMessage } = threadCommentPlaces(
      [
        { id: "1", messageId: "a", afterMessageId: null },
        { id: "2", messageId: "b", afterMessageId: null },
        { id: "3", messageId: "a", afterMessageId: null },
        { id: "4", messageId: null, afterMessageId: "a" },
        { id: "5", messageId: null, afterMessageId: "above" },
        { id: "6", messageId: null, afterMessageId: null },
        { id: "7", messageId: null, afterMessageId: "a" },
      ],
      { hasOlder, messageIds: ["a", "b"] },
    );
    const ids = (places: typeof onMessage) =>
      [...places].map(([at, said]) => [at, said.map(({ id }) => id)]);
    return {
      afterMessage: ids(afterMessage),
      atEnd: atEnd.map(({ id }) => id),
      onMessage: ids(onMessage),
    };
  };

  test("each message gets its own comments, in the order written", () => {
    expect(placed(false).onMessage).toEqual([
      ["a", ["1", "3"]],
      ["b", ["2"]],
    ]);
  });

  test("a comment whose message was replaced stands where the chat was cut, and at the end only when that is not in it", () => {
    expect(placed(false)).toMatchObject({
      afterMessage: [["a", ["4", "7"]]],
      atEnd: ["5", "6"],
    });
    // The page further up may still bring its place.
    expect(placed(true).atEnd).toEqual(["6"]);
  });
});
