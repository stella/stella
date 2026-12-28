import { describe, expect, test } from "bun:test";

import { compareLines, foldUnchangedLines } from "./compare-file.logic";
import {
  changeStops,
  columnSegments,
  nextStop,
  type RevealedLines,
  type ReviewedFile,
  type ReviewItem,
  reviewItems,
  totalChangedLines,
} from "./skill-changes.logic";

const LINES = Array.from({ length: 60 }, (_, line) => `line ${String(line)}`);
const BEFORE = LINES.join("\n");
const AFTER = LINES.map((line, index) =>
  index === 5 || index === 50 ? `${line} edited` : line,
).join("\n");

const TEXT_CONTENT = {
  type: "text",
  chars: 100,
  changedLines: { additions: 2, deletions: 2 },
} as const satisfies ReviewedFile["content"];

const file = (
  key: string,
  content: ReviewedFile["content"] = TEXT_CONTENT,
): ReviewedFile => ({
  change: "changed",
  content,
  key,
  path: key,
  previousPath: null,
  version: "1",
});

const itemsOf = (
  files: ReviewedFile[],
  revealed: ReadonlyMap<string, RevealedLines> = new Map(),
) =>
  reviewItems({
    compared: new Map([
      ["a.md", foldUnchangedLines(compareLines(BEFORE, AFTER))],
    ]),
    files,
    isOpen: () => true,
    revealed,
  });

const folds = (items: readonly ReviewItem[]) =>
  items.filter((item) => item.type === "fold");

describe("the rows of a review", () => {
  test("a file is read only once it is reached", () => {
    expect(itemsOf([file("b.md")]).map(({ type }) => type)).toEqual([
      "header",
      "pending",
      "end",
    ]);
  });

  test("a fold gives lines back from either end until none is hidden", () => {
    const fold = folds(itemsOf([file("a.md")])).find(
      ({ reveals }) => reveals.top && reveals.bottom,
    );
    if (fold === undefined) {
      throw new TypeError("Expected a fold between the two changes");
    }
    const after = folds(
      itemsOf([file("a.md")], new Map([[fold.foldId, { bottom: 5, top: 10 }]])),
    ).find(({ foldId }) => foldId === fold.foldId);
    expect(after?.hidden).toBe(fold.hidden - 15);
    const all = itemsOf(
      [file("a.md")],
      new Map([[fold.foldId, { bottom: 0, top: fold.hidden }]]),
    );
    expect(folds(all).some(({ foldId }) => foldId === fold.foldId)).toBe(false);
    const keys = all.map(({ key }) => key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  test("a passage that could not be compared says so once, above it", () => {
    const text = (word: string) =>
      Array.from({ length: 1200 }, (_, line) => `${word} ${String(line)}`).join(
        "\n",
      );
    const items = reviewItems({
      compared: new Map([
        ["a.md", foldUnchangedLines(compareLines(text("old"), text("new")))],
      ]),
      files: [file("a.md")],
      isOpen: () => true,
      revealed: new Map(),
    });
    expect(items.slice(0, 3).map(({ type }) => type)).toEqual([
      "header",
      "replaced",
      "line",
    ]);
    expect(items.filter(({ type }) => type === "replaced")).toHaveLength(1);
  });

  test("next and previous stop at changes, and at files without lines", () => {
    const items = itemsOf([
      file("a.md"),
      file("b.docx", { type: "other", after: null, before: null }),
    ]);
    const stops = changeStops(items);
    expect(stops.map((stop) => items[stop]?.type)).toEqual([
      "line",
      "line",
      "header",
    ]);
    const visible = { endIndex: items.length - 1, startIndex: 0 };
    const [first, second, third] = stops;
    expect(nextStop({ direction: "next", from: null, stops, visible })).toBe(
      first ?? null,
    );
    expect(
      nextStop({ direction: "next", from: first ?? null, stops, visible }),
    ).toBe(second ?? null);
    expect(
      nextStop({ direction: "previous", from: third ?? null, stops, visible }),
    ).toBe(second ?? null);
    expect(
      nextStop({ direction: "next", from: third ?? null, stops, visible }),
    ).toBeNull();
  });
});

test("a total that would leave out a file is not given", () => {
  const other = file("b.docx", { type: "other", after: null, before: null });
  expect(totalChangedLines([file("a.md"), other, file("c.md")])).toEqual({
    additions: 4,
    deletions: 4,
  });
  expect(
    totalChangedLines([
      file("a.md"),
      file("long.md", { type: "text", chars: 5_000_000, changedLines: null }),
    ]),
  ).toBeNull();
});

test("each column reads as its own version", () => {
  const lines = compareLines(
    "1. Read all.\n2. Write.",
    "1. Look.\n2. Read all.\n3. Write.",
  );
  const column = (side: "after" | "before") =>
    lines
      .filter(
        ({ newNumber, oldNumber }) =>
          (side === "after" ? newNumber : oldNumber) !== null,
      )
      .map((line) =>
        columnSegments(line, side)
          .map(({ text }) => text)
          .join(""),
      )
      .join("\n");
  expect(column("before")).toBe("1. Read all.\n2. Write.");
  expect(column("after")).toBe("1. Look.\n2. Read all.\n3. Write.");
});
