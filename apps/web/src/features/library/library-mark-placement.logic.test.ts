import { expect, test } from "bun:test";

import type { Block } from "@stll/legal-ast/document-ast";

import { toSafeId } from "@/lib/safe-id";

import { placeLibraryMarks } from "./library-mark-placement.logic";

type LibraryMark = Parameters<typeof placeLibraryMarks>[0][number];

const TEXT = "Nájemce platí nájem.";
const block: Block = {
  type: "paragraph",
  id: "b-1",
  anchorId: "b-1",
  plainText: TEXT,
  inlines: [{ type: "text", text: TEXT }],
};

const markOf = (
  id: string,
  placement: LibraryMark["placement"],
  quote = "Nájemce",
): LibraryMark => ({
  id: toSafeId<"legalReaderAnnotation">(id),
  groupId: null,
  kind: "highlight",
  color: "yellow",
  style: "highlight",
  visibility: "private",
  body: null,
  quote,
  quotePrefix: "",
  quoteSuffix: "",
  blockAnchorId: "b-1",
  startOffset: 0,
  endOffset: quote.length,
  mine: true,
  authorId: "user-1",
  authorName: "Jana Vzorná",
  authorImage: null,
  createdAt: "2026-03-16T08:30:00.000Z",
  updatedAt: "2026-03-16T08:30:00.000Z",
  placement,
});

const MARKS = [
  markOf("placed", { status: "placed" }),
  // Its stored position holds the same words by chance.
  markOf("unplaced", { status: "unplaced", reason: "quote_ambiguous" }),
  markOf("gone", { status: "placed" }, "Pronajímatel"),
];

test("every mark of a section is either drawn or listed", () => {
  const { orphaned, placed } = placeLibraryMarks(MARKS, [block]);
  expect(placed.map(({ id }) => String(id))).toEqual(["placed"]);
  expect(
    orphaned.map(({ annotation: { id }, reason }) => [String(id), reason]),
  ).toEqual([
    ["unplaced", "quote_ambiguous"],
    ["gone", "quote_not_found"],
  ]);
});

test("a section without text lists its marks, an unread one none", () => {
  expect(placeLibraryMarks(MARKS, []).orphaned).toHaveLength(MARKS.length);
  expect(placeLibraryMarks(MARKS, null)).toEqual({ orphaned: [], placed: [] });
});

test("a short mark the server placed is drawn where only its spacing changed", () => {
  const mark = markOf("spaced", { status: "placed" }, "Nájemce\u00a0platí");
  const { orphaned, placed } = placeLibraryMarks([mark], [block]);
  expect(orphaned).toEqual([]);
  expect(placed).toMatchObject([{ blockAnchorId: "b-1", startOffset: 0 }]);
});
