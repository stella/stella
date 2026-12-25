import { useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { createRecordedState } from "@/testing/recorded-state";

GlobalRegistrator.register();
const { act, cleanup, render } = await import("@testing-library/react");
const { useExternalSyncEffect } = await import("@stll/ui/effects");

afterEach(cleanup);
afterAll(async () => await unregisterDomEnvironment());

test("a read waits for the first state", async () => {
  const counter = createRecordedState<number>("The counter");
  const read = counter.read((count) => count);
  counter.record(0);
  expect(await read).toBe(0);
});

test("a read waits for the state it asks for, and gets the newest", async () => {
  const counter = createRecordedState<{
    count: number;
    increase: () => void;
  }>("The counter");
  const Counter = () => {
    const [count, setCount] = useState(0);
    useExternalSyncEffect(() => {
      counter.record({
        count,
        increase: () => setCount((current) => current + 1),
      });
    }, [count]);
    return null;
  };
  render(<Counter />);
  const second = counter.read(({ count }) => (count === 2 ? count : null));
  for (const count of [0, 1]) {
    const increase = await counter.read((state) =>
      state.count === count ? state.increase : null,
    );
    act(increase);
  }
  expect(await second).toBe(2);
});
