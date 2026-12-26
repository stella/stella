import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { rejectionOf } from "@stll/property-testing/rejection";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { act, cleanup, renderHook, waitFor } =
  await import("@testing-library/react");
const { MutationCache, QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { useIdempotentMutation } = await import("./use-idempotent-mutation");
const { useObservedMutationState } =
  await import("./use-observed-mutation-state");

const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");

afterEach(cleanup);
afterAll(unregisterDomEnvironment);

test("create mutation retries retain the key and success starts a new intent", async () => {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: 1, retryDelay: 0 } },
  });
  const sent: string[] = [];
  let fail = true;
  const { result } = renderHook(
    () =>
      useIdempotentMutation({
        mutationFn: async (_name: string, request) => {
          sent.push(request.headers["Idempotency-Key"]);
          if (fail) {
            fail = false;
            throw new TypeError("transport failed");
          }
          return "created";
        },
      }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  await act(async () => {
    await result.current.mutateAsync("Matter");
  });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(sent).toHaveLength(2);
  expect(sent.at(0)).toBe(sent.at(1));
  await act(async () => {
    await result.current.mutateAsync("Matter");
  });
  expect(sent.at(2)).not.toBe(sent.at(1));

  client.clear();
});

test("a file keeps its key through retries and when picked again; another file gets its own", async () => {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: 1, retryDelay: 0 } },
  });
  const keys: string[] = [];
  const { result } = renderHook(
    () =>
      useIdempotentMutation({
        mutationFn: async (_input: { file: File }, request) => {
          keys.push(request.headers["Idempotency-Key"]);
          await Promise.resolve();
          throw new TypeError("transport failed");
        },
      }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  const upload = async (content: string) => {
    const file = new File([content], "letterhead.docx");
    await act(async () => {
      expect(
        await rejectionOf(result.current.mutateAsync({ file })),
      ).toMatchObject({ message: "transport failed" });
    });
  };
  await upload("first");
  await upload("first");
  await upload("other");
  expect(keys).toHaveLength(6);
  expect(new Set(keys.slice(0, 4)).size).toBe(1);
  expect(new Set(keys.slice(4)).size).toBe(1);
  expect(keys.at(4)).not.toBe(keys.at(0));
  client.clear();
});

test("overlapping submissions and a later automatic retry keep the captured key", async () => {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: 1, retryDelay: 0 } },
  });
  const releaseFirst = Promise.withResolvers<undefined>();
  const keys: string[] = [];
  const callbackVariables: string[] = [];
  const { result } = renderHook(
    () =>
      useIdempotentMutation({
        mutationFn: async (_name: string, request) => {
          keys.push(request.headers["Idempotency-Key"]);
          if (keys.length === 1) {
            await releaseFirst.promise;
            throw new TypeError("first transport failed");
          }
          return "created";
        },
        onSuccess: (_data, variables) => {
          callbackVariables.push(variables);
        },
      }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  const first = result.current.mutateAsync("Matter");
  const second = result.current.mutateAsync("Matter");
  await waitFor(() => expect(keys).toHaveLength(1));
  await act(async () => {
    releaseFirst.resolve(undefined);
    await Promise.all([first, second]);
  });
  expect(keys).toHaveLength(3);
  expect(new Set(keys).size).toBe(1);
  expect(callbackVariables).toEqual(["Matter", "Matter"]);
  expect(result.current.variables).toBe("Matter");
  await act(async () => {
    await result.current.mutateAsync("Matter");
  });
  expect(keys.at(-1)).not.toBe(keys.at(0));
  client.clear();
});

