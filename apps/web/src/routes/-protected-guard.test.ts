import { QueryClient } from "@tanstack/react-query";
import { expect, spyOn, test } from "bun:test";

import { activeChatRunsOptions } from "@/features/chat/active-runs";
import { groupedChatThreadsOptions } from "@/features/chat/grouped-threads-query";
import { roleOptions } from "@/lib/auth-queries";
import { aiAvailabilityOptions } from "@/lib/organization/ai-config-queries";
import { workspacesNavigationOptions } from "@/lib/workspaces/queries";
import {
  prefetchProtectedShell,
  startSignedInShellRequests,
} from "@/routes/-protected-guard";

test("the shared shell warms the member role without fetching route-owned settings", async () => {
  const queryClient = new QueryClient();
  const query = spyOn(queryClient, "query").mockResolvedValue("owner");
  const context = {
    queryClient,
    user: {
      id: "user-fixture",
      activeOrganizationId: "org-fixture",
      name: undefined,
      email: "member@example.test",
      image: null,
      preferredName: null,
      timezoneId: "UTC",
      wordEditShortcut: null,
    },
  };
  try {
    await prefetchProtectedShell({ context });
    expect(query.mock.calls.map(([options]) => options.queryKey)).toEqual([
      roleOptions.queryKey,
    ]);
  } finally {
    query.mockRestore();
    queryClient.clear();
  }
});

test("the signed-in guard starts the workspace navigation and sidebar queries with the shell's first wave, without waiting on them", () => {
  const queryClient = new QueryClient();
  const query = spyOn(queryClient, "query").mockResolvedValue(undefined);
  try {
    // Synchronous: the guard has started role + shell requests without awaiting any.
    startSignedInShellRequests({
      queryClient,
      organizationId: "org-fixture",
      userId: "user-fixture",
    });
    expect(query.mock.calls.map(([options]) => options.queryKey)).toEqual([
      roleOptions.queryKey,
      aiAvailabilityOptions({ organizationId: "org-fixture" }).queryKey,
      workspacesNavigationOptions({
        userId: "user-fixture",
        organizationId: "org-fixture",
      }).queryKey,
      activeChatRunsOptions({
        activeOrganizationId: "org-fixture",
        userId: "user-fixture",
      }).queryKey,
      groupedChatThreadsOptions({
        activeOrganizationId: "org-fixture",
        userId: "user-fixture",
      }).queryKey,
    ]);
  } finally {
    query.mockRestore();
    queryClient.clear();
  }
});
