import { expect, test } from "bun:test";

import { readingFlow } from "./reading-flow";

const line = (text: string, y: number) => ({
  text,
  y,
  x: 120,
  width: 200,
  height: 12,
  angle: 0,
});

test("reflow preserves numbering, printed hyphens, column breaks and reading order", () => {
  const lines = [
    { ...line("Schedule", 10), height: 20 },
    line("1. A fixed-", 30),
    line("term lease", 45),
    line("2. Payment", 60),
    line("on delivery", 75),
    line("Third paragraph", 110),
    { ...line("Other column", 10), x: 360 },
  ];
  const blocks = readingFlow(lines);
  expect(blocks.map((block) => block.text)).toEqual([
    "Schedule",
    "1. A fixed-term lease",
    "2. Payment on delivery",
    "Third paragraph",
    "Other column",
  ]);
  expect(
    blocks.filter((block) => block.heading).map((block) => block.text),
  ).toEqual(["Schedule"]);
});

test("reflow respects right-aligned lines and unspaced scripts", () => {
  const lines = [
    line("اتفق", 10),
    { ...line("الطرفان", 25), x: 170, width: 100 },
    line("第一", 60),
    line("条", 75),
  ];
  expect(readingFlow(lines).map((block) => block.text)).toEqual([
    "اتفق الطرفان",
    "第一条",
  ]);
  expect(readingFlow([line("  ", 10)])).toEqual([]);
});
