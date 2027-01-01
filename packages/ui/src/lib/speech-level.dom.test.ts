import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost/" });

const { paintSpeech, recentSpeech, SILENT_DBFS } =
  await import("./speech-level");

afterAll(async () => {
  await unregisterDomEnvironment();
});

const createMockCanvas = (width: number, height: number) => {
  const fills: { style: string; alpha: number; rect: number[] }[] = [];
  const context = {
    fillStyle: "",
    globalAlpha: 1,
    setTransform: () => undefined,
    clearRect: () => {
      fills.length = 0;
    },
    fillRect: (...rect: number[]) => {
      fills.push({
        style: context.fillStyle,
        alpha: context.globalAlpha,
        rect,
      });
    },
  };
  const canvas = document.createElement("canvas");
  Object.defineProperties(canvas, {
    clientWidth: { configurable: true, value: width },
    clientHeight: { configurable: true, value: height },
    getContext: { configurable: true, value: () => context },
  });
  return { canvas, fills };
};

test("paintSpeech respects explicit theme overrides and otherwise follows document theme", () => {
  const sample = recentSpeech();
  const reading = sample(40, -18);

  document.documentElement.classList.remove("dark");
  const lightDefault = createMockCanvas(44, 24);
  paintSpeech(lightDefault.canvas, reading, false);
  expect(lightDefault.fills.at(0)?.style).toBe("rgb(28,25,23)");

  const forcedDark = createMockCanvas(44, 24);
  paintSpeech(forcedDark.canvas, reading, false, { theme: "dark" });
  expect(forcedDark.fills.at(0)?.style).toBe("rgb(250,245,235)");

  document.documentElement.classList.add("dark");
  const darkDefault = createMockCanvas(44, 24);
  paintSpeech(darkDefault.canvas, reading, false);
  expect(darkDefault.fills.at(0)?.style).toBe("rgb(250,245,235)");

  const forcedLight = createMockCanvas(44, 24);
  paintSpeech(forcedLight.canvas, reading, false, { theme: "light" });
  expect(forcedLight.fills.at(0)?.style).toBe("rgb(28,25,23)");

  document.documentElement.classList.remove("dark");
});

test("paintSpeech draws one calm row when the reading is quiet", () => {
  const { canvas, fills } = createMockCanvas(44, 24);
  const quiet = recentSpeech()(5000, SILENT_DBFS);
  paintSpeech(canvas, quiet, false, { theme: "dark" });
  expect(fills).toHaveLength(8);
  expect(new Set(fills.map((fill) => fill.rect[1])).size).toBe(1);
  expect(fills.every((fill) => fill.alpha === 0.32)).toBe(true);
  expect(fills.every((fill) => fill.style === "rgb(250,245,235)")).toBe(true);
});

const expectedUnscaledRects = (
  width: number,
  height: number,
  reading: ReturnType<ReturnType<typeof recentSpeech>>,
  still: boolean,
) => {
  const cols = Math.floor(width / 5);
  const pitch = 4.9;
  const radius = Math.max(
    0,
    Math.min(4, Math.floor((height - 3.8) / (2 * pitch))),
  );
  const rects: number[][] = [];
  for (const [x, level] of reading.bars(cols, still).entries()) {
    const cx = ((x + 0.5) * width) / cols;
    for (let y = -radius; y <= radius; y++) {
      if (reading.quiet && y !== 0) {
        continue;
      }
      const power =
        level === 0
          ? 0
          : Math.min(
              1,
              Math.max(0, level * (radius + 0.6) - Math.abs(y) + 0.55),
            );
      const side = still ? 3.6 : 2.1 + power * 1.7;
      rects.push([
        cx - side / 2,
        height / 2 + y * pitch - side / 2,
        side,
        side,
      ]);
    }
  }
  return rects;
};

test("paintSpeech at scale 1 matches the unscaled rectangles for two sizes", () => {
  const sample = recentSpeech();
  sample(0, -45);
  sample(40, -28);
  const reading = sample(80, -16);

  for (const [width, height] of [
    [174, 24],
    [290, 44],
  ] as const) {
    for (const still of [false, true] as const) {
      const expected = expectedUnscaledRects(width, height, reading, still);

      const implicitScale = createMockCanvas(width, height);
      paintSpeech(implicitScale.canvas, reading, still);
      expect(implicitScale.fills.map((fill) => fill.rect)).toEqual(expected);

      const explicitScale = createMockCanvas(width, height);
      paintSpeech(explicitScale.canvas, reading, still, { scale: 1 });
      expect(explicitScale.fills.map((fill) => fill.rect)).toEqual(expected);
    }
  }
});