test("failed submit keys belong to the hook's resource scope", async () => {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  const keys: string[] = [];
  const { result, rerender } = renderHook(
    ({ scope }: { scope: string }) =>
      useIdempotentMutation({
        idempotencyScope: scope,
        mutationFn: async (_name: string, request) => {
          keys.push(request.headers["Idempotency-Key"]);
          throw new TypeError("transport failed");
        },
      }),
    {
      initialProps: { scope: "matter-a" },
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  await act(async () => {
    expect(await rejectionOf(result.current.mutateAsync("Task"))).toMatchObject(
      { name: "TypeError", message: "transport failed" },
    );
  });
  rerender({ scope: "matter-b" });
  await act(async () => {
    expect(await rejectionOf(result.current.mutateAsync("Task"))).toMatchObject(
      { name: "TypeError", message: "transport failed" },
    );
  });
  rerender({ scope: "matter-a" });
  await act(async () => {
    expect(await rejectionOf(result.current.mutateAsync("Task"))).toMatchObject(
      { name: "TypeError", message: "transport failed" },
    );
  });
  expect(keys.at(0)).not.toBe(keys.at(1));
  expect(keys.at(0)).toBe(keys.at(2));
  const failedKey = keys.at(-1);
  act(() => result.current.reset());
  await act(async () => {
    expect(await rejectionOf(result.current.mutateAsync("Task"))).toMatchObject(
      { name: "TypeError", message: "transport failed" },
    );
  });
  expect(keys.at(-1)).not.toBe(failedKey);
  client.clear();
});

test("mutation state observers see original submitted variables through pending and completed creates", async () => {
  const client = new QueryClient();
  const response = Promise.withResolvers<string>();
  const variables = { targetIds: ["claim-1"] };
  const { result } = renderHook(
    () => ({
      create: useIdempotentMutation({
        mutationKey: ["observed-create"],
        mutationFn: async (_variables: typeof variables, _request) =>
          await response.promise,
      }),
      states: useObservedMutationState({
        filters: { mutationKey: ["observed-create"] },
        select: (state) => ({
          variables: state.variables,
          status: state.status,
        }),
      }),
    }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  const pending = result.current.create.mutateAsync(variables);
  await waitFor(() =>
    expect(result.current.states.at(0)?.status).toBe("pending"),
  );
  expect(result.current.states.at(0)?.variables).toBe(variables);
  await act(async () => {
    response.resolve("created");
    await pending;
  });
  await waitFor(() =>
    expect(result.current.states.at(0)?.status).toBe("success"),
  );
  expect(result.current.states.at(0)?.variables).toBe(variables);
  client.clear();
});

test("failed submit intents stay with their authenticated principal and organization", async () => {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  let organization = "organization-a";
  const keys: string[] = [];
  const { result, rerender } = renderHook(
    () =>
      useIdempotentMutation({
        mutationFn: async (_name: string, request) => {
          keys.push(request.headers["Idempotency-Key"]);
          throw new TypeError("transport failed");
        },
      }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>
          <AuthenticatedUserProvider
            user={{
              id: "user",
              activeOrganizationId: organization,
              email: "user@example.com",
              image: null,
              name: "User",
              preferredName: null,
              timezoneId: "Europe/Prague",
              wordEditShortcut: null,
            }}
          >
            {children}
          </AuthenticatedUserProvider>
        </QueryClientProvider>
      ),
    },
  );
  await act(async () => {
    expect(
      await rejectionOf(result.current.mutateAsync("Matter")),
    ).toMatchObject({ name: "TypeError", message: "transport failed" });
  });
  organization = "organization-b";
  rerender();
  await act(async () => {
    expect(
      await rejectionOf(result.current.mutateAsync("Matter")),
    ).toMatchObject({ name: "TypeError", message: "transport failed" });
  });
  organization = "organization-a";
  rerender();
  await act(async () => {
    expect(
      await rejectionOf(result.current.mutateAsync("Matter")),
    ).toMatchObject({ name: "TypeError", message: "transport failed" });
  });
  expect(keys.at(0)).not.toBe(keys.at(1));
  expect(keys.at(0)).toBe(keys.at(2));
  client.clear();
});

test("identical intents capture their shared key before asynchronous onMutate work", async () => {
  const client = new QueryClient();
  const releaseFirst = Promise.withResolvers<undefined>();
  let preparationCount = 0;
  const keys: string[] = [];
  const { result } = renderHook(
    () =>
      useIdempotentMutation({
        onMutate: async () => {
          preparationCount += 1;
          if (preparationCount === 1) {
            await releaseFirst.promise;
          }
        },
        mutationFn: async (_name: string, request) => {
          keys.push(request.headers["Idempotency-Key"]);
          return "created";
        },
      }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  const first = result.current.mutateAsync("Matter");
  await act(async () => {
    await result.current.mutateAsync("Matter");
  });
  expect(keys).toHaveLength(1);
  await act(async () => {
    releaseFirst.resolve(undefined);
    await first;
  });
  expect(keys).toHaveLength(2);
  expect(keys.at(0)).toBe(keys.at(1));
  client.clear();
});

test.each([
  { before: true, after: true },
  { before: true, after: false },
  { before: false, after: true },
])(
  "optimistic work belongs to the submission across a cache delay (onMutate: $before to $after)",
  async ({ before, after }) => {
    const started = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const client = new QueryClient({
      mutationCache: new MutationCache({
        onMutate: async () => {
          started.resolve(undefined);
          await release.promise;
        },
      }),
    });
    const events: string[] = [];
    const { result, rerender } = renderHook(
      ({ matter, optimistic }: { matter: string; optimistic: boolean }) =>
        useIdempotentMutation({
          mutationKey: ["create-task"],
          idempotencyScope: matter,
          mutationFn: async (name: string, _request) => {
            events.push(`send ${name} in ${matter}`);
            return name;
          },
          ...(optimistic
            ? {
                onMutate: (name: string) => {
                  events.push(`predict ${name} in ${matter}`);
                  return matter;
                },
              }
            : {}),
          onSuccess: (_data, name, origin) => {
            events.push(`saved ${name} in ${matter} from ${String(origin)}`);
          },
        }),
      {
        initialProps: { matter: "A", optimistic: before },
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );
    const first = result.current.mutateAsync("Task");
    await started.promise;
    rerender({ matter: "B", optimistic: after });
    await act(async () => {
      release.resolve(undefined);
      await first;
    });
    expect(events).toEqual([
      ...(before ? ["predict Task in A"] : []),
      "send Task in A",
      before ? "saved Task in A from A" : "saved Task in A from undefined",
    ]);
    client.clear();
  },
);

test.each([true, false])(
  "completion stays with the submitting matter across a scope change (success: %s)",
  async (succeeds) => {
    const client = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    });
    const started = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const events: string[] = [];
    const { result, rerender } = renderHook(
      ({ matter }: { matter: string }) =>
        useIdempotentMutation({
          idempotencyScope: matter,
          mutationFn: async (name: string, _request) => {
            started.resolve(undefined);
            await release.promise;
            if (!succeeds) {
              throw new TypeError("refused");
            }
            return name;
          },
          onMutate: () => matter,
          onSuccess: (_data, name, origin) => {
            events.push(`saved ${name} in ${matter} from ${String(origin)}`);
          },
          onError: (_error, name, origin) => {
            events.push(`failed ${name} in ${matter} from ${String(origin)}`);
          },
          onSettled: (_data, _error, name, origin) => {
            events.push(`settled ${name} in ${matter} from ${String(origin)}`);
          },
        }),
      {
        initialProps: { matter: "A" },
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );
    const first = result.current.mutateAsync("Task");
    await started.promise;
    rerender({ matter: "B" });
    await act(async () => {
      release.resolve(undefined);
      if (succeeds) {
        expect(await first).toBe("Task");
      } else {
        expect(await rejectionOf(first)).toMatchObject({ message: "refused" });
      }
    });
    expect(events).toEqual([
      succeeds ? "saved Task in A from A" : "failed Task in A from A",
      "settled Task in A from A",
    ]);
    client.clear();
  },
);
