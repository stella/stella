import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Result } from "better-result";
import { afterAll, afterEach, expect, jest, mock, spyOn, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";
import { rejectionOf } from "@stll/property-testing/rejection";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/knowledge" });
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { act, cleanup, renderHook, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { INLINE_FIELD_SAVE } = await import("./use-last-field-save");
const { useTextFieldSave, useTimedTextFieldSave } =
  await import("./use-text-field-save");
const { roleOptions } = await import("@/lib/auth-queries");
const { isTypedTextHeld } = await import("@/hooks/typed-text");
const { settleBeforeSessionChange } = await import("@/hooks/settle-open-work");
const { pageWorkSettled } = await import("@/lib/account/page-work");
const { releaseClientKeyedState } =
  await import("@/lib/account/query-client-state");
const visitors = new Set<InstanceType<typeof QueryClient>>();

afterEach(() => {
  cleanup();
  for (const visitor of visitors) {
    releaseClientKeyedState(visitor);
  }
  visitors.clear();
  mock.restore();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const FIELD = { field: "note", scopeId: "item-fields:1" };

const fieldActions = fc.array(
  fc.constantFrom(
    "type",
    "type",
    "accept",
    "refuse",
    "lose answer",
    "remote",
    "unmount",
    "reopen",
    "mine",
    "stored",
  ),
  { minLength: 12, maxLength: 26 },
);

const checkFieldHistory = async (actions: string[]) => {
  const client = new QueryClient();
  let server = { value: "Initial", updatedAt: "0" };
  let shown = server;
  let pending: string | null = null;
  let answer = "accept";
  let authorized: string | null = null;
  const unseen: string[] = [];
  let step = 0;
  const persist = async (next: string | null, revision?: string) => {
    const expected = revision ?? shown.updatedAt;
    return await client
      .getMutationCache()
      .build(client, {
        scope: { id: FIELD.scopeId },
        networkMode: "always",
        meta: { ...INLINE_FIELD_SAVE, draftRevision: expected },
        mutationFn: async ({ note }: { note: string | null }) => {
          if (answer === "refuse" || expected !== server.updatedAt) {
            throw new TypeError("Refused");
          }
          if (
            server.value.startsWith("Other ") &&
            authorized !== server.value
          ) {
            unseen.push(server.value);
          }
          server = { value: note ?? "", updatedAt: String(step) };
          if (answer === "lose answer") {
            throw new TypeError("Lost response");
          }
          return { updatedAt: server.updatedAt };
        },
      })
      .execute({ note: next });
  };
  const open = () =>
    renderHook(
      (source: typeof server) =>
        useTimedTextFieldSave({
          permissions: { clause: ["update"] },
          ...FIELD,
          ...source,
          failureTitle: "Save",
          persist,
          refresh: async () => undefined,
        }),
      {
        initialProps: shown,
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>
            <IntlProvider locale="en" messages={messages} timeZone="UTC">
              {children}
            </IntlProvider>
          </QueryClientProvider>
        ),
      },
    );
  let view: ReturnType<typeof open> | null = open();
  try {
    for (const action of actions) {
      step += 1;
      answer = action;
      if (action === "unmount") {
        view?.unmount();
        view = null;
      } else if (action === "reopen") {
        if (!view) {
          shown = server;
          view = open();
        }
      } else if (action === "remote") {
        server = { value: `Other ${step}`, updatedAt: String(step) };
      } else if (view) {
        const field = view.result.current;
        if (action === "type") {
          if (field.text === server.value) {
            authorized = field.text;
          }
          const text = `Mine ${step}`;
          pending = text;
          act(() => field.change(text));
        } else if (action === "stored") {
          if (field.choice) {
            act(() => field.choice?.take());
            pending = null;
          }
        } else {
          if (action === "mine" && field.choice) {
            authorized = field.choice.value;
          }
          await act(async () => {
            if (action === "mine") {
              field.choice?.keep();
            } else {
              field.save();
            }
            await pageWorkSettled(AbortSignal.timeout(1000));
          });
          shown = server;
          view.rerender(shown);
        }
      }
      expect(unseen).toEqual([]);
      if (server.value === pending) {
        pending = null;
      }
      if (pending !== null) {
        // While closed the only evidence of a draft is a fresh read of it.
        if (!view) {
          shown = server;
        }
        const probe = view ?? open();
        expect(probe.result.current.text).toBe(pending);
        if (!view) {
          probe.unmount();
        }
      }
    }
  } finally {
    view?.unmount();
    releaseClientKeyedState(client);
    client.clear();
  }
};

test("a field keeps the latest draft and replaces only a shown version", async () => {
  spyOn(stellaToast, "add").mockReturnValue("field-test-toast");
  await assertProperty(
    "a field keeps the latest draft and replaces only a shown version",
    fc.asyncProperty(fieldActions, checkFieldHistory),
    { numRuns: 50 },
  );
});

const mountField = (
  useField:
    typeof useTextFieldSave | typeof useTimedTextFieldSave = useTextFieldSave,
) => {
  const client = new QueryClient();
  visitors.add(client);
  let revision = 0;
  let settled = 0;
  const first = Promise.withResolvers<undefined>();
  const second = Promise.withResolvers<undefined>();
  const writes: (string | null)[] = [];
  let stored: string | null = "A";
  const toast = spyOn(stellaToast, "add").mockReturnValue("field-test-toast");
  const store = async ({ note }: { note: string | null }) => {
    writes.push(note);
    if (writes.length === 1) {
      await first.promise;
    } else if (writes.length === 2 && useField === useTimedTextFieldSave) {
      await second.promise;
    }
    stored = note;
    settled += 1;
    return { updatedAt: String(++revision) };
  };
  const submit = async (note: string | null, meta?: typeof INLINE_FIELD_SAVE) =>
    await client
      .getMutationCache()
      .build(client, {
        scope: { id: FIELD.scopeId },
        networkMode: "always",
        ...(meta && { meta: { ...meta, draftRevision: "initial" } }),
        mutationFn: store,
      })
      .execute({ note });
  const snapshot = (value: string) => ({
    value,
    updatedAt: String(value === stored ? revision : 0),
  });
  const open = (initialValue: string) =>
    renderHook(
      (source: ReturnType<typeof snapshot>) =>
        useField({
          permissions: { clause: ["update"] },
          ...FIELD,
          ...source,
          refresh: async () => undefined,
          failureTitle: "Failed to save",
          persist: async (next) => await submit(next, INLINE_FIELD_SAVE),
        }),
      {
        initialProps: snapshot(initialValue),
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
    second,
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
    editPermission: (canEdit: boolean) => {
      client.setQueryData(roleOptions.queryKey, canEdit ? "owner" : "intern");
      view.rerender(snapshot(stored ?? ""));
    },
    rerender: (value: string) => {
      if (value !== stored) {
        stored = value;
        revision += 1;
      }
      view.rerender(snapshot(value));
    },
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

test("typing a previously stored note after a server revert holds the new edit", async () => {
  const field = mountField(useTimedTextFieldSave);
  field.save("B");
  field.first.resolve(undefined);
  await waitFor(() => expect(field.read()).toBe("B"));
  await waitFor(() => expect(isTypedTextHeld()).toBe(false));
  field.rerender("B");
  field.rerender("A");
  field.type("B");
  expect(isTypedTextHeld()).toBe(true);
  field.second.resolve(undefined);
  field.blur();
  await waitFor(() => expect(field.settled()).toBe(2));
  expect(field.writes).toEqual(["B", "B"]);
  await waitFor(() => expect(isTypedTextHeld()).toBe(false));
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

test.each([
  { closed: true, role: "owner" },
  { closed: false, role: "intern" },
  { closed: true, role: "intern" },
  { closed: true, role: "missing" },
  { closed: true, role: "failed" },
] as const)(
  "a usage note checks the role when its sibling read finishes after %o",
  async ({ closed, role }) => {
    const client = new QueryClient();
    visitors.add(client);
    client.setQueryData(roleOptions.queryKey, "owner");
    const started = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const writes: string[] = [];
    const open = (field: string) =>
      renderHook(
        () =>
          useTextFieldSave({
            scopeId: FIELD.scopeId,
            field,
            value: null,
            updatedAt: "1",
            permissions: { clause: ["update"] },
            failureTitle: "Save",
            refresh: async () => {
              started.resolve(undefined);
              await release.promise;
              return {
                status: "success",
                data: { updatedAt: "2", usageNotes: null },
                error: null,
              };
            },
            persist: async () => {
              writes.push(field);
              return { updatedAt: String(1 + writes.length) };
            },
          }),
        {
          wrapper: ({ children }) => (
            <QueryClientProvider client={client}>
              <IntlProvider locale="en" messages={messages} timeZone="UTC">
                {children}
              </IntlProvider>
            </QueryClientProvider>
          ),
        },
      );
    const description = open("description");
    const note = open("usageNotes");
    act(() => {
      note.result.current.change("Private words");
      description.result.current.change("New description");
    });
    await act(async () => {
      await description.result.current.submit();
    });
    let result = Promise.resolve(false);
    await act(async () => {
      result = note.result.current.submit();
      await started.promise;
    });
    const revoked = role === "intern";
    if (closed) {
      note.unmount();
    }
    if (revoked) {
      client.setQueryData(roleOptions.queryKey, "intern");
    }
    if (role === "missing") {
      client.removeQueries({ queryKey: roleOptions.queryKey });
    }
    if (role === "failed") {
      client.setQueryData(roleOptions.queryKey, "intern");
      const failure = await rejectionOf(
        client.query({
          ...roleOptions,
          retry: false,
          staleTime: 0,
          queryFn: async () => {
            throw new TypeError("Unreadable");
          },
        }),
      );
      expect(failure).toBeInstanceOf(TypeError);
      expect(client.getQueryState(roleOptions.queryKey)?.status).toBe("error");
    }
    await act(async () => {
      release.resolve(undefined);
      await result;
    });
    expect(writes).toEqual(
      revoked ? ["description"] : ["description", "usageNotes"],
    );
    expect(await result).toBe(!revoked);
    expect(isTypedTextHeld()).toBe(revoked);
    if (!revoked) {
      return;
    }
    client.setQueryData(roleOptions.queryKey, "owner");
    const returned = closed ? open("usageNotes") : note;
    expect(returned.result.current.text).toBe("Private words");
    await act(async () => {
      await returned.result.current.submit();
    });
    expect(writes).toEqual(["description", "usageNotes"]);
  },
);

test("restoring permission never restarts the previous editing timer", async () => {
  const field = mountField(useTimedTextFieldSave);
  jest.useFakeTimers();
  try {
    field.type("Pending");
    field.editPermission(false);
    field.editPermission(true);
    await act(async () => {
      jest.advanceTimersByTime(1200);
    });
    expect(field.writes).toEqual([]);
    expect(field.text()).toBe("Pending");
    expect(isTypedTextHeld()).toBe(true);
  } finally {
    restoreRealTimers();
  }
  field.first.resolve(undefined);
  await act(async () => {
    field.blur();
    await pageWorkSettled(AbortSignal.timeout(1000));
  });
  expect(field.read()).toBe("Pending");
});

test("a refusal after a stored note retries the latest text before switching", async () => {
  const field = mountField(useTimedTextFieldSave);
  field.save("B");
  field.first.resolve(undefined);
  await waitFor(() => expect(isTypedTextHeld()).toBe(false));
  field.rerender("B");
  field.save("C");
  await waitFor(() => expect(field.writes).toEqual(["B", "C"]));
  field.second.reject(new TypeError("Connection lost"));
  await waitFor(() => expect(field.toast).toHaveBeenCalledTimes(1));
  expect(isTypedTextHeld()).toBe(true);
  await act(async () => {
    expect(await settleBeforeSessionChange(async () => field.read())).toEqual({
      type: "ran",
      result: "C",
    });
  });
  expect(field.writes).toEqual(["B", "C", "C"]);
  expect(isTypedTextHeld()).toBe(false);
});

test.each(["blur", "sign-out"])(
  "a reopened refused note retries on %s",
  async (action) => {
    const field = mountField(useTimedTextFieldSave);
    field.save("B");
    field.first.reject(new TypeError("Connection lost"));
    await waitFor(() => expect(field.toast).toHaveBeenCalledTimes(1));
    field.reopen("A");
    expect(field.text()).toBe("B");
    expect(isTypedTextHeld()).toBe(true);
    field.second.resolve(undefined);
    if (action === "blur") {
      field.blur();
    } else {
      await act(async () => {
        expect(
          await settleBeforeSessionChange(async () => field.read(), "sign-out"),
        ).toEqual({ type: "ran", result: "B" });
      });
    }
    await waitFor(() => expect(field.read()).toBe("B"));
    expect(field.writes).toEqual(["B", "B"]);
    await waitFor(() => expect(isTypedTextHeld()).toBe(false));
  },
);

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