test("paintSpeech scales columns, rows, pitch, and dot sizes by one factor", () => {
  const sample = recentSpeech();
  sample(0, SILENT_DBFS);
  const reading = sample(40, -14);

  const scaled = createMockCanvas(44, 24);
  paintSpeech(scaled.canvas, reading, false, { theme: "dark", scale: 0.6 });
  expect(scaled.fills).toHaveLength(14 * 7);

  const rowCenters = [
    ...new Set(
      scaled.fills.map((fill) =>
        Number(((fill.rect[1] ?? 0) + (fill.rect[3] ?? 0) / 2).toFixed(4)),
      ),
    ),
  ].toSorted((a, b) => a - b);
  const colCenters = new Set(
    scaled.fills.map((fill) =>
      Number(((fill.rect[0] ?? 0) + (fill.rect[2] ?? 0) / 2).toFixed(4)),
    ),
  );
  expect(rowCenters).toHaveLength(7);
  expect(colCenters.size).toBe(14);
  expect((rowCenters[1] ?? 0) - (rowCenters[0] ?? 0)).toBeCloseTo(4.9 * 0.6, 4);

  const sides = scaled.fills.map((fill) => fill.rect[2] ?? 0);
  expect(Math.min(...sides)).toBeCloseTo(2.1 * 0.6, 4);
  expect(Math.max(...sides)).toBeCloseTo(3.8 * 0.6, 4);

  const stillScaled = createMockCanvas(44, 24);
  paintSpeech(stillScaled.canvas, reading, true, { theme: "dark", scale: 0.6 });
  expect(stillScaled.fills).toHaveLength(14 * 7);
  expect(
    stillScaled.fills.every(
      (fill) => Math.abs((fill.rect[2] ?? 0) - 3.6 * 0.6) < 1e-6,
    ),
  ).toBe(true);

  const quietScaled = createMockCanvas(44, 24);
  const quiet = recentSpeech()(5000, SILENT_DBFS);
  paintSpeech(quietScaled.canvas, quiet, false, { theme: "dark", scale: 0.6 });
  expect(quietScaled.fills).toHaveLength(14);
  expect(new Set(quietScaled.fills.map((fill) => fill.rect[1])).size).toBe(1);
  expect(quietScaled.fills.at(0)?.rect[2]).toBeCloseTo(2.1 * 0.6, 4);
  expect(quietScaled.fills.every((fill) => fill.alpha === 0.32)).toBe(true);

  for (const invalidScale of [0, -0.6, Number.NaN, Number.POSITIVE_INFINITY]) {
    const invalid = createMockCanvas(44, 24);
    paintSpeech(invalid.canvas, reading, false, { scale: invalidScale });
    expect(invalid.fills).toHaveLength(0);
  }
});

/** Speech at 40 ms a frame: syllables with short dips between them. */
const syllables = (frame: number): number =>
  frame % 9 < 6 ? -18 - (frame % 4) * 3 : SILENT_DBFS;

test("a short pause between words leaves the brightness of the dots alone", () => {
  const sample = recentSpeech();
  const { canvas, fills } = createMockCanvas(44, 24);
  const brightest: number[] = [];
  for (let frame = 1; frame <= 400; frame += 1) {
    paintSpeech(canvas, sample(frame * 40, syllables(frame)), false, {
      theme: "dark",
      scale: 0.6,
    });
    brightest.push(Math.max(...fills.map((fill) => fill.alpha)));
  }
  expect(Math.min(...brightest.slice(20))).toBeGreaterThan(0.9);
});

test.each([
  ["steady frames", [40]],
  ["slow frames", [41]],
  ["uneven frames", [33, 50, 37, 46]],
] as const)(
  "a finished bar keeps its shape while it moves along: %s",
  (_, steps) => {
    for (const columns of [2, 8, 14, 34, 70, 120, 160]) {
      const sample = recentSpeech();
      const stretch = 2400 / columns;
      // All but the newest column are finished.
      const finished = columns - 1;
      let time = 0;
      let before: { place: number; bars: number[] } | undefined;
      for (let frame = 1; frame <= 400; frame += 1) {
        time += steps[frame % steps.length] ?? 40;
        const now = {
          place: Math.floor(time / stretch),
          bars: sample(time, syllables(frame)).bars(columns, false),
        };
        if (before) {
          const moved = now.place - before.place;
          expect(now.bars.slice(0, Math.max(0, finished - moved))).toEqual(
            before.bars.slice(moved, Math.max(moved, finished)),
          );
        }
        before = now;
      }
    }
  },
);
