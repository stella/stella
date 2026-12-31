import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { ObservedSystem } from "./dom";

GlobalRegistrator.register();
const previousActEnvironment: unknown = Reflect.get(
  globalThis,
  "IS_REACT_ACT_ENVIRONMENT",
);
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const { act, cleanup, render } = await import("@testing-library/react");
const { createRef, StrictMode, useState } = await import("react");
const {
  createObservedSystem,
  createOscillationBreaker,
  flatEqual,
  useLayoutMeasurement,
  useElementSize,
  useObjectUrl,
  useObservedPixels,
  useObservedValue,
} = await import("./dom");

// A ResizeObserver the test drives by hand.
const observers = new Set<() => void>();
const observedBoxes: ResizeObserverBoxOptions[] = [];
class ResizeObserverStub {
  readonly #callback: () => void;
  constructor(callback: () => void) {
    this.#callback = callback;
  }
  observe(_target: Element, options?: ResizeObserverOptions) {
    observedBoxes.push(options?.box ?? "content-box");
    observers.add(this.#callback);
  }
  disconnect() {
    observers.delete(this.#callback);
  }
}
const previousResizeObserver = globalThis.ResizeObserver;
Reflect.set(globalThis, "ResizeObserver", ResizeObserverStub);
const resizeAll = () => {
  for (const notify of observers) {
    notify();
  }
};

afterEach(() => {
  cleanup();
  observers.clear();
});

afterAll(async () => {
  Reflect.set(globalThis, "ResizeObserver", previousResizeObserver);
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", previousActEnvironment);
  await unregisterDomEnvironment();
});

describe("flatEqual", () => {
  test("compares scalars with Object.is and flat records by key", () => {
    expect(flatEqual(Number.NaN, Number.NaN)).toBe(true);
    expect(flatEqual({ width: 1, height: 2 }, { height: 2, width: 1 })).toBe(
      true,
    );
    expect(flatEqual({ width: 1 }, { width: 1, height: 2 })).toBe(false);
    expect(flatEqual({ width: 1 }, null)).toBe(false);
  });
});

describe("createOscillationBreaker", () => {
  test("holds a strict two-value alternation and admits a drag", () => {
    let now = 0;
    const errors: unknown[] = [];
    const originalReportError = globalThis.reportError;
    globalThis.reportError = (error: unknown) => {
      errors.push(error);
    };
    try {
      const breaker = createOscillationBreaker(() => now);
      const admitted = Array.from({ length: 10 }, (_, index) => {
        now += 10;
        return breaker.admit(index % 2 === 0 ? 100 : 117);
      });
      expect(admitted.slice(0, 7).every(Boolean)).toBe(true);
      expect(admitted.at(-1)).toBe(false);
      expect(errors).toHaveLength(1);

      const drag = createOscillationBreaker(() => now);
      const dragged = Array.from({ length: 20 }, (_, index) => {
        now += 10;
        return drag.admit(100 + index);
      });
      expect(dragged.every(Boolean)).toBe(true);
    } finally {
      globalThis.reportError = originalReportError;
    }
  });
});

describe("useLayoutMeasurement", () => {
  test("measures before paint, follows resizes and skips unchanged values", () => {
    let height = 40;
    let renders = 0;
    const Measured = () => {
      const [element, setElement] = useState<HTMLDivElement | null>(null);
      const measured = useLayoutMeasurement(element, () => ({ height }), [], {
        height: 0,
      });
      renders += 1;
      return <div data-height={measured.height} ref={setElement} />;
    };
    const { container } = render(<Measured />);
    const shown = () => container.querySelector("div")?.dataset["height"];
    expect(shown()).toBe("40");
    const settled = renders;
    act(() => {
      resizeAll();
    });
    act(() => {
      resizeAll();
    });
    // An unchanged measurement commits nothing; React may render once more
    // before it bails out, never once per emit.
    expect(renders - settled).toBeLessThanOrEqual(1);
    height = 64;
    act(() => {
      resizeAll();
    });
    expect(shown()).toBe("64");
  });
});

describe("useObjectUrl", () => {
  test("shares one URL per blob and revokes it after the last holder", async () => {
    const revoked: string[] = [];
    const originalRevoke = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url);
      originalRevoke(url);
    };
    try {
      const blob = new Blob(["stella"], { type: "text/plain" });
      const Preview = () => <a href={useObjectUrl(blob)}>preview</a>;
      const { container, unmount } = render(
        <>
          <Preview />
          <Preview />
        </>,
      );
      const hrefs = [...container.querySelectorAll("a")].map((link) =>
        link.getAttribute("href"),
      );
      expect(hrefs[0]).toBeTruthy();
      expect(hrefs[1]).toBe(hrefs[0]);
      unmount();
      await Promise.resolve();
      expect(revoked).toHaveLength(1);
      expect(revoked[0]).toBe(hrefs[0] ?? "");
    } finally {
      URL.revokeObjectURL = originalRevoke;
    }
  });
});

