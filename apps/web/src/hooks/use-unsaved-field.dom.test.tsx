import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { cleanup, renderHook } = await import("@testing-library/react");
const router = await import("@tanstack/react-router");
const { pageWorkSettled, pageWorkUnderWay } =
  await import("@/lib/account/page-work");
const { openWorkNow } = await import("./open-work");
const { isTypedTextHeld } = await import("./typed-text");
const { useUnsavedEntry, useUnsavedField } =
  await import("./use-unsaved-field");

afterEach(() => cleanup());
afterAll(async () => await unregisterDomEnvironment());

const appRouter = router.createRouter({
  history: router.createMemoryHistory(),
  routeTree: router.createRootRoute(),
});
const wrapper = ({ children }: { children: ReactNode }) => (
  <router.RouterContextProvider router={appRouter}>
    {children}
  </router.RouterContextProvider>
);
const mountField = (initialProps: string | null) =>
  renderHook((text: string | null) => useUnsavedField(text), {
    initialProps,
    wrapper,
  });
const unsaved = () => [
  isTypedTextHeld(),
  openWorkNow().some((work) => work.isUnsaved()),
];

for (const isStored of [true, false]) {
  test(`a save counts as page work until it ends, and its text as unsaved ${isStored ? "until then" : "after a refusal too"}`, async () => {
    const field = mountField("typed");
    expect(unsaved()).toEqual([true, true]);
    const answer = Promise.withResolvers<boolean>();
    const saving = field.result.current(async () => await answer.promise);
    // At once: a sign-out in the same moment has to wait for it.
    expect([...pageWorkUnderWay()]).toEqual(["write"]);
    expect(unsaved()).toEqual([true, true]);

    answer.resolve(isStored);
    // Whoever waited for the page's work reads the answer before a redraw.
    await pageWorkSettled(AbortSignal.timeout(1000));
    expect([...pageWorkUnderWay()]).toEqual([]);
    expect(unsaved()).toEqual([!isStored, !isStored]);
    expect(await saving).toBe(isStored);
  });
}

test("text that only a button saves counts the same way", async () => {
  const entry = renderHook(() => useUnsavedEntry("typed"), { wrapper });
  expect(unsaved()).toEqual([true, true]);
  const answer = Promise.withResolvers<boolean>();
  const saving = entry.result.current.track(async () => await answer.promise);
  expect([...pageWorkUnderWay()]).toEqual(["write"]);
  expect(unsaved()).toEqual([true, true]);
  answer.resolve(true);
  await pageWorkSettled(AbortSignal.timeout(1000));
  // The row still shows the text; nothing has drawn it again.
  expect(unsaved()).toEqual([false, false]);
  expect(await saving).toBe(true);
});

test("text typed after a save counts as unsaved again, and no text never does", async () => {
  const field = mountField(null);
  expect(unsaved()).toEqual([false, false]);
  field.rerender("typed");
  await field.result.current(async () => await Promise.resolve(true));
  expect(unsaved()).toEqual([false, false]);
  field.rerender("typed on");
  expect(unsaved()).toEqual([true, true]);
  field.rerender(null);
  expect(unsaved()).toEqual([false, false]);
});
