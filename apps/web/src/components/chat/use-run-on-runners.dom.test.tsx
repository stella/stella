import { afterAll, afterEach, expect, test } from "bun:test";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

registerDomEnvironment({ url: "http://localhost:3000/chat" });
const previousFetch = globalThis.fetch;

const { cleanup, renderHook, waitFor } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { localAgentsSettings } =
  await import("@/__fixtures__/local-agents-settings");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { organizationSettingsOptions } =
  await import("@/queries/organization-settings");
const { usePrefetchRunOnRunners } = await import("./use-run-on-runners");

afterEach(() => {
  cleanup();
  globalThis.fetch = previousFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const MEMBER = {
  activeOrganizationId: "org-run-on",
  email: "member@example.test",
  id: "user-run-on",
  image: null,
  name: "Member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

test.each([
  ["enabled", 1],
  ["hidden", 0],
  ["unread", 1],
] as const)(
  "the read ahead of the composer is left out only for a member known not to use a computer: %s",
  async (localAgents, expected) => {
    const reads: string[] = [];
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        await Promise.resolve();
        const { pathname } = new URL(new Request(input, init).url);
        if (pathname.endsWith("/chat/local-runners")) {
          reads.push(pathname);
          return Response.json({ status: "enabled", runners: [] });
        }
        return Response.json({ message: "unavailable" }, { status: 503 });
      },
      { preconnect: previousFetch.preconnect },
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    if (localAgents !== "unread") {
      queryClient.setQueryData(
        organizationSettingsOptions({
          organizationId: MEMBER.activeOrganizationId,
          userId: MEMBER.id,
        }).queryKey,
        localAgentsSettings(localAgents),
      );
    }
    renderHook(
      () => {
        usePrefetchRunOnRunners(MEMBER.activeOrganizationId);
      },
      {
        wrapper: ({ children }) => (
          <QueryClientProvider client={queryClient}>
            <AuthenticatedUserProvider user={MEMBER}>
              {children}
            </AuthenticatedUserProvider>
          </QueryClientProvider>
        ),
      },
    );
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    expect(reads).toHaveLength(expected);
  },
);
