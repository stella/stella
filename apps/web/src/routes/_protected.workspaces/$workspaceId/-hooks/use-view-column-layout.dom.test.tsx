import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { WorkspaceView } from "@/lib/types";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
const { act, cleanup, renderHook, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { toSafeId } = await import("@/lib/safe-id");
const { viewsOptions } = await import("@/lib/workspaces/queries/views");
const { useViewColumnLayout } = await import("./use-view-column-layout");

afterEach(cleanup);
afterAll(unregisterDomEnvironment);

test("hiding a column sends that part alone and shows a colleague's newer sort", async () => {
  const workspaceId = Bun.randomUUIDv7();
  const view = {
    version: 1,
    createdAt: "2030-01-01T00:00:00.000Z",
    id: toSafeId<"workspaceView">(Bun.randomUUIDv7()),
    name: "Shared table",
    position: 0,
    layout: {
      version: 1,
      type: "table",
      filters: [],
      sorts: [],
      hiddenProperties: [],
      calculations: [],
      columnOrder: ["_name", "_kind"],
      columnPinning: [],
    },
  } satisfies WorkspaceView<"table">;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const { queryKey } = viewsOptions(workspaceId);
  // The colleague's sort reached the cache after this table rendered.
  const sorts = [{ propertyId: "_name", desc: true }];
  client.setQueryData(queryKey, [
    { ...view, layout: { ...view.layout, sorts } },
  ]);
  const answer = Promise.withResolvers<Response>();
  const bodies: unknown[] = [];
  const boundary = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        bodies.push(await request.json());
        return await answer.promise;
      },
      { preconnect: () => undefined },
    ),
  );
  try {
    const { result } = renderHook(
      () => useViewColumnLayout({ workspaceId, view }),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );
    act(() => result.current.onChange({ hidden: ["_kind"] }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies).toEqual([
      { layout: { type: "table", hiddenProperties: ["_kind"] } },
    ]);
    expect(client.getQueryData(queryKey)).toMatchObject([
      { layout: { hiddenProperties: ["_kind"], sorts } },
    ]);
  } finally {
    answer.resolve(Response.json({}));
    await waitFor(() => expect(client.isMutating()).toBe(0));
    boundary.mockRestore();
    client.clear();
  }
});
