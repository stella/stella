import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/knowledge" });
const { cleanup, renderHook, waitFor } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { useClauseFieldSave } = await import("./use-clause-field-save");

afterEach(() => {
  cleanup();
  mock.restore();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const mountField = () => {
  const first = Promise.withResolvers<undefined>();
  const writes: (string | null)[] = [];
  let stored: string | null = "A";
  const refresh = mock(() => {});
  const toast = spyOn(stellaToast, "add").mockReturnValue("field-test-toast");
  const { result, rerender } = renderHook(
    (value) =>
      useClauseFieldSave({
        value,
        persist: async (next) => {
          writes.push(next);
          if (writes.length === 1) {
            await first.promise;
          }
          stored = next;
          return { data: {}, error: null };
        },
        onRefresh: refresh,
      }),
    {
      initialProps: "A",
      wrapper: ({ children }) => (
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          {children}
        </IntlProvider>
      ),
    },
  );
  return {
    first,
    writes,
    read: () => stored,
    save: result.current,
    rerender,
    refresh,
    toast,
  };
};

for (const [label, latest, expected] of [
  ["undo", "A", "A"],
  ["replacement", " C ", "C"],
  ["clear", "  ", null],
] as const) {
  test(`clause metadata persists the latest ${label} after a delayed save`, async () => {
    const field = mountField();
    field.save("B");
    if (label !== "undo") {
      field.save("intermediate");
    }
    field.save(latest);
    expect(field.writes).toEqual(["B"]);
    field.first.resolve(undefined);
    await waitFor(() => expect(field.refresh).toHaveBeenCalledTimes(2));
    expect(field.writes).toEqual(["B", expected]);
    expect(field.read()).toBe(expected);
    field.save(latest);
    expect(field.writes).toEqual(["B", expected]);
  });
}

test("a rejected save reports the failure and drains the latest intent, even an undo", async () => {
  const field = mountField();
  field.save("B");
  field.save("A");
  field.first.reject(new TypeError("Connection lost"));
  await waitFor(() => expect(field.refresh).toHaveBeenCalledTimes(1));
  expect(field.toast).toHaveBeenCalledTimes(1);
  expect(field.writes).toEqual(["B", "A"]);
  expect(field.read()).toBe("A");
});

test("a failed clause field save can be retried with identical text", async () => {
  const field = mountField();
  field.save("B");
  field.first.reject(new TypeError("Connection lost"));
  await waitFor(() => expect(field.toast).toHaveBeenCalledTimes(1));
  expect(field.refresh).not.toHaveBeenCalled();
  field.save("B");
  await waitFor(() => expect(field.refresh).toHaveBeenCalledTimes(1));
  expect(field.read()).toBe("B");
});

test("an external update invalidates an older field acknowledgement", async () => {
  const field = mountField();
  field.rerender("updated elsewhere");
  field.save("A");
  field.first.resolve(undefined);
  await waitFor(() => expect(field.refresh).toHaveBeenCalledTimes(1));
  expect(field.writes).toEqual(["A"]);
});

test("a server revert supersedes an earlier successful save", async () => {
  const field = mountField();
  field.save("B");
  field.first.resolve(undefined);
  await waitFor(() => expect(field.refresh).toHaveBeenCalledTimes(1));
  field.rerender("B");
  field.rerender("A");
  field.save("B");
  await waitFor(() => expect(field.refresh).toHaveBeenCalledTimes(2));
  expect(field.writes).toEqual(["B", "B"]);
});
