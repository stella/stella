import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Result } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/knowledge" });
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { act, cleanup, renderHook, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { INLINE_FIELD_SAVE } = await import("./use-last-field-save");
const { useTextFieldSave } = await import("./use-text-field-save");

afterEach(() => {
  cleanup();
  mock.restore();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const FIELD = { field: "note", scopeId: "item-fields:1" };

const mountField = () => {
  const client = new QueryClient();
  let settled = 0;
  const first = Promise.withResolvers<undefined>();
  const writes: (string | null)[] = [];
  let stored: string | null = "A";
  const toast = spyOn(stellaToast, "add").mockReturnValue("field-test-toast");
  const store = async ({ note }: { note: string | null }) => {
    writes.push(note);
    if (writes.length === 1) {
      await first.promise;
    }
    stored = note;
    settled += 1;
  };
  const submit = async (note: string | null, meta?: typeof INLINE_FIELD_SAVE) =>
    await client
      .getMutationCache()
      .build(client, {
        scope: { id: FIELD.scopeId },
        networkMode: "always",
        ...(meta && { meta }),
        mutationFn: store,
      })
      .execute({ note });
  const open = (initialProps: string) =>
    renderHook(
      (value: string) =>
        useTextFieldSave({
          ...FIELD,
          value,
          failureTitle: "Failed to save",
          persist: async (next) => await submit(next, INLINE_FIELD_SAVE),
        }),
      {
        initialProps,
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>
            <IntlProvider locale="en" messages={messages} timeZone="UTC">
              {children}
            </IntlProvider>
          </QueryClientProvider>
        ),
      },
    );
  let view = open("A");
  return {
    first,
    writes,
    read: () => stored,
    settled: () => settled,
    text: () => view.result.current.text,
    type: (text: string) => act(() => view.result.current.change(text)),
    /** Types the text and leaves the field. */
    save: (text: string) => {
      act(() => view.result.current.change(text));
      act(() => view.result.current.save(text));
    },
    blur: () => act(() => view.result.current.save(view.result.current.text)),
    rerender: (value: string) => view.rerender(value),
    /** Leaves the view and opens it again on the value read since. */
    reopen: (value: string) => {
      view.unmount();
      view = open(value);
    },
    saveElsewhere: submit,
    toast,
  };
};

for (const [label, latest, expected] of [
  ["undo", "A", "A"],
  ["replacement", " C ", "C"],
  ["clear", "  ", null],
] as const) {
  test(`a field persists the latest ${label} after a delayed save`, async () => {
    const field = mountField();
    field.save("B");
    field.save("intermediate");
    field.save(latest);
    await waitFor(() => expect(field.writes).toEqual(["B"]));
    field.first.resolve(undefined);
    const writes = ["B", "intermediate", expected];
    await waitFor(() => expect(field.settled()).toBe(writes.length));
    expect(field.writes).toEqual(writes);
    expect(field.read()).toBe(expected);
    field.save(latest);
    expect(field.writes).toEqual(writes);
  });
}

test("a rejected save reports the failure and drains the latest intent, even an undo", async () => {
  const field = mountField();
  field.save("B");
  field.save("A");
  field.first.reject(new TypeError("Connection lost"));
  await waitFor(() => expect(field.settled()).toBe(1));
  expect(field.toast).toHaveBeenCalledTimes(1);
  expect(field.writes).toEqual(["B", "A"]);
  expect(field.read()).toBe("A");
});

test("a failed clause field save can be retried with identical text", async () => {
  const field = mountField();
  field.save("B");
  field.first.reject(new TypeError("Connection lost"));
  await waitFor(() => expect(field.toast).toHaveBeenCalledTimes(1));
  expect(field.settled()).toBe(0);
  field.save("B");
  await waitFor(() => expect(field.settled()).toBe(1));
  expect(field.read()).toBe("B");
});

test("an external update invalidates an older field acknowledgement", async () => {
  const field = mountField();
  field.rerender("updated elsewhere");
  field.save("A");
  field.first.resolve(undefined);
  await waitFor(() => expect(field.settled()).toBe(1));
  expect(field.writes).toEqual(["A"]);
});

test("a server revert supersedes an earlier successful save", async () => {
  const field = mountField();
  field.save("B");
  field.first.resolve(undefined);
  await waitFor(() => expect(field.settled()).toBe(1));
  field.rerender("B");
  field.rerender("A");
  field.save("B");
  await waitFor(() => expect(field.settled()).toBe(2));
  expect(field.writes).toEqual(["B", "B"]);
});

test("a refreshed value never replaces what the person is still typing", async () => {
  const field = mountField();
  field.type("B");
  field.save("B");
  field.type("B and more");
  await act(async () => field.first.resolve(undefined));
  field.rerender("B");
  expect(field.text()).toBe("B and more");
  field.save("B and more");
  await waitFor(() => expect(field.read()).toBe("B and more"));
  expect(field.writes).toEqual(["B", "B and more"]);
});

test("a saved field keeps its typed spacing when the stored value arrives", async () => {
  const field = mountField();
  field.type("Notice ");
  field.save("Notice ");
  await act(async () => field.first.resolve(undefined));
  field.rerender("Notice");
  expect(field.text()).toBe("Notice ");
});

test("an untouched field shows another member's change and does not write the older one back", async () => {
  const field = mountField();
  field.rerender("Changed by a colleague");
  expect(field.text()).toBe("Changed by a colleague");
  field.blur();
  await Promise.resolve();
  expect(field.writes).toEqual([]);
});

test("a field typed back to its stored text follows a colleague's later change", async () => {
  const field = mountField();
  field.type("A and more");
  field.type("A");
  field.blur();
  field.rerender("Changed by a colleague");
  expect(field.text()).toBe("Changed by a colleague");
  field.blur();
  await Promise.resolve();
  expect(field.writes).toEqual([]);
});

test("a refused save keeps the typed text through a refresh", async () => {
  const field = mountField();
  field.type("B");
  field.save("B");
  field.first.reject(new TypeError("Connection lost"));
  await waitFor(() => expect(field.toast).toHaveBeenCalledTimes(1));
  field.rerender("Changed by a colleague");
  expect(field.text()).toBe("B");
});

test("a field reopened during a save shows the submitted text and stores an undo after it", async () => {
  const field = mountField();
  field.save("B");
  field.reopen("A");
  expect(field.text()).toBe("B");
  field.save("A");
  await waitFor(() => expect(field.writes).toEqual(["B"]));
  field.first.resolve(undefined);
  await waitFor(() => expect(field.settled()).toBe(2));
  expect(field.writes).toEqual(["B", "A"]);
  expect(field.read()).toBe("A");
  field.rerender("Changed by a colleague");
  expect(field.text()).toBe("Changed by a colleague");
});

test("an edit after reopening is stored after one the earlier view still queued", async () => {
  const field = mountField();
  field.save("B");
  field.save("C");
  field.reopen("A");
  field.save("D");
  field.first.resolve(undefined);
  await waitFor(() => expect(field.settled()).toBe(3));
  expect(field.read()).toBe("D");
});

test("a field reopened on a value read before its last save still stores an undo", async () => {
  const field = mountField();
  field.save("B");
  field.first.resolve(undefined);
  await waitFor(() => expect(field.settled()).toBe(1));
  field.reopen("A");
  field.blur();
  expect(field.writes).toEqual(["B"]);
  field.save("A");
  await waitFor(() => expect(field.read()).toBe("A"));
});

test("a refused text is still there after reopening and can be sent again", async () => {
  const field = mountField();
  field.save("B");
  field.first.reject(new TypeError("Connection lost"));
  await waitFor(() => expect(field.toast).toHaveBeenCalledTimes(1));
  field.reopen("A");
  expect(field.text()).toBe("B");
  field.blur();
  await waitFor(() => expect(field.read()).toBe("B"));
});

test("a text refused in another view does not become this field's draft", async () => {
  const field = mountField();
  const elsewhere = Result.tryPromise(
    async () => await field.saveElsewhere("B"),
  );
  field.first.reject(new TypeError("Connection lost"));
  expect((await elsewhere).isErr()).toBe(true);
  field.reopen("A");
  expect(field.text()).toBe("A");
});
