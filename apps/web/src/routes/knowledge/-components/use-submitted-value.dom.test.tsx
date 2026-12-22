import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { deferred } from "@stll/test-kit";

GlobalRegistrator.register({ url: "http://localhost:3000/knowledge" });
const { act, cleanup, renderHook } = await import("@testing-library/react");
const { useSubmittedValue } = await import("./use-submitted-value");

afterEach(() => cleanup());
afterAll(async () => await unregisterDomEnvironment());

const mountField = () => {
  const view = renderHook(({ stored }) => useSubmittedValue(stored), {
    initialProps: { stored: "A" },
  });
  return {
    shown: () => view.result.current.value,
    deliver: (stored: string) => view.rerender({ stored }),
    submit: async (value: string, write: () => Promise<unknown>) =>
      await view.result.current.submit(value, write),
  };
};
const accepted = async () => await Promise.resolve();

test("a submitted value shows until the stored one arrives, then follows it", async () => {
  const field = mountField();
  await act(async () => {
    await field.submit("B", accepted);
  });
  expect(field.shown()).toBe("B");
  field.deliver("B");
  field.deliver("C");
  expect(field.shown()).toBe("C");
});

test("a value read between two saves does not replace the later one", async () => {
  const field = mountField();
  const held = deferred<undefined>();
  let last: Promise<unknown> = Promise.resolve();
  await act(async () => {
    await field.submit("B", accepted);
    last = field.submit("A", async () => await held.promise);
  });
  field.deliver("B");
  expect(field.shown()).toBe("A");
  held.resolve(undefined);
  await act(async () => {
    await last;
  });
  field.deliver("A");
  expect(field.shown()).toBe("A");
});

test("a refused save returns to the stored value unless a later one is shown", async () => {
  const field = mountField();
  const refusal = deferred<undefined>();
  let first: Promise<unknown> = Promise.resolve();
  await act(async () => {
    first = field.submit("B", async () => await refusal.promise);
    await field.submit("C", accepted);
  });
  refusal.reject(new Error("Refused"));
  await act(async () => {
    await first;
  });
  expect(field.shown()).toBe("C");
  await act(async () => {
    await field.submit("D", async () => await Promise.reject(new Error("No")));
  });
  expect(field.shown()).toBe("A");
});
