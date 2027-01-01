import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, spyOn, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost/" });
const { act, render, cleanup } = await import("@testing-library/react");
const { DictationBubble } = await import("../src/dictation/DictationBubble");
const { DotScope } = await import("../src/dictation/DotScope");

afterAll(async () => {
  cleanup();
  await GlobalRegistrator.unregister();
});

const patchCanvas = (width: number, height: number) => {
  const cells: { style: string; alpha: number; rect: number[] }[] = [];
  const stats = { paints: 0 };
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
      stats.paints += 1;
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
    stats,
    restore: () => {
      cleanup();
      for (const reset of restore) {
        reset();
      }
    },
  };
};

const patchMedia = (initial: { dpr?: number; reduceMotion?: boolean } = {}) => {
  const originalMatchMedia = window.matchMedia.bind(window);
  const originalDpr = Object.getOwnPropertyDescriptor(
    window,
    "devicePixelRatio",
  );
  let dpr = initial.dpr ?? 1;
  let reduceMotion = initial.reduceMotion ?? false;
  const targets = new Map<string, EventTarget>();
  const targetFor = (query: string) => {
    let target = targets.get(query);
    if (!target) {
      target = new EventTarget();
      targets.set(query, target);
    }
    return target;
  };
  const setDprValue = (next: number) => {
    Object.defineProperty(window, "devicePixelRatio", {
      configurable: true,
      value: next,
    });
  };
  setDprValue(dpr);
  window.matchMedia = (query: string) => {
    const list = originalMatchMedia(query);
    const target = targetFor(query);
    Object.defineProperties(list, {
      matches: {
        configurable: true,
        get: () =>
          query === "(prefers-reduced-motion: reduce)"
            ? reduceMotion
            : query === `(resolution: ${dpr}dppx)`,
      },
      addEventListener: {
        configurable: true,
        value: target.addEventListener.bind(target),
      },
      removeEventListener: {
        configurable: true,
        value: target.removeEventListener.bind(target),
      },
    });
    return list;
  };

  return {
    setDpr: (next: number) => {
      const previousQuery = `(resolution: ${dpr}dppx)`;
      dpr = next;
      setDprValue(next);
      targetFor(previousQuery).dispatchEvent(new Event("change"));
    },
    setReduceMotion: (next: boolean) => {
      reduceMotion = next;
      targetFor("(prefers-reduced-motion: reduce)").dispatchEvent(
        new Event("change"),
      );
    },
    restore: () => {
      window.matchMedia = originalMatchMedia;
      if (originalDpr) {
        Object.defineProperty(window, "devicePixelRatio", originalDpr);
      } else {
        Reflect.deleteProperty(window, "devicePixelRatio");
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

test("muted capsule repaints once on pixel density or reduced-motion change without a timer", () => {
  document.documentElement.classList.remove("dark");
  const { cells, stats, restore } = patchCanvas(44, 24);
  const media = patchMedia({ dpr: 1, reduceMotion: false });
  const intervalSpy = spyOn(window, "setInterval");
  try {
    const { container, unmount } = render(
      <DotScope loudnessRef={{ current: -15 }} muted variant="capsule" />,
    );
    const canvas = container.querySelector<HTMLCanvasElement>(
      '[data-slot="dictation-wave"]',
    );
    expect(stats.paints).toBe(1);
    expect(canvas?.width).toBe(44);
    expect(canvas?.height).toBe(24);
    expect(intervalSpy).not.toHaveBeenCalled();

    media.setDpr(2);
    expect(stats.paints).toBe(2);
    expect(canvas?.width).toBe(88);
    expect(canvas?.height).toBe(48);
    expect(intervalSpy).not.toHaveBeenCalled();

    media.setDpr(1);
    expect(stats.paints).toBe(3);
    expect(canvas?.width).toBe(44);
    expect(canvas?.height).toBe(24);
    expect(intervalSpy).not.toHaveBeenCalled();

    act(() => {
      media.setReduceMotion(true);
    });
    expect(stats.paints).toBe(4);
    expect(cells.at(0)?.rect[2]).toBeCloseTo(3.6 * 0.6, 4);
    expect(intervalSpy).not.toHaveBeenCalled();

    unmount();
    media.setDpr(2);
    expect(stats.paints).toBe(4);
  } finally {
    intervalSpy.mockRestore();
    media.restore();
    restore();
  }
});

test("toggling reduced motion while listening keeps the speech history", () => {
  const { cells, restore } = patchCanvas(174, 24);
  const media = patchMedia({ dpr: 1, reduceMotion: false });
  let now = 0;
  const nowSpy = spyOn(performance, "now").mockImplementation(() => now);
  const intervalSpy = spyOn(window, "setInterval");
  const loudnessRef = { current: -15 };
  try {
    const { unmount } = render(
      <DictationBubble
        loudnessRef={loudnessRef}
        stage={{ phase: "listening", label: "Listening" }}
      />,
    );
    expect(intervalSpy).toHaveBeenCalledTimes(1);
    const handler = intervalSpy.mock.calls.at(0)?.[0];
    expect(typeof handler).toBe("function");
    const step = () => {
      now += 40;
      if (typeof handler === "function") {
        Reflect.apply(handler, undefined, []);
      }
    };
    for (let i = 0; i < 10; i += 1) {
      step();
    }
    loudnessRef.current = -120;
    for (let i = 0; i < 10; i += 1) {
      step();
    }

    act(() => {
      media.setReduceMotion(true);
    });
    expect(intervalSpy).toHaveBeenCalledTimes(1);
    step();
    expect(cells.every((cell) => cell.rect[2] === 3.6)).toBe(true);

    act(() => {
      media.setReduceMotion(false);
    });
    expect(intervalSpy).toHaveBeenCalledTimes(1);
    step();

    // 34 columns of five rows over 2.4 s: half a second back the speech is
    // still there, the newest column is silent.
    const spokenCenter = cells.at(25 * 5 + 2);
    const newestCenter = cells.at(-3);
    expect((spokenCenter?.rect[2] ?? 0) > 2.5).toBe(true);
    expect((spokenCenter?.rect[2] ?? 0) > (newestCenter?.rect[2] ?? 0)).toBe(
      true,
    );
    unmount();
  } finally {
    intervalSpy.mockRestore();
    nowSpy.mockRestore();
    media.restore();
    restore();
  }
});
