import type { PropsWithChildren } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Result } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { deferred } from "@stll/test-kit";

GlobalRegistrator.register({ url: "http://localhost:3000/knowledge" });
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { act, cleanup, renderHook, waitFor } =
  await import("@testing-library/react");
const { useSubmittedValue } = await import("./use-submitted-value");

afterEach(() => cleanup());
afterAll(async () => await unregisterDomEnvironment());

const TARGET = { scopeId: "item-fields:1", field: "name" };

const mountField = () => {
  const client = new QueryClient();
  const open = (initial: string) =>
    renderHook(({ stored }) => useSubmittedValue(stored, TARGET), {
      initialProps: { stored: initial },
      wrapper: ({ children }: PropsWithChildren) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
  let view = open("A");
  return {
    shown: () => view.result.current,
    deliver: (stored: string) => view.rerender({ stored }),
    reopen: (stored: string) => {
      view.unmount();
      view = open(stored);
    },
    submit: async (name: string, write: () => Promise<unknown>) =>
      await Result.tryPromise(
        async () =>
          await client
            .getMutationCache()
            .build(client, {
              scope: { id: TARGET.scopeId },
              networkMode: "always",
              mutationFn: write,
            })
            .execute({ name }),
      ),
  };
};
const accepted = async () => await Promise.resolve();

test("a submitted value shows until the stored one arrives, then follows it", async () => {
  const field = mountField();
  await act(async () => {
    await field.submit("B", accepted);
  });
  await waitFor(() => expect(field.shown()).toBe("B"));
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

test("a view opened during a save shows its value, then what is stored", async () => {
  const field = mountField();
  const held = deferred<undefined>();
  let save: Promise<unknown> = Promise.resolve();
  await act(async () => {
    save = field.submit("B", async () => await held.promise);
    await Promise.resolve();
  });
  field.reopen("A");
  expect(field.shown()).toBe("B");
  held.resolve(undefined);
  await act(async () => {
    await save;
  });
  field.reopen("C");
  expect(field.shown()).toBe("C");
});

test("a refused save returns to the stored value unless a later one is shown", async () => {
  const field = mountField();
  const refusal = deferred<undefined>();
  let saves: Promise<unknown> = Promise.resolve();
  await act(async () => {
    saves = Promise.all([
      field.submit("B", async () => await refusal.promise),
      field.submit("C", accepted),
    ]);
    await Promise.resolve();
  });
  await waitFor(() => expect(field.shown()).toBe("C"));
  refusal.reject(new Error("Refused"));
  await act(async () => {
    await saves;
  });
  expect(field.shown()).toBe("C");
  await act(async () => {
    await field.submit("D", async () => await Promise.reject(new Error("No")));
  });
  await waitFor(() => expect(field.shown()).toBe("A"));
});
