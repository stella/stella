import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost/" });
const { render, cleanup } = await import("@testing-library/react");
const { DictationBubble } = await import("../src/dictation/DictationBubble");

afterAll(async () => {
  cleanup();
  await GlobalRegistrator.unregister();
});

test("listening paints recent speech as five rows of squares in the bubble", () => {
  const cells: number[][] = [];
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
    setTransform: () => undefined,
    clearRect: () => {
      cells.length = 0;
    },
    fillRect: (...values: number[]) => {
      cells.push(values);
    },
  };
  Object.defineProperties(canvas, {
    clientWidth: { configurable: true, value: 174 },
    clientHeight: { configurable: true, value: 24 },
    getContext: { configurable: true, value: () => context },
  });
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
    expect(cells.every((cell) => cell[2] === cell[3])).toBe(true);
    expect(cells.some((cell) => (cell[2] ?? 0) > 3)).toBe(true);
  } finally {
    cleanup();
    for (const reset of restore) {
      reset();
    }
  }
});
