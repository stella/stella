import { describe, expect, test } from "bun:test";

import { peopleNamedIn, placeOfComment } from "./document-comment";

describe("the people a sent comment names", () => {
  const eva = { userId: "eva", start: 4, end: 13 };
  const draft = { body: "Ask @Eva Nová ", mentions: [eva] };

  test("come from the draft that was sent, by the words the file holds", () => {
    expect(peopleNamedIn([draft], "Ask @Eva Nová")).toEqual([
      { userId: "eva", label: "@Eva Nová" },
    ]);
  });

  test("another open composer's draft names nobody in it", () => {
    const other = { body: "Unrelated", mentions: [] };
    expect(peopleNamedIn([draft, other], "Unrelated")).toEqual([]);
    expect(peopleNamedIn([other, draft], "Ask @Eva Nová")).toHaveLength(1);
  });
});

describe("where a document shows a comment", () => {
  const document = {
    comments: [
      { id: 1, content: [{ paraId: "11111111" }] },
      { id: 2, parentId: 1, content: [{ paraId: "22222222" }] },
      { id: 3, content: [{ paraId: "33333333" }] },
    ],
    anchors: [
      { commentId: 1, blockId: "block", quote: "the deposit" },
      { commentId: 3, blockId: null, quote: "" },
    ],
  };
  const text = {
    type: "text",
    blockId: "block",
    quote: "the deposit",
  } as const;

  test("a reply is shown where its thread stands", () => {
    expect(placeOfComment(document, "11111111")).toEqual(text);
    expect(placeOfComment(document, "22222222")).toEqual(text);
  });

  test("a comment without its text and one no longer there are told apart", () => {
    expect(placeOfComment(document, "33333333")).toEqual({
      type: "unanchored",
    });
    expect(placeOfComment(document, "44444444")).toEqual({ type: "gone" });
  });
});
