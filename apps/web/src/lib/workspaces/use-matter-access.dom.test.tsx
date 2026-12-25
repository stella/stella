import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000" });

const LISTED = "00000000-0000-4000-8000-000000000001";
const ARCHIVED = "00000000-0000-4000-8000-000000000002";
const ENDED = "00000000-0000-4000-8000-000000000003";
const UNREADABLE = "00000000-0000-4000-8000-000000000004";
const REFUSED_FOR_NOW = "00000000-0000-4000-8000-000000000005";
const STILL_READING = "00000000-0000-4000-8000-000000000006";

const failure = (status: number) => Response.json({ message: "" }, { status });
const matterAnswers: Readonly<
  Record<string, () => Response | Promise<Response>>
> = {
  [ARCHIVED]: () => Response.json({ id: ARCHIVED, name: "Tenancy file" }),
  [ENDED]: () => failure(404),
  [UNREADABLE]: () => failure(503),
  [REFUSED_FOR_NOW]: () => failure(403),
  [STILL_READING]: async () => await Promise.withResolvers<Response>().promise,
};

let list = Promise.withResolvers<Response>();
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith("/workspaces/navigation")) {
      return await list.promise;
    }
    const id = url.pathname.split("/").findLast((part) => part !== "") ?? "";
    const answer = matterAnswers[id];
    if (answer === undefined) {
      throw new Error(`Unexpected request: ${url.pathname}`);
    }
    return await answer();
  },
  { preconnect: originalFetch.preconnect },
);

const { act, cleanup, renderHook, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { useForgetEndedMatters, useMatterAccess } =
  await import("./use-matter-access");
const { removeMatterQueries } = await import("./delete-matter-queries");
const { workspacesNavigationOptions } = await import("./queries");

beforeEach(() => {
  list = Promise.withResolvers<Response>();
});
afterEach(async () => {
  await act(async () => cleanup());
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const mount = (
  workspaceIds: readonly string[] = [
    LISTED,
    ARCHIVED,
    ENDED,
    UNREADABLE,
    REFUSED_FOR_NOW,
    LISTED,
  ],
) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const ended: string[] = [];
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(
    () =>
      useMatterAccess({
        caller: { organizationId: "organization", userId: "user" },
        workspaceIds,
        onEnded: (endedIds) => {
          ended.push(...endedIds);
        },
      }),
    { wrapper },
  );
  return { client, ended, result };
};

test("names only matters the reader can open and forgets only missing ones", async () => {
  const { client, ended, result } = mount();
  expect(result.current.size).toBe(0);

  await act(async () => {
    list.resolve(
      Response.json({
        items: [],
        nextCursor: null,
        workspaces: [
          {
            id: LISTED,
            name: "Lease review",
            lastActivityAt: "2026-11-01T12:00:00.000Z",
          },
        ],
        features: { timeBilling: false },
      }),
    );
  });

  await waitFor(() => expect(ended).toEqual([ENDED]));
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(Object.fromEntries(result.current)).toEqual({
    [LISTED]: "Lease review",
    [ARCHIVED]: "Tenancy file",
  });
  expect(ended).toEqual([ENDED]);
});

test("forgets a matter that closes while its first read is on its way", async () => {
  const { client, ended, result } = mount([STILL_READING]);
  await act(async () => {
    list.resolve(
      Response.json({
        items: [],
        nextCursor: null,
        workspaces: [],
        features: { timeBilling: false },
      }),
    );
  });
  await waitFor(() =>
    expect(client.getQueryState(["workspaces", STILL_READING])).toMatchObject({
      fetchStatus: "fetching",
      status: "pending",
    }),
  );

  await act(async () => {
    await removeMatterQueries(client, STILL_READING);
  });

  await waitFor(() => expect(ended).toEqual([STILL_READING]));
  expect(result.current.size).toBe(0);
});

test("names nothing and forgets nothing when the matter list cannot be read", async () => {
  const { client, ended, result } = mount();
  await act(async () => {
    list.resolve(failure(503));
  });
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(result.current.size).toBe(0);
  expect(ended).toEqual([]);
});

test.each([
  { left: ENDED, kept: false, why: "closed" },
  { left: ARCHIVED, kept: true, why: "archived" },
  { left: UNREADABLE, kept: true, why: "unreadable for now" },
])("a matter that is $why leaves the list", async ({ left, kept }) => {
  const caller = { organizationId: "organization", userId: "user" };
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const readList = async (...ids: string[]) => {
    list = Promise.withResolvers<Response>();
    list.resolve(
      Response.json({
        items: [],
        nextCursor: null,
        workspaces: ids.map((id) => ({
          id,
          name: "Lease review",
          lastActivityAt: "2026-11-01T12:00:00.000Z",
        })),
        features: { timeBilling: false },
      }),
    );
    await client.query({
      ...workspacesNavigationOptions(caller),
      staleTime: 0,
    });
  };
  await readList(LISTED, left);
  const found = ["search", "lease"];
  client.setQueryData(found, [{ workspaceId: left }]);
  renderHook(() => useForgetEndedMatters(caller), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });

  await readList(LISTED);
  await waitFor(() => {
    const asked = client.getQueryState(["workspaces", left]);
    expect(kept ? asked?.status !== "pending" : asked === undefined).toBe(true);
    expect(client.isFetching()).toBe(0);
    expect(client.getQueryData(found) !== undefined).toBe(kept);
  });
});
