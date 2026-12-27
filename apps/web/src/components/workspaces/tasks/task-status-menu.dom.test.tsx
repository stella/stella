import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
const originalFetch = globalThis.fetch;
const { act, cleanup, renderHook, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { entitiesKeys } = await import("@/lib/workspaces/queries/entities");
const { taskKeys } = await import("@/lib/workspaces/queries/tasks");
const { useTaskStatusAction } = await import("./task-status-menu");

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});
afterAll(unregisterDomEnvironment);

test("a picked status refreshes that task and the lists, not other open items", async () => {
  const workspaceId = Bun.randomUUIDv7();
  const taskId = Bun.randomUUIDv7();
  const otherId = Bun.randomUUIDv7();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const readers = {
    task: taskKeys.detail(workspaceId, taskId),
    entity: entitiesKeys.detail(workspaceId, taskId),
    list: entitiesKeys.window({ workspaceId, filters: [], sorts: [] }),
    unrelated: entitiesKeys.detail(workspaceId, otherId),
  };
  for (const queryKey of Object.values(readers)) {
    client.setQueryData(queryKey, { seeded: true });
  }
  const writes: unknown[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | Request | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (
        request.method !== "PATCH" ||
        new URL(request.url).pathname !== `/v1/tasks/${workspaceId}`
      ) {
        return new Response(null, { status: 404 });
      }
      writes.push(await request.json());
      return Response.json({});
    },
    { preconnect: originalFetch.preconnect },
  );
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AuthenticatedUserProvider
          user={{
            id: "user",
            activeOrganizationId: "org",
            email: "member@example.test",
            name: "Member",
            image: null,
            preferredName: null,
            timezoneId: "UTC",
            wordEditShortcut: null,
          }}
        >
          {children}
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const { result } = renderHook(() => useTaskStatusAction(workspaceId), {
    wrapper,
  });
  const expectedUpdatedAt = "2026-01-01T00:00:00.000Z";
  const action = result.current(taskId, "open", expectedUpdatedAt);
  await act(async () => {
    action.submenu
      ?.find((option) => option.label === messages.tasks.statusValues.done)
      ?.onClick?.();
  });
  await waitFor(() =>
    expect(writes).toEqual([{ taskId, status: "done", expectedUpdatedAt }]),
  );
  await waitFor(() => expect(client.isMutating()).toBe(0));
  expect(
    Object.entries(readers).flatMap(([name, queryKey]) =>
      client.getQueryState(queryKey)?.isInvalidated ? [name] : [],
    ),
  ).toEqual(["task", "entity", "list"]);
  client.clear();
});
