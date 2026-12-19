import { StrictMode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

GlobalRegistrator.register();
const previousActEnvironment: unknown = Reflect.get(
  globalThis,
  "IS_REACT_ACT_ENVIRONMENT",
);
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const { act, cleanup, render, renderHook } =
  await import("@testing-library/react");
const { useDebouncedCallback, useDebouncedValue } = await import("./effects");

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  cleanup();
  restoreRealTimers();
});

afterAll(async () => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", previousActEnvironment);
  await unregisterDomEnvironment();
});

describe("useDebouncedCallback", () => {
  test("debounces calls, keeps stable identity, and invokes latest callback", () => {
    const calls: string[] = [];
    const { result, rerender } = renderHook(
      ({ prefix }: { prefix: string }) =>
        useDebouncedCallback((value: string) => {
          calls.push(`${prefix}:${value}`);
        }, 200),
      { initialProps: { prefix: "v1" } },
    );

    const firstIdentity = result.current;

    act(() => {
      result.current("a");
    });
    expect(result.current.isPending()).toBe(true);

    rerender({ prefix: "v2" });
    expect(result.current).toBe(firstIdentity);

    act(() => {
      jest.advanceTimersByTime(200);
    });

    expect(calls).toEqual(["v2:a"]);
    expect(result.current.isPending()).toBe(false);
  });

  test("works cleanly under React StrictMode double mount/unmount", () => {
    const calls: string[] = [];
    let trigger: ((value: string) => void) | null = null;

    const Harness = () => {
      const debounced = useDebouncedCallback((value: string) => {
        calls.push(value);
      }, 150);
      trigger = debounced;
      return null;
    };

    const view = render(
      <StrictMode>
        <Harness />
      </StrictMode>,
    );

    act(() => {
      trigger?.("after-strict-remount");
    });
    act(() => {
      jest.advanceTimersByTime(150);
    });

    expect(calls).toEqual(["after-strict-remount"]);

    // Unmount cancels pending timer without implicit flush.
    act(() => {
      trigger?.("cancelled-on-unmount");
    });
    view.unmount();
    act(() => {
      jest.advanceTimersByTime(500);
    });
    expect(calls).toEqual(["after-strict-remount"]);
  });

  test("supports maxWait, cancel, and explicit flush", () => {
    const calls: number[] = [];
    const { result } = renderHook(() =>
      useDebouncedCallback((n: number) => calls.push(n), 100, { maxWait: 250 }),
    );

    act(() => {
      result.current(1);
      jest.advanceTimersByTime(80);
      result.current(2);
      jest.advanceTimersByTime(80);
      result.current(3);
      jest.advanceTimersByTime(90);
    });
    expect(calls).toEqual([3]);

    act(() => {
      result.current(4);
      result.current.flush();
    });
    expect(calls).toEqual([3, 4]);

    act(() => {
      result.current(5);
      result.current.cancel();
      jest.advanceTimersByTime(500);
    });
    expect(calls).toEqual([3, 4]);
  });
});

describe("useDebouncedValue", () => {
  test("returns initial value synchronously, delays updates, and cancels stale emit when reverting", () => {
    const { result, rerender } = renderHook(
      ({ value }: { value: string }) => useDebouncedValue(value, 200),
      { initialProps: { value: "initial" } },
    );

    expect(result.current).toBe("initial");

    rerender({ value: "transient" });
    expect(result.current).toBe("initial");

    // Reverting to current debounced value before timer expires cancels pending update.
    act(() => {
      jest.advanceTimersByTime(100);
    });
    rerender({ value: "initial" });
    act(() => {
      jest.advanceTimersByTime(300);
    });
    expect(result.current).toBe("initial");

    rerender({ value: "settled" });
    act(() => {
      jest.advanceTimersByTime(200);
    });
    expect(result.current).toBe("settled");
  });
});
