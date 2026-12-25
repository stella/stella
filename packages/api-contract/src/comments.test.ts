import { expect, test } from "bun:test";

import { commentContent, commentParts } from "./comments";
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