describe("useObservedValue", () => {
  test("its type refuses a ref and a literal", () => {
    const refused: Parameters<typeof useObservedValue>[0][] = [
      // @ts-expect-error a ref that attaches later would never be observed
      createRef<HTMLDivElement>(),
      // @ts-expect-error a literal would be a new system on each render
      {},
    ];
    expect(refused).toHaveLength(2);
  });

  test("observes a system outside the DOM, and starts over with another one", async () => {
    const emits: ((value: string) => void)[] = [];
    const Reading = ({ system }: { system: ObservedSystem }) => (
      <p>
        {useObservedValue(
          system,
          (_system, emit: (value: string) => void) => {
            emits.push(emit);
            return () => undefined;
          },
          [],
          "waiting",
        )}
      </p>
    );
    const view = render(<Reading system={createObservedSystem()} />);
    await act(async () => emits.at(-1)?.("first"));
    expect(view.container.textContent).toBe("first");
    view.rerender(<Reading system={createObservedSystem()} />);
    expect(view.container.textContent).toBe("waiting");
    expect(emits).toHaveLength(2);
  });

  test("holds a layout feedback alternation under StrictMode", () => {
    const errors: unknown[] = [];
    const originalReportError = globalThis.reportError;
    globalThis.reportError = (error: unknown) => {
      errors.push(error);
    };
    const probe: { emit: ((value: number) => void) | null } = { emit: null };
    try {
      const Observed = () => {
        const [element, setElement] = useState<HTMLDivElement | null>(null);
        const value = useObservedValue<HTMLDivElement, number>(
          element,
          (_observed, emit) => {
            probe.emit = emit;
            return () => undefined;
          },
          [],
          0,
        );
        return <div data-value={value} ref={setElement} />;
      };
      const { container } = render(
        <StrictMode>
          <Observed />
        </StrictMode>,
      );
      act(() => {
        for (let index = 0; index < 12; index += 1) {
          probe.emit?.(index % 2 === 0 ? 100 : 117);
        }
      });
      expect(errors).toHaveLength(1);
      const held = container.querySelector("div")?.dataset["value"];
      act(() => {
        probe.emit?.(held === "100" ? 117 : 100);
      });
      expect(container.querySelector("div")?.dataset["value"]).toBe(held);
    } finally {
      globalThis.reportError = originalReportError;
    }
  });
});

describe("useObservedPixels", () => {
  const observeTops = (tops: readonly number[]) => {
    const errors: unknown[] = [];
    const originalReportError = globalThis.reportError;
    globalThis.reportError = (error: unknown) => {
      errors.push(error);
    };
    const probe: {
      emit: ((value: Readonly<Record<string, number>>) => void) | null;
    } = { emit: null };
    try {
      const Observed = () => {
        const [element, setElement] = useState<HTMLDivElement | null>(null);
        const value = useObservedPixels<
          HTMLDivElement,
          Readonly<Record<string, number>>
        >(
          element,
          (_observed, emit) => {
            probe.emit = emit;
            return () => undefined;
          },
          [],
          {},
        );
        return <div data-top={value["top"]} ref={setElement} />;
      };
      const { container } = render(<Observed />);
      const shown = tops.map((top) => {
        act(() => {
          probe.emit?.({ top, width: 320 });
        });
        return Number(container.querySelector("div")?.dataset["top"]);
      });
      return { errors, shown };
    } finally {
      globalThis.reportError = originalReportError;
    }
  };

  test("keeps one value through flicker across a rounding boundary", () => {
    const { errors, shown } = observeTops(
      Array.from({ length: 24 }, (_, index) =>
        index % 2 === 0 ? 100.33 : 100.66,
      ),
    );
    expect(new Set(shown)).toEqual(new Set([100.33]));
    expect(errors).toEqual([]);
  });

  test("follows a slow drift to within a pixel", () => {
    const tops = Array.from({ length: 40 }, (_, index) => index * 0.3);
    const { shown } = observeTops(tops);
    for (const [index, top] of tops.entries()) {
      expect(Math.abs((shown[index] ?? Number.NaN) - top)).toBeLessThan(1);
    }
  });

  test("still reports a whole-pixel alternation", () => {
    const { errors } = observeTops(
      Array.from({ length: 24 }, (_, index) => (index % 2 === 0 ? 100 : 117)),
    );
    expect(errors).toHaveLength(1);
  });
});

describe("useElementSize", () => {
  test("follows the border box it measures", () => {
    observedBoxes.length = 0;
    const Sized = () => {
      const [element, setElement] = useState<HTMLDivElement | null>(null);
      const size = useElementSize(element);
      return <div data-width={size?.width ?? -1} ref={setElement} />;
    };
    render(<Sized />);
    expect(observedBoxes).toEqual(["border-box"]);
  });
});
