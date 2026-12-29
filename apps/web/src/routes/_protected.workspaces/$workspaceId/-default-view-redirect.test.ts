import { QueryClient } from "@tanstack/react-query";
import { isNotFound } from "@tanstack/react-router";
import { Result } from "better-result";
import { afterEach, describe, expect, mock, test } from "bun:test";

import { createTestState } from "@stll/test-state";

import type { ViewLayout, WorkspaceView } from "@/lib/types";

const state = createTestState({ file: import.meta.path, config: {} });
state.beforeAll(() => {
  state.setEnvIfAbsent("VITE_API_URL", "https://api.example.test");
});

const WORKSPACE_ID = "workspace-with-cached-views";
const VIEW_ID = "cached-overview";
const originalFetch = globalThis.fetch;

const OVERVIEW_LAYOUT = {
  filters: [],
  hiddenProperties: [],
  calculations: [],
  sorts: [],
  type: "overview",
  version: 1,
} as const satisfies ViewLayout;

const CACHED_VIEWS = [
  {
    version: 1,
    id: VIEW_ID,
    name: "Overview",
    layout: OVERVIEW_LAYOUT,
    position: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
  },
] satisfies WorkspaceView[];

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("default workspace view redirect", () => {
  test("reuses the route-prefetched view list", async () => {
    const { resolveDefaultWorkspaceViewTarget } =
      await import("./-default-view-redirect");
    const { viewsOptions } = await import("@/lib/workspaces/queries/views");
    const options = viewsOptions(WORKSPACE_ID);
    const queryClient = new QueryClient();
    queryClient.setQueryData(options.queryKey, CACHED_VIEWS);
    const fetchMock = mock(async () => {
      throw new Error("The cached view list should not be fetched again");
    });
    globalThis.fetch = Object.assign(fetchMock, {
      preconnect: originalFetch.preconnect,
    });

    const target = await resolveDefaultWorkspaceViewTarget({
      queryClient,
      workspaceId: WORKSPACE_ID,
    });

    expect(target).toEqual({
      to: "/workspaces/$workspaceId/$viewId",
      params: { workspaceId: WORKSPACE_ID, viewId: VIEW_ID },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("a copied task address", () => {
  const workspaceId = "019a0000-0000-7000-8000-000000000501";
  const task = "019a0000-0000-7000-8000-000000000502";
  const comment = "019a0000-0000-7000-8000-000000000503";
  const organizationId = "019a0000-0000-7000-8000-000000000504";

  test.each([403, 404])(
    "checks access again after a successful visit and maps %s to not found",
    async (status) => {
      const { loadTaskTarget } = await import("./-default-view-redirect");
      const queryClient = new QueryClient({
        defaultOptions: { queries: { staleTime: Infinity } },
      });
      const address = {
        queryClient,
        workspaceId,
        task,
        comment,
        organizationId,
      };
      let allowed = true;
      const read = mock(async () =>
        allowed
          ? Response.json({ name: "Review" })
          : Response.json(
              { code: "not_found", message: "Unavailable" },
              { status },
            ),
      );
      globalThis.fetch = Object.assign(read, {
        preconnect: originalFetch.preconnect,
      });
      expect(await loadTaskTarget(address)).toEqual({
        taskId: task,
        commentId: comment,
      });
      allowed = false;
      const result = await Result.tryPromise({
        try: async () => await loadTaskTarget(address),
        catch: (error: unknown) => error,
      });
      expect(result.isErr() && isNotFound(result.error)).toBe(true);
      expect(read).toHaveBeenCalledTimes(2);
    },
  );
});
