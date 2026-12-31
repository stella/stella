import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, spyOn, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost/" });
const { render, cleanup } = await import("@testing-library/react");
const { DictationBubble } = await import("../src/dictation/DictationBubble");
const { DotScope } = await import("../src/dictation/DotScope");

afterAll(async () => {
  cleanup();
  await GlobalRegistrator.unregister();
});

const patchCanvas = (width: number, height: number) => {
  const cells: { style: string; alpha: number; rect: number[] }[] = [];
  const canvas = window.HTMLCanvasElement.prototype;
  const restore = ["clientWidth", "clientHeight", "getContext"].map((name) => {
    const original = Object.getOwnPropertyDescriptor(canvas, name);
    return () => {
      if (original) {
        Object.defineProperty(canvas, name, original);
      } else {
        Reflect.deleteProperty(canvas, name);
      }
    };
  });
  const context = {
    fillStyle: "",
    globalAlpha: 1,
    setTransform: () => undefined,
    clearRect: () => {
      cells.length = 0;
    },
    fillRect: (...rect: number[]) => {
      cells.push({
        style: context.fillStyle,
        alpha: context.globalAlpha,
        rect,
      });
    },
  };
  Object.defineProperties(canvas, {
    clientWidth: { configurable: true, value: width },
    clientHeight: { configurable: true, value: height },
    getContext: { configurable: true, value: () => context },
  });
  return {
    cells,
    restore: () => {
      cleanup();
      for (const reset of restore) {
        reset();
      }
    },
  };
};

test("listening paints recent speech as five rows of squares in the bubble", () => {
  const { cells, restore } = patchCanvas(174, 24);
  try {
    const { container } = render(
      <DictationBubble
        loudnessRef={{ current: -15 }}
        stage={{ phase: "listening", label: "Listening" }}
      />,
    );
    expect(container.querySelector("canvas")?.getAttribute("aria-hidden")).toBe(
      "true",
    );
    expect(cells).toHaveLength(34 * 5);
    expect(cells.every((cell) => cell.rect[2] === cell.rect[3])).toBe(true);
    expect(cells.some((cell) => (cell.rect[2] ?? 0) > 3)).toBe(true);
  } finally {
    restore();
  }
});

test("capsule paints shared speech dots with dark colours on a light desktop", () => {
  document.documentElement.classList.remove("dark");
  const { cells, restore } = patchCanvas(44, 24);
  try {
    const { container } = render(
      <DotScope
        loudnessRef={{ current: -15 }}
        muted={false}
        variant="capsule"
      />,
    );
    const canvas = container.querySelector<HTMLCanvasElement>(
      '[data-slot="dictation-wave"]',
    );
    expect(canvas?.tagName).toBe("CANVAS");
    expect(canvas?.getAttribute("aria-hidden")).toBe("true");
    expect(canvas?.dataset["muted"]).toBe("false");
    expect(cells).toHaveLength(14 * 7);
    const colCenters = new Set(
      cells.map((cell) =>
        Number(((cell.rect[0] ?? 0) + (cell.rect[2] ?? 0) / 2).toFixed(4)),
      ),
    );
    const rowCenters = new Set(
      cells.map((cell) =>
        Number(((cell.rect[1] ?? 0) + (cell.rect[3] ?? 0) / 2).toFixed(4)),
      ),
    );
    expect(colCenters.size).toBe(14);
    expect(rowCenters.size).toBe(7);
    expect(cells.every((cell) => cell.rect[2] === cell.rect[3])).toBe(true);
    expect(cells.every((cell) => cell.style === "rgb(250,245,235)")).toBe(true);
    expect(cells.some((cell) => (cell.rect[2] ?? 0) > 2)).toBe(true);
    expect(cells.every((cell) => (cell.rect[2] ?? 0) < 2.5)).toBe(true);
  } finally {
    restore();
  }
});

test("muted capsule draws one calm row immediately and starts no timer", () => {
  document.documentElement.classList.remove("dark");
  const { cells, restore } = patchCanvas(44, 24);
  const intervalSpy = spyOn(window, "setInterval");
  try {
    const { container, rerender, unmount } = render(
      <DotScope loudnessRef={{ current: -15 }} muted variant="capsule" />,
    );
    expect(
      container.querySelector<HTMLCanvasElement>('[data-slot="dictation-wave"]')
        ?.dataset["muted"],
    ).toBe("true");
    expect(intervalSpy).not.toHaveBeenCalled();
    expect(cells).toHaveLength(14);
    expect(new Set(cells.map((cell) => cell.rect[1])).size).toBe(1);
    expect(cells.every((cell) => cell.alpha === 0.32)).toBe(true);
    expect(cells.every((cell) => cell.style === "rgb(250,245,235)")).toBe(true);
    expect(cells.at(0)?.rect[2]).toBeCloseTo(2.1 * 0.6, 4);

    rerender(
      <DotScope
        loudnessRef={{ current: -15 }}
        muted={false}
        variant="capsule"
      />,
    );
    expect(intervalSpy).toHaveBeenCalledTimes(1);
    unmount();
  } finally {
    intervalSpy.mockRestore();
    restore();
  }
});
