import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({
  url: "http://localhost:3000/workspaces/matter-1/invoices/new",
});

const WORKSPACE = "matter-1";
const USER = "approver-1";

const requests: string[] = [];
const originalFetch = globalThis.fetch;
// Both pending-approval lists are unavailable.
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push(new URL(request.url).pathname);
    return new Response("unavailable", { status: 503 });
  },
  { preconnect: () => undefined },
);

const query = await import("@tanstack/react-query");
const { rootKeys } = await import("@/lib/auth-queries");
const { workspaceOptions } = await import("@/lib/workspaces/queries");
const { timeEntriesOptions } =
  await import("@/lib/workspaces/queries/time-entries");
const { prefetchPendingApprovals } = await import("./new-invoice-loader");

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

describe("prefetchPendingApprovals", () => {
  test("settles without rejecting when the pending-approval lists fail", async () => {
    const queryClient = new query.QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(rootKeys.role, "owner");

    await prefetchPendingApprovals({
      queryClient,
      userId: USER,
      workspaceId: WORKSPACE,
    });

    // The approver's lists were requested and failed, so the failure path ran.
    expect(
      queryClient.getQueryState(
        timeEntriesOptions(WORKSPACE, USER, { status: "submitted" }).queryKey,
      )?.status,
    ).toBe("error");
    expect(requests.some((path) => path.includes("/time-entries/"))).toBe(true);
  });

  for (const { name, lead, billingAccess, lists } of [
    {
      name: "the matter lead's prefetch reads the expenses and no time",
      lead: USER,
      billingAccess: true,
      lists: [`/v1/expenses/${WORKSPACE}`],
    },
    {
      name: "a lead without billing access prefetches nothing",
      lead: USER,
      billingAccess: false,
      lists: [],
    },
    {
      name: "a member who does not lead the matter prefetches nothing",
      lead: "lead-1",
      billingAccess: true,
      lists: [],
    },
  ]) {
    test(name, async () => {
      requests.length = 0;
      const queryClient = new query.QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity } },
      });
      queryClient.setQueryData(rootKeys.role, "member");
      queryClient.setQueryData<unknown>(rootKeys.activeMember, {
        role: "member",
        billingAccess,
      });
      queryClient.setQueryData<unknown>(workspaceOptions(WORKSPACE).queryKey, {
        leadUserId: lead,
      });

      await prefetchPendingApprovals({
        queryClient,
        userId: USER,
        workspaceId: WORKSPACE,
      });

      expect([...new Set(requests)]).toEqual(lists);
    });
  }
});
