import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { QueryKey } from "@tanstack/react-query";
import { afterAll, afterEach, beforeEach, expect, jest, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

GlobalRegistrator.register({ url: "https://app.example.test" });
Object.assign(import.meta.env, { VITE_API_URL: "https://api.example.test" });
afterAll(async () => {
  await unregisterDomEnvironment();
});

const { hashKey, QueryClient } = await import("@tanstack/react-query");
const { agentPermissionsOptions } =
  await import("@/features/chat/chat-agent-permissions");
const { roleOptions } = await import("@/lib/auth-queries");
const { detached } = await import("@/lib/detached");
const { workspaceMembersOptions } =
  await import("@/lib/workspaces/queries/workspace-members");
const { viewsOptions } = await import("@/lib/workspaces/queries/views");
const { Route: connectionsRoute } =
  await import("./_protected.settings/account.connections");
const { Route: viewRoute } =
  await import("./_protected.workspaces/$workspaceId/$viewId.index");

const PARTS_LIMIT_MS = 1500;
const user = { activeOrganizationId: "org-a", id: "user-a" };
const owner = { activeOrganizationId: "org-a", userId: "user-a" };
const params = {
  workspaceId: "00000000-0000-4000-8000-000000000001",
  viewId: "view-a",
};

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  restoreRealTimers();
});

const microtasks = async () => {
  for (let turn = 0; turn < 100; turn += 1) {
    await Promise.resolve();
  }
};

/** Runs a route's loader with every read answered but `queryKey`'s. */
const openPage = async ({
  answer,
  loader,
  queryKey,
}: {
  answer: () => Promise<unknown>;
  loader: unknown;
  queryKey: readonly unknown[];
}) => {
  if (typeof loader !== "function") {
    throw new TypeError("Expected a route loader");
  }
  const queryClient = new QueryClient();
  queryClient.setQueryData(roleOptions.queryKey, "owner");
  const asked: string[] = [];
  const answers = {
    query: async ({ queryKey: read }: { queryKey: QueryKey }) => {
      const key = hashKey(read);
      asked.push(key);
      if (key === hashKey(queryKey)) {
        return await answer();
      }
      return key === hashKey(viewsOptions(params.workspaceId).queryKey)
        ? [{ id: params.viewId, layout: { type: "overview" } }]
        : {};
    },
    infiniteQuery: async () =>
      await Promise.resolve({ pages: [], pageParams: [] }),
  };
  Object.assign(queryClient, answers);
  const page = { state: "loading" };
  const open = async () => {
    const [opened] = await Promise.allSettled([
      Reflect.apply(loader, undefined, [
        { context: { queryClient, user }, params },
      ]),
    ]);
    page.state = opened.status === "fulfilled" ? "open" : "failed";
  };
  detached(open(), "page-parts-loaders.test");
  await microtasks();
  expect(asked).toContain(hashKey(queryKey));
  return { page };
};

const never = async () => await Promise.withResolvers<undefined>().promise;

test("Connections opens when the role cannot be read", async () => {
  const { page } = await openPage({
    answer: async () => await Promise.reject(new Error("unavailable")),
    loader: connectionsRoute.options.loader,
    queryKey: roleOptions.queryKey,
  });
  expect(page.state).toBe("open");
});

test.each([
  {
    name: "Connections, whose permissions hang,",
    loader: connectionsRoute.options.loader,
    queryKey: agentPermissionsOptions(owner).queryKey,
  },
  {
    name: "a matter's overview, whose members hang,",
    loader: viewRoute.options.loader,
    queryKey: workspaceMembersOptions(params.workspaceId).queryKey,
  },
])("$name opens after the limit", async ({ loader, queryKey }) => {
  const { page } = await openPage({ answer: never, loader, queryKey });
  jest.advanceTimersByTime(PARTS_LIMIT_MS - 1);
  await microtasks();
  expect(page.state).toBe("loading");
  jest.advanceTimersByTime(1);
  await microtasks();
  expect(page.state).toBe("open");
});
