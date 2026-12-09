import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { act, cleanup, renderHook, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { useCreateWorkspace } = await import("@/lib/workspaces/mutations");

const originalFetch = globalThis.fetch;
const clients: InstanceType<typeof QueryClient>[] = [];

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  for (const client of clients.splice(0)) {
    client.clear();
  }
});
afterAll(unregisterDomEnvironment);

test("matter creation takes the server's id and retries under one replay key", async () => {
  const serverId = toSafeId<"workspace">(
    "00000000-0000-4000-8000-0000000000a1",
  );
  const requests: Request[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(request);
      if (requests.length === 1) {
        // The first answer is lost on the way back.
        throw new TypeError("Failed to fetch");
      }
      return Response.json({ id: serverId });
    },
    { preconnect: originalFetch.preconnect },
  );
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: 1, retryDelay: 0 } },
  });
  clients.push(client);
  const { result } = renderHook(useCreateWorkspace, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  await act(async () => {
    await result.current.mutateAsync({ name: "Review matter" });
  });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));

  expect(result.current.data?.id).toBe(serverId);
  expect(requests).toHaveLength(2);
  const keys = requests.map((request) =>
    request.headers.get("Idempotency-Key"),
  );
  expect(keys.at(0)).toBeString();
  expect(keys.at(1)).toBe(keys.at(0));
  const body: unknown = await requests.at(1)?.json();
  // The server owns the id and the documents column's default name.
  expect(body).toEqual({ name: "Review matter" });
});
