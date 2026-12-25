import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/time" });
const { act, cleanup, renderHook } = await import("@testing-library/react");
const { useImperativeHandle } = await import("react");
const { useQuickEntryMatter } = await import("./use-quick-entry-matter");

afterEach(() => cleanup());
afterAll(async () => {
  await unregisterDomEnvironment();
});

const first = {
  id: "matter-a",
  name: "Lease renewal",
  clientName: null,
  color: null,
};
const second = {
  id: "matter-b",
  name: "Share transfer",
  clientName: null,
  color: null,
};

for (const target of [second, null]) {
  test(`a dirty time entry keeps its original matter until a ${target === null ? "clear" : "switch"} is confirmed`, () => {
    const { result, rerender } = renderHook(
      ({ dirty }) => {
        const selection = useQuickEntryMatter();
        useImperativeHandle(selection.dirtyRef, () => dirty, [dirty]);
        return selection;
      },
      { initialProps: { dirty: false } },
    );
    act(() => result.current.request(first));
    expect(result.current.matter).toEqual(first);
    rerender({ dirty: true });
    act(() => result.current.request({ ...first }));
    expect(result.current.confirmation).toBeNull();
    act(() => result.current.request(target));
    expect(result.current.matter).toEqual(first);
    expect(result.current.confirmation).not.toBeNull();
    act(() => result.current.cancel());
    expect(result.current.matter).toEqual(first);
    expect(result.current.confirmation).toBeNull();
    act(() => result.current.request(target));
    act(() => result.current.confirmation?.discard());
    expect(result.current.matter).toEqual(target);
    expect(result.current.confirmation).toBeNull();
  });
}
