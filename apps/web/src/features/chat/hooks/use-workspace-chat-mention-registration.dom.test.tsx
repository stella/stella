import type { PropsWithChildren } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { REALTIME_EVENT_TYPE, RESOURCE_TYPE } from "@stll/api-contract";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { createTestState } from "@stll/test-state";

import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({ url: "https://app.example.test" });
Object.assign(import.meta.env, { VITE_API_URL: "https://api.example.test" });
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} = await import("@tanstack/react-router");
const { act, cleanup, renderHook } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const messages = (await import("@/i18n/langs/en.json")).default;
const { ChatEditorProvider, useChatEditorManager } =
  await import("@/components/chat-editor-provider");
const { getWorkspaceRealtimeQueryActions } =
  await import("@/lib/workspace-realtime");
const { applyWorkspaceRealtimeQueryActions } =
  await import("@/lib/workspace-sse");
const { viewsOptions } = await import("@/lib/workspaces/queries/views");
const { useWorkspaceChatMentionRegistration } =
  await import("./use-workspace-chat-mention-registration");

const { env } = await import("@/env");
const deployment = createTestState({ file: import.meta.path, config: env });
const { useGlobalChatMentionRegistration } =
  await import("./use-global-chat-mention-registration");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");

const WORKSPACE_ID = "00000000-0000-7000-8000-000000000071";
const FILE_ID = toSafeId<"entity">("00000000-0000-7000-8000-000000000072");

afterEach(cleanup);
afterAll(unregisterDomEnvironment);

const editorFor = (client: InstanceType<typeof QueryClient>) => {
  // Unsent text holds the page through the router.
  const router = createRouter({
    history: createMemoryHistory(),
    routeTree: createRootRoute(),
    isServer: false,
  });
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <RouterContextProvider router={router}>
          <FormattingProvider locale="en" timeZone="UTC">
            <AuthenticatedUserProvider
              user={{
                ...MEMBER_SESSION.user,
                activeOrganizationId:
                  MEMBER_SESSION.session.activeOrganizationId,
                image: null,
                preferredName: null,
                wordEditShortcut: null,
              }}
            >
              <ChatEditorProvider>{children}</ChatEditorProvider>
            </AuthenticatedUserProvider>
          </FormattingProvider>
        </RouterContextProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  return wrapper;
};

for (const enabled of [false, true]) {
  test(`global mentions follow decision search availability (${String(enabled)})`, async () => {
    deployment.setEnv("DEV", "");
    deployment.setConfig("VITE_PUBLIC_LAW_ENABLED", enabled);
    const client = new QueryClient();
    const searches: unknown[] = [];
    const transport = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init);
          searches.push({
            path: new URL(request.url).pathname,
            body: await request.json(),
          });
          return Response.json({ hits: [] });
        },
        { preconnect: () => undefined },
      ),
    );
    try {
      const { result } = renderHook(
        () => {
          useGlobalChatMentionRegistration();
          return useChatEditorManager();
        },
        { wrapper: editorFor(client) },
      );
      const query = "22 Cdo 2653/2012";
      const outcome = await act(
        async () => await result.current.searchMentionItems(query),
      );
      expect(outcome.failures).toEqual([]);
      expect(searches).toEqual(
        enabled
          ? [
              {
                path: expect.stringMatching(/\/case\/decisions\/search$/u),
                body: expect.objectContaining({
                  query,
                  country: expect.any(String),
                }),
              },
            ]
          : [],
      );
    } finally {
      cleanup();
      transport.mockRestore();
      client.clear();
    }
  });
}

test("a file search asked again after a file change reads the files again", async () => {
  const searches: string[] = [];
  const transport = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        searches.push(new URL(new Request(input, init).url).pathname);
        return Response.json({ items: [], nextCursor: null });
      },
      { preconnect: () => undefined },
    ),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(viewsOptions(WORKSPACE_ID).queryKey, []);
  const { result } = renderHook(
    () => {
      useWorkspaceChatMentionRegistration(WORKSPACE_ID);
      return useChatEditorManager();
    },
    { wrapper: editorFor(client) },
  );
  const search = async () =>
    await act(async () => await result.current.searchMentionItems("lease"));
  try {
    expect((await search()).failures).toEqual([]);
    expect(searches).toHaveLength(1);
    await search();
    expect(searches).toHaveLength(1);

    applyWorkspaceRealtimeQueryActions(
      client,
      getWorkspaceRealtimeQueryActions(
        {
          type: REALTIME_EVENT_TYPE.RESOURCE_UPDATED,
          resource: { type: RESOURCE_TYPE.ENTITY, id: FILE_ID },
        },
        { workspaceId: WORKSPACE_ID, queryClient: client },
      ),
    );
    expect((await search()).failures).toEqual([]);
    expect(searches).toHaveLength(2);
  } finally {
    cleanup();
    transport.mockRestore();
    client.clear();
  }
});
