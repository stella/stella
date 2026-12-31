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
