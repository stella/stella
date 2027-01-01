import { renderToStaticMarkup } from "react-dom/server";

import { expect, test } from "bun:test";

import { LeavesAppMark } from "./leaves-app-mark";

test("points up and out, mirrors under RTL and keeps the caller's size", () => {
  const markup = renderToStaticMarkup(<LeavesAppMark className="size-3.5" />);
  const classes = /<svg[^>]*class="([^"]*)"/u.exec(markup)?.at(1)?.split(" ");
  expect(classes).toContain("lucide-arrow-up-right");
  expect(classes).toContain("rtl:-scale-x-100");
  expect(classes).toContain("size-3.5");
  expect(markup).toContain('aria-hidden="true"');
});

test("draws the arrow larger in the same box, with the line every icon has", () => {
  const markup = renderToStaticMarkup(<LeavesAppMark />);
  const box = /viewBox="(?<x>\S+) \S+ (?<side>\S+) \S+"/u.exec(markup)?.groups;
  const stroke = Number(/stroke-width="([^"]+)"/u.exec(markup)?.at(1));
  const scale = 24 / Number(box?.["side"]);
  expect(10 * scale).toBeCloseTo(12);
  expect(stroke * scale).toBeCloseTo(2);
  // Centred, so nothing around it moves.
  expect(Number(box?.["x"]) * 2 + Number(box?.["side"])).toBe(24);
  expect(markup).toContain('width="24" height="24"');
});
