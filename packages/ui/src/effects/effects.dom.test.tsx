import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const previousActEnvironment: unknown = Reflect.get(
  globalThis,
  "IS_REACT_ACT_ENVIRONMENT",
);
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const { act, cleanup, render, renderHook } =
  await import("@testing-library/react");
const {
  useHasMounted,
  useIsMounted,
  useKeyedState,
  useLatestCallback,
  useLayoutSyncEffect,
  useWholeCommitOnChange,
} = await import("./effects");
const { startTransition, useState } = await import("react");

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", previousActEnvironment);
  await unregisterDomEnvironment();
});

describe("useKeyedState", () => {
  test("starts over from its initial value when the key changes, in the same commit", () => {
    const seen: string[] = [];
    let setDraft: ((value: string) => void) | null = null;
    const Draft = ({ id }: { id: string }) => {
      const [draft, set] = useKeyedState(id, () => `draft of ${id}`);
      setDraft = set;
      seen.push(draft);
      return <output>{draft}</output>;
    };
    const { container, rerender } = render(<Draft id="a" />);
    act(() => {
      setDraft?.("edited a");
    });
    expect(container.textContent).toBe("edited a");
    seen.length = 0;
    rerender(<Draft id="b" />);
    expect(container.textContent).toBe("draft of b");
    // The stale draft of `a` is never rendered under key `b`.
    expect(seen).not.toContain("edited a");
  });

  test("only setters from the uninterrupted current visit can update keyed state", () => {
    const { result, rerender } = renderHook(
      (key: number) => useKeyedState(key, 0),
      { initialProps: 1 },
    );
    // Attempt every earlier writer at every step, including after returning
    // to the same key. Object.is distinguishes signed zero and equates NaN.
    const writers = [result.current[1]];
    let expected = 0;
    let previous = 1;
    let start = 0;
    for (const key of [1, 2, 1, 1, 0, -0, 0, Number.NaN, Number.NaN, 1]) {
      if (!Object.is(key, previous)) {
        start = writers.length;
        expected = 0;
      }
      previous = key;
      rerender(key);
      expect(result.current[0]).toBe(expected);
      writers.push(result.current[1]);
      for (const [index, write] of writers.entries()) {
        const current = index >= start;
        const next = expected + 1;
        act(() => write(next));
        if (current) {
          expected += 1;
        }
        expect(result.current[0]).toBe(expected);
        let invoked = false;
        act(() =>
          write((value) => {
            invoked = true;
            return value + 1;
          }),
        );
        expect(invoked).toBe(current);
        if (current) {
          expected += 1;
        }
        expect(result.current[0]).toBe(expected);
      }
    }
  });

  test("keeps one setter per visit and skips renders for an unchanged value", () => {
    const setters = new Set<unknown>();
    let renders = 0;
    let setCount: ((update: (count: number) => number) => void) | null = null;
    const Counter = ({ id }: { id: number }) => {
      const [count, set] = useKeyedState(id, 0);
      setters.add(set);
      setCount = set;
      renders += 1;
      return <output data-count={count} />;
    };
    const { container, rerender } = render(<Counter id={1} />);
    act(() => {
      setCount?.((count) => count + 1);
    });
    expect(container.querySelector("output")?.dataset["count"]).toBe("1");
    const before = renders;
    act(() => {
      setCount?.((count) => count);
    });
    // React may render once more before it bails out; it never commits a change.
    expect(renders - before).toBeLessThanOrEqual(1);
    expect(container.querySelector("output")?.dataset["count"]).toBe("1");
    expect(setters.size).toBe(1);
    rerender(<Counter id={2} />);
    expect(container.querySelector("output")?.dataset["count"]).toBe("0");
    expect(setters.size).toBe(2);
  });
});

describe("useLatestCallback", () => {
  test("keeps one identity and calls the latest function", () => {
    const callbacks = new Set<() => string>();
    const Holder = ({ label }: { label: string }) => {
      callbacks.add(useLatestCallback(() => label));
      return null;
    };
    const { rerender } = render(<Holder label="first" />);
    rerender(<Holder label="second" />);
    expect(callbacks.size).toBe(1);
    const [latest] = callbacks;
    expect(latest?.()).toBe("second");
  });
});

describe("useWholeCommitOnChange", () => {
  test("a callback acts for the new key as soon as a transition has shown it", async () => {
    const acted = Promise.withResolvers<string>();
    let open: (key: string) => void = () => {};
    const Probe = () => {
      const [key, setKey] = useState("first");
      open = setKey;
      const openKey = useLatestCallback(() => key);
      useWholeCommitOnChange(key);
      useLayoutSyncEffect(() => {
        if (key === "second") {
          // After the commit, before the browser's next task.
          queueMicrotask(() => {
            acted.resolve(openKey());
          });
        }
      }, [key, openKey]);
      return <output>{key}</output>;
    };
    render(<Probe />);
    // `act` would run the passive effects itself.
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", false);
    try {
      startTransition(() => {
        open("second");
      });
      expect(await acted.promise).toBe("second");
    } finally {
      Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    }
  });
});

describe("mount latches", () => {
  test("useHasMounted is false on the first render and true after the commit", () => {
    const seen: boolean[] = [];
    const Probe = () => {
      seen.push(useHasMounted());
      return null;
    };
    render(<Probe />);
    expect(seen.at(0)).toBe(false);
    expect(seen.at(-1)).toBe(true);
  });

  test("useIsMounted reports the mount and the unmount", () => {
    const probe: { isMounted: (() => boolean) | null } = { isMounted: null };
    const Probe = () => {
      probe.isMounted = useIsMounted();
      return null;
    };
    const { unmount } = render(<Probe />);
    expect(probe.isMounted?.()).toBe(true);
    unmount();
    expect(probe.isMounted?.()).toBe(false);
  });
});
