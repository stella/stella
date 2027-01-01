import { expect, test } from "bun:test";

import {
  addMarkupStep,
  EMPTY_MARKUP,
  HIGHLIGHT_COLORS,
  MARK_COLORS,
  markColor,
  redoMarkup,
  stepFromDrag,
  undoMarkup,
} from "../src/clipboard/clip-markup";

test("ink and highlight colours survive every undo and redo across tools", () => {
  const frame = { x: 0, y: 0, width: 140, height: 100 };
  const points = [
    { x: 2, y: 3 },
    { x: 40, y: 65 },
  ] as const;
  const colors = [
    ...MARK_COLORS,
    ...HIGHLIGHT_COLORS,
    { color: markColor("#12aBcD") },
  ];
  let history = EMPTY_MARKUP;
  const expected = [];
  for (const { color } of colors) {
    for (const tool of ["draw", "arrow", "box", "highlight", "text"] as const) {
      const step =
        tool === "text"
          ? ({ type: tool, at: points[0], text: "Total", color } as const)
          : stepFromDrag({ frame, points, minimum: 1, tool, color });
      if (!step) {
        throw new TypeError("Expected a visible mark");
      }
      history = addMarkupStep(history, step);
      expected.push({ type: tool, color });
    }
  }
  for (let remaining = expected.length; remaining > 0; remaining--) {
    history = undoMarkup(history);
  }
  expect(history.steps).toEqual([]);
  for (const mark of expected) {
    history = redoMarkup(history);
    expect(history.steps.at(-1)).toMatchObject(mark);
  }
  expect(history.undone).toEqual([]);
});

test("crop and redaction never store drawing ink", () => {
  const frame = { x: 0, y: 0, width: 10, height: 10 };
  for (const tool of ["crop", "redact"] as const) {
    for (const { color } of MARK_COLORS) {
      expect(
        stepFromDrag({
          tool,
          frame,
          color,
          minimum: 1,
          points: [
            { x: 0, y: 0 },
            { x: 10, y: 10 },
          ],
        }),
      ).toEqual({ type: tool, rect: frame });
    }
  }
});

test("only complete opaque picture colours reach the canvas", () => {
  expect(markColor("#12aBcD")).toMatch(/^#12abcd$/u);
  for (const invalid of ["", "red", "123456", "#123", "#ABCDEF00", "#xyz456"]) {
    expect(() => markColor(invalid)).toThrow("Invalid picture ink");
  }
});
