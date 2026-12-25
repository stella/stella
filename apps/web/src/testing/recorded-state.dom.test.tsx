import { useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { rejectionOf } from "@stll/property-testing/rejection";

import { createRecordedState } from "@/testing/recorded-state";

GlobalRegistrator.register();
const { act, cleanup, configure, getConfig, render } =
  await import("@testing-library/react");
const { useExternalSyncEffect } = await import("@stll/ui/effects");

const { asyncUtilTimeout } = getConfig();
afterEach(() => {
  configure({ asyncUtilTimeout });
  cleanup();
});
afterAll(async () => await unregisterDomEnvironment());

test("a read waits for the first state", async () => {
  const counter = createRecordedState<number>("The counter");
  const read = counter.read((count) => count);
  counter.record(0);
  expect(await read).toBe(0);
});

type Counted = { count: number; increase: () => void };

/** Renders a counter whose effect records it. */
const renderCounter = () => {
  const counter = createRecordedState<Counted>("The counter");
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
  return counter;
};

test("a read after an action never gets the state from before it", async () => {
  const counter = renderCounter();
  const { increase } = await counter.read((state) => state);
  // The pick takes any state: only the order of the records decides.
  const { count } = await counter.after(
    () => act(increase),
    (state) => state,
  );
  expect(count).toBe(1);
});

test("an action that records nothing gives no state", async () => {
  const counter = renderCounter();
  await counter.read((state) => state);
  // Nothing comes, so this wait always runs to its end.
  configure({ asyncUtilTimeout: 50 });
  expect(
    await rejectionOf(
      counter.after(
        () => undefined,
        ({ count }) => `count ${count}`,
      ),
    ),
  ).toMatchObject({
    message: expect.stringContaining("The counter is not recorded yet"),
  });
});

test("a pick is asked again until the state has what it looks for", async () => {
  const counter = renderCounter();
  const { increase } = await counter.read((state) => state);
  const two = counter.after(
    () => act(increase),
    ({ count }) => (count === 2 ? count : null),
  );
  await act(async () => {
    await Promise.resolve();
    increase();
  });
  expect(await two).toBe(2);
});

test("a second plain read is refused", async () => {
  const counter = renderCounter();
  await counter.read((state) => state);
  expect(await rejectionOf(counter.read((state) => state))).toMatchObject({
    message: expect.stringContaining("The counter was read before"),
  });
});

test("a pick that changes the state is refused, whatever it returns", async () => {
  const picks = [
    ({ count, increase }: Counted) => {
      act(increase);
      return `count ${count}`;
    },
    ({ increase }: Counted) => {
      act(increase);
      return panic("Not there yet");
    },
  ];
  for (const pick of picks) {
    expect(await rejectionOf(renderCounter().read(pick))).toMatchObject({
      message: expect.stringContaining("The counter changed while it was read"),
    });
  }
});
