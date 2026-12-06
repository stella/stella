import { describe, expect, test } from "bun:test";

import {
  readingPosition,
  restoredOffset,
  type RowFrame,
} from "./reading-anchor.logic";

// A chat thread laid out as the inverted list lays it out: the newest
// message first along the content, a 16 point gap between rows and a
// 48 point end of thread before them. Each message wraps its characters
// into 20 point lines at 8 points a character.
const MESSAGES = [
  { chars: 120, id: "m-newest" },
  { chars: 2400, id: "m-long-answer" },
  { chars: 90, id: "m-question" },
  { chars: 1800, id: "m-earlier-answer" },
  { chars: 60, id: "m-first-question" },
] as const;
const VIEWPORT = 400;

const layOut = (
  columnWidth: number,
): { content: number; frames: Map<string, RowFrame> } => {
  const frames = new Map<string, RowFrame>();
  let y = 48;
  for (const message of MESSAGES) {
    const lines = Math.ceil((message.chars * 8) / (columnWidth - 32));
    const height = lines * 20 + 24;
    frames.set(message.id, { height, y });
    y += height + 16;
  }
  return { content: y + 16, frames };
};

describe("the reader's position across a column changing width", () => {
  // Scrolled into the long answer; the list beside the thread is then put
  // away and the column widens from 600 to 1000 points.
  const narrow = layOut(600);
  const wide = layOut(1000);
  // Narrow, the long answer spans 128 to 832; the middle, at 500, is 372
  // points into it.
  const offset = 300;
  const before = readingPosition(
    { content: narrow.content, offset, viewport: VIEWPORT },
    narrow.frames,
  );

  test("is the row under the viewport's middle and how far into it", () => {
    expect(before).toEqual({
      fraction: expect.closeTo(372 / 704, 6),
      id: "m-long-answer",
      kind: "row",
    });
  });

  test("keeping the old offset shows another passage", () => {
    expect(
      readingPosition(
        { content: wide.content, offset, viewport: VIEWPORT },
        wide.frames,
      ),
    ).not.toEqual(before);
  });

  test("restored, puts the same passage back in the middle", () => {
    if (before === undefined) {
      throw new Error("no position before the change");
    }
    const restored = restoredOffset(before, wide.frames, {
      content: wide.content,
      viewport: VIEWPORT,
    });
    expect(restored).toBeNumber();
    expect(
      readingPosition(
        { content: wide.content, offset: restored ?? -1, viewport: VIEWPORT },
        wide.frames,
      ),
    ).toEqual({
      fraction: expect.closeTo(372 / 704, 6),
      id: "m-long-answer",
      kind: "row",
    });
  });

  test("restored from wide to narrow too", () => {
    const wideAt = readingPosition(
      { content: wide.content, offset: 600, viewport: VIEWPORT },
      wide.frames,
    );
    if (wideAt === undefined || wideAt.kind !== "row") {
      throw new Error(`expected a row, got ${JSON.stringify(wideAt)}`);
    }
    const restored = restoredOffset(wideAt, narrow.frames, {
      content: narrow.content,
      viewport: VIEWPORT,
    });
    const after = readingPosition(
      { content: narrow.content, offset: restored ?? -1, viewport: VIEWPORT },
      narrow.frames,
    );
    expect(after).toEqual({
      fraction: expect.closeTo(wideAt.fraction, 6),
      id: wideAt.id,
      kind: "row",
    });
  });
});

describe("the thread's ends stay pinned", () => {
  const narrow = layOut(600);
  const wide = layOut(1000);

  test("at the newest message", () => {
    const position = readingPosition(
      { content: narrow.content, offset: 2, viewport: VIEWPORT },
      narrow.frames,
    );
    expect(position).toEqual({ kind: "start" });
    expect(
      restoredOffset({ kind: "start" }, wide.frames, {
        content: wide.content,
        viewport: VIEWPORT,
      }),
    ).toBe(0);
  });

  test("at the oldest message loaded", () => {
    const position = readingPosition(
      {
        content: narrow.content,
        offset: narrow.content - VIEWPORT,
        viewport: VIEWPORT,
      },
      narrow.frames,
    );
    expect(position).toMatchObject({
      kind: "end",
      lastId: "m-first-question",
    });
    if (position === undefined) {
      throw new Error("no position");
    }
    expect(
      restoredOffset(position, wide.frames, {
        content: wide.content,
        viewport: VIEWPORT,
      }),
    ).toBe(wide.content - VIEWPORT);
  });
});

describe("older messages paged in", () => {
  test("leave the reader's row where it was", () => {
    // A page of older messages lands past the oldest, at the content's end;
    // the rows before it keep their frames.
    const { content, frames } = layOut(600);
    const position = readingPosition(
      { content, offset: 300, viewport: VIEWPORT },
      frames,
    );
    if (position === undefined) {
      throw new Error("no position");
    }
    const paged = new Map(frames).set("m-older", {
      height: 400,
      y: content,
    });
    expect(
      restoredOffset(position, paged, {
        content: content + 416,
        viewport: VIEWPORT,
      }),
    ).toBeCloseTo(300, 6);
  });
});

describe("older messages paged in past the end", () => {
  test("leave the reader on the row they read, not at the new end", () => {
    const narrow = layOut(600);
    const position = readingPosition(
      {
        content: narrow.content,
        offset: narrow.content - VIEWPORT,
        viewport: VIEWPORT,
      },
      narrow.frames,
    );
    if (position?.kind !== "end") {
      throw new Error(`expected the end, got ${JSON.stringify(position)}`);
    }
    // Reaching the end loads the page before it; then the column widens.
    const wide = layOut(1000);
    const pagedEnd = wide.content - 16;
    const paged = new Map(wide.frames).set("m-older", {
      height: 600,
      y: pagedEnd,
    });
    const content = pagedEnd + 616 + 16;
    const restored = restoredOffset(position, paged, {
      content,
      viewport: VIEWPORT,
    });
    expect(restored).toBeLessThan(content - VIEWPORT - 4);
    expect(
      readingPosition(
        { content, offset: restored ?? -1, viewport: VIEWPORT },
        paged,
      ),
    ).toEqual({
      fraction: expect.closeTo(position.row.fraction, 9),
      id: position.row.id,
      kind: "row",
    });
  });
});

describe("a row no longer laid out", () => {
  test("restores nothing", () => {
    const { content } = layOut(600);
    expect(
      restoredOffset({ fraction: 0.5, id: "m-gone", kind: "row" }, new Map(), {
        content,
        viewport: VIEWPORT,
      }),
    ).toBeUndefined();
  });
});

describe("before any row is measured", () => {
  test("away from the edges, there is no position", () => {
    expect(
      readingPosition({ content: 3000, offset: 900, viewport: 700 }, new Map()),
    ).toBeUndefined();
  });
});
