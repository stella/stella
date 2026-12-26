import { describe, expect, test } from "bun:test";

import {
  documentAuthorName,
  placeOfComment,
  takePeopleNamed,
  writesLabel,
} from "./document-comment";

describe("the people a sent comment names", () => {
  const eva = { userId: "eva", start: 4, end: 13 };
  const draft = { body: "Ask @Eva Nová ", mentions: [eva] };

  test("come from the draft that was sent, which goes with its comment", () => {
    const other = { body: "Unrelated", mentions: [] };
    const drafts = new Map([
      ["comment", draft],
      ["reply", other],
    ]);
    expect(takePeopleNamed(drafts, "Unrelated")).toEqual([]);
    expect(takePeopleNamed(drafts, "Ask @Eva Nová")).toEqual(["eva"]);
    // The same words typed later name nobody.
    expect(takePeopleNamed(drafts, "Ask @Eva Nová")).toEqual([]);
  });
});

test("a comment writes a name only as a whole", () => {
  expect(writesLabel("Ask @Eva Nová, please", "@Eva Nová")).toBe(true);
  expect(writesLabel("Ask @Eva Nováková", "@Eva Nová")).toBe(false);
  expect(writesLabel("@Evan and @Eva", "@Eva")).toBe(true);
  expect(writesLabel("Ask Eva Nová", "@Eva Nová")).toBe(false);
});

test("comments carry the author name a person chose, else the account's", () => {
  expect(
    documentAuthorName({
      name: "Account Name",
      preferredName: " Word Author ",
    }),
  ).toBe("Word Author");
  expect(documentAuthorName({ name: "Account Name", preferredName: "" })).toBe(
    "Account Name",
  );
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
