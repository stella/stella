import type React from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import { REVIEW_FLAG } from "@stll/api-contract";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import type { WorkspaceCellMetadata } from "@/lib/types";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
const originalFetch = globalThis.fetch;
const requests: { body: unknown; respond: (response: Response) => void }[] = [];
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method !== "PATCH") {
      return Response.json(null);
    }
    const response = Promise.withResolvers<Response>();
    requests.push({ body: await request.json(), respond: response.resolve });
    return await response.promise;
  },
  { preconnect: () => undefined },
);

const { act, cleanup, renderHook, waitFor } =
  await import("@testing-library/react");
const { onlineManager, QueryClient, QueryClientProvider, useQuery } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { installReadyTranslators } = await import("@/testing/i18n-catalog");
const { entitiesKeys } = await import("@/lib/workspaces/queries/entities");
const { useCellMetadataOverridesStore, cellOverrideKey } =
  await import("../../routes/_protected.workspaces/$workspaceId/-components/cell-metadata-overrides-store");
const { useCellMetadataFlags } =
  await import("../../routes/_protected.workspaces/$workspaceId/-components/cell-metadata-flags");
installReadyTranslators("en", messages);

afterEach(() => {
  cleanup();
  requests.length = 0;
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const cell = () => {
  const target = {
    workspaceId: Bun.randomUUIDv7(),
    entityId: Bun.randomUUIDv7(),
    propertyId: Bun.randomUUIDv7(),
  };
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  const wrapper = ({ children }: React.PropsWithChildren) => (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        {children}
      </IntlProvider>
    </QueryClientProvider>
  );
  const initialProps: WorkspaceCellMetadata = { version: 1, manualFlags: [] };
  const mount = () =>
    renderHook(
      (metadata: WorkspaceCellMetadata) =>
        useCellMetadataFlags({ ...target, metadata }),
      {
        initialProps,
        wrapper,
      },
    );
  const settled = async () => {
    await waitFor(() => {
      expect(client.isMutating()).toBe(0);
      expect(
        useCellMetadataOverridesStore.getState().overrides[
          cellOverrideKey(target)
        ],
      ).toBeUndefined();
    });
    client.clear();
  };
  return { mount, settled, target, client, wrapper };
};

const requestAt = async (index: number) => {
  await waitFor(() => expect(requests.length).toBeGreaterThan(index));
  const request = requests.at(index);
  if (!request) {
    panic("Missing cell update");
  }
  return request;
};

const { IMPORTANT, FOLLOW_UP, VERIFIED } = REVIEW_FLAG;

test("undo from another surface removes an in-flight flag even before a server echo", async () => {
  const { mount, settled, target } = cell();
  const menu = mount();
  const corner = mount();
  act(() => menu.result.current.toggleFlag(IMPORTANT));
  menu.unmount();
  const add = await requestAt(0);
  expect(add.body).toMatchObject({
    entityId: target.entityId,
    propertyId: target.propertyId,
    manualFlags: [IMPORTANT],
    baseManualFlags: [],
  });
  act(() => corner.result.current.clearFlags());
  expect(corner.result.current.activeFlags).toEqual([]);
  expect(requests).toHaveLength(1);
  add.respond(Response.json({ success: true }));
  const remove = await requestAt(1);
  expect(remove.body).toMatchObject({
    manualFlags: [],
    baseManualFlags: [IMPORTANT],
  });
  // Another reviewer added a flag. Keep it throughout the first write's echo.
  corner.rerender({ version: 1, manualFlags: [IMPORTANT, FOLLOW_UP] });
  expect(corner.result.current.activeFlags.map(({ id }) => id)).toEqual([
    FOLLOW_UP,
  ]);
  remove.respond(Response.json({ success: true }));
  await settled();
  corner.rerender({ version: 1, manualFlags: [FOLLOW_UP] });
  corner.rerender({ version: 1, manualFlags: [IMPORTANT, FOLLOW_UP] });
  expect(corner.result.current.activeFlags.map(({ id }) => id)).toContain(
    IMPORTANT,
  );
  expect(requests).toHaveLength(2);
});

test("a failed flag write rolls back only its own flag and keeps a newer verification and lock", async () => {
  const { mount, settled } = cell();
  const first = mount();
  const second = mount();
  const observer = mount();
  act(() => first.result.current.toggleFlag(IMPORTANT));
  first.unmount();
  const failed = await requestAt(0);
  act(() => second.result.current.toggleFlag(VERIFIED));
  second.unmount();
  failed.respond(Response.json({ message: "Refused" }, { status: 409 }));
  const verified = await requestAt(1);
  expect(verified.body).toMatchObject({
    baseManualFlags: [],
    manualFlags: [VERIFIED],
    locked: true,
  });
  expect(observer.result.current.activeFlags.map(({ id }) => id)).toEqual([
    VERIFIED,
  ]);
  expect(observer.result.current.isLocked).toBe(true);
  verified.respond(Response.json({ success: true }));
  await settled();
  observer.rerender({ version: 1, manualFlags: [VERIFIED], locked: true });
  expect(requests).toHaveLength(2);
});

test.each([IMPORTANT, VERIFIED])(
  "canceling %s before dispatch leaves no removal or lock",
  async (flag) => {
    const { mount, settled } = cell();
    const first = mount();
    const second = mount();
    act(() => {
      first.result.current.toggleFlag(flag);
      second.result.current.toggleFlag(flag);
    });
    first.unmount();
    second.unmount();
    await settled();
    expect(requests).toEqual([]);
  },
);

type CellContext = Pick<ReturnType<typeof cell>, "target" | "wrapper">;

const observeCell = (
  { target, wrapper }: CellContext,
  read: () => Promise<WorkspaceCellMetadata>,
  search?: string,
) => {
  const page = (metadata: WorkspaceCellMetadata) => ({
    entities: [
      {
        entityId: target.entityId,
        cellMetadata: { [target.propertyId]: metadata },
      },
    ],
  });
  const queryKey = entitiesKeys.window({
    workspaceId: target.workspaceId,
    filters: [],
    sorts: [],
    fieldIds: [target.propertyId],
    ...(search !== undefined && { search }),
  });
  return renderHook(
    () => {
      const query = useQuery({
        queryKey,
        initialData: { pages: [page({ version: 1, manualFlags: [] })] },
        staleTime: Infinity,
        retry: false,
        queryFn: async () => ({ pages: [page(await read())] }),
      });
      const metadata = query.data.pages.at(0)?.entities.at(0)?.cellMetadata[
        target.propertyId
      ];
      const flags = useCellMetadataFlags({ ...target, metadata });
      return {
        ...flags,
        isPaused: query.isPaused,
        errorUpdateCount: query.errorUpdateCount,
        refetch: query.refetch,
      };
    },
    { wrapper },
  );
};

test.each([{ status: 200 }, { status: 504 }])(
  "a failed read after HTTP $status keeps the next toggle an undo until a real read succeeds",
  async ({ status }) => {
    const context = cell();
    const { client, target } = context;
    let available = false;
    const observer = observeCell(context, async () => {
      if (!available) {
        throw new TypeError("Read unavailable");
      }
      return { version: 1, manualFlags: [FOLLOW_UP] };
    });
    act(() => observer.result.current.toggleFlag(IMPORTANT));
    const add = await requestAt(0);
    add.respond(
      Response.json(
        status === 200 ? { success: true } : { message: "Timeout" },
        { status },
      ),
    );
    await waitFor(() =>
      expect(observer.result.current.errorUpdateCount).toBe(1),
    );
    expect(observer.result.current.activeFlags.map(({ id }) => id)).toEqual([
      IMPORTANT,
    ]);
    act(() => observer.result.current.toggleFlag(IMPORTANT));
    const remove = await requestAt(1);
    expect(remove.body).toMatchObject({
      baseManualFlags: [IMPORTANT],
      manualFlags: [],
    });
    remove.respond(Response.json({ success: true }));
    await waitFor(() =>
      expect(observer.result.current.errorUpdateCount).toBe(2),
    );
    expect(observer.result.current.activeFlags).toEqual([]);
    available = true;
    await act(async () => {
      await observer.result.current.refetch();
    });
    await waitFor(() => {
      expect(observer.result.current.activeFlags.map(({ id }) => id)).toEqual([
        FOLLOW_UP,
      ]);
      expect(
        useCellMetadataOverridesStore.getState().overrides[
          cellOverrideKey(target)
        ],
      ).toBeUndefined();
    });
    expect(requests).toHaveLength(2);
    observer.unmount();
    client.clear();
  },
);

test("a paused read keeps the lock until a structurally identical snapshot is received", async () => {
  const context = cell();
  const observer = observeCell(context, async () => ({
    version: 1,
    manualFlags: [],
  }));
  act(() => observer.result.current.setLocked(true));
  const lock = await requestAt(0);
  try {
    onlineManager.setOnline(false);
    lock.respond(Response.json({ success: true }));
    await waitFor(() => expect(observer.result.current.isPaused).toBe(true));
    expect(observer.result.current.isLocked).toBe(true);
    onlineManager.setOnline(true);
    await waitFor(() => expect(observer.result.current.isLocked).toBe(false));
    expect(requests).toHaveLength(1);
  } finally {
    onlineManager.setOnline(true);
    observer.unmount();
    context.client.clear();
  }
});

test.each([{ status: 200 }, { status: 504 }])(
  "the first refetch supersedes the pending verification after HTTP $status",
  async ({ status }) => {
    const { client, mount, target, wrapper } = cell();
    const refresh = Promise.withResolvers<WorkspaceCellMetadata>();
    const observer = observeCell(
      { target, wrapper },
      async () => await refresh.promise,
    );
    // A faster sibling read for another column is not an echo of this one.
    const sibling = observeCell(
      { target: { ...target, propertyId: Bun.randomUUIDv7() }, wrapper },
      async () => ({ version: 1, manualFlags: [] }),
    );
    const menu = mount();
    act(() => menu.result.current.toggleFlag(VERIFIED));
    menu.unmount();
    const add = await requestAt(0);
    add.respond(
      Response.json(
        status === 200 ? { success: true } : { message: "Gateway timeout" },
        { status },
      ),
    );
    await waitFor(() => expect(client.isFetching()).toBe(1));
    expect(observer.result.current.isLocked).toBe(true);
    refresh.resolve({ version: 1, manualFlags: [FOLLOW_UP] });
    await waitFor(() => {
      expect(observer.result.current.isLocked).toBe(false);
      expect(observer.result.current.activeFlags.map(({ id }) => id)).toEqual([
        FOLLOW_UP,
      ]);
    });
    sibling.unmount();
    observer.unmount();
    client.clear();
  },
);

test("refusing an add cancels its pending undo without removing a collaborator's flag", async () => {
  const { mount, settled } = cell();
  const menu = mount();
  const corner = mount();
  act(() => menu.result.current.toggleFlag(IMPORTANT));
  menu.unmount();
  const add = await requestAt(0);
  act(() => corner.result.current.clearFlags());
  corner.rerender({ version: 1, manualFlags: [IMPORTANT] });
  add.respond(Response.json({ message: "Refused" }, { status: 409 }));
  await settled();
  expect(requests).toHaveLength(1);
  expect(corner.result.current.activeFlags.map(({ id }) => id)).toEqual([
    IMPORTANT,
  ]);
});

test("a pending lock that fails cannot leave a later verification unlocked", async () => {
  const { mount, settled } = cell();
  const corner = mount();
  const menu = mount();
  act(() => corner.result.current.setLocked(true));
  const lock = await requestAt(0);
  act(() => menu.result.current.toggleFlag(VERIFIED));
  menu.unmount();
  lock.respond(Response.json({ message: "Refused" }, { status: 409 }));
  const verified = await requestAt(1);
  expect(verified.body).toMatchObject({
    manualFlags: [VERIFIED],
    locked: true,
  });
  verified.respond(Response.json({ success: true }));
  await settled();
});

test("recycling a cell flushes its original target under its original scope", async () => {
  const { mount, target, wrapper, settled, client } = cell();
  const first = renderHook(
    (entityId: string) =>
      useCellMetadataFlags({ ...target, entityId, metadata: undefined }),
    { initialProps: target.entityId, wrapper },
  );
  const otherSurface = mount();
  act(() => first.result.current.toggleFlag(IMPORTANT));
  first.rerender(Bun.randomUUIDv7());
  const add = await requestAt(0);
  expect(add.body).toMatchObject({ entityId: target.entityId });
  expect(client.getMutationCache().getAll().at(0)?.options.scope?.id).toBe(
    cellOverrideKey(target),
  );
  expect(first.result.current.activeFlags).toEqual([]);
  act(() => otherSurface.result.current.clearFlags());
  add.respond(Response.json({ success: true }));
  const undo = await requestAt(1);
  expect(undo.body).toMatchObject({
    entityId: target.entityId,
    baseManualFlags: [IMPORTANT],
  });
  undo.respond(Response.json({ success: true }));
  await settled();
});

test("an explicit clear still removes a flag when its pending removal fails", async () => {
  const { mount, settled } = cell();
  const menu = mount();
  const corner = mount();
  const server: WorkspaceCellMetadata = {
    version: 1,
    manualFlags: [IMPORTANT, FOLLOW_UP],
  };
  menu.rerender(server);
  corner.rerender(server);
  act(() => menu.result.current.toggleFlag(IMPORTANT));
  menu.unmount();
  const remove = await requestAt(0);
  act(() => corner.result.current.clearFlags());
  remove.respond(Response.json({ message: "Refused" }, { status: 409 }));
  const clear = await requestAt(1);
  expect(clear.body).toMatchObject({
    manualFlags: [],
    baseManualFlags: [IMPORTANT, FOLLOW_UP],
  });
  clear.respond(Response.json({ success: true }));
  await settled();
});

test("two closing menus coalesce into one write and retain an explicit unlock", async () => {
  const { mount, settled } = cell();
  const menu = mount();
  const lock = mount();
  const observer = mount();
  act(() => {
    menu.result.current.toggleFlag(VERIFIED);
    lock.result.current.setLocked(false);
  });
  menu.unmount();
  lock.unmount();
  const only = await requestAt(0);
  expect(only.body).toMatchObject({
    baseManualFlags: [],
    manualFlags: [VERIFIED],
    locked: false,
  });
  only.respond(Response.json({ success: true }));
  await settled();
  observer.rerender({ version: 1, manualFlags: [VERIFIED] });
  expect(observer.result.current.isLocked).toBe(false);
  expect(requests).toHaveLength(1);
});

test.each([{ dispatched: false }, { dispatched: true }])(
  "Clear targets a flag already visible on the server (dispatched=$dispatched)",
  async ({ dispatched }) => {
    const { mount, settled } = cell();
    const menu = mount();
    const corner = mount();
    act(() => menu.result.current.toggleFlag(IMPORTANT));
    if (dispatched) {
      menu.unmount();
      await requestAt(0);
    }
    corner.rerender({ version: 1, manualFlags: [IMPORTANT] });
    act(() => corner.result.current.clearFlags());
    if (dispatched) {
      const add = await requestAt(0);
      add.respond(Response.json({ message: "Refused" }, { status: 409 }));
    }
    const clear = await requestAt(dispatched ? 1 : 0);
    expect(clear.body).toMatchObject({
      baseManualFlags: [IMPORTANT],
      manualFlags: [],
    });
    clear.respond(Response.json({ success: true }));
    await settled();
  },
);

test("canceling a queued verification restores the previous unlock", async () => {
  const { mount, settled } = cell();
  const menu = mount();
  const corner = mount();
  corner.rerender({ version: 1, manualFlags: [], locked: true });
  act(() => menu.result.current.toggleFlag(IMPORTANT));
  menu.unmount();
  const add = await requestAt(0);
  act(() => {
    corner.result.current.setLocked(false);
    corner.result.current.toggleFlag(VERIFIED);
    corner.result.current.toggleFlag(VERIFIED);
  });
  add.respond(Response.json({ success: true }));
  const unlock = await requestAt(1);
  expect(unlock.body).toMatchObject({ locked: false, manualFlags: [] });
  unlock.respond(Response.json({ success: true }));
  await settled();
});

test("a later unlock overrides verification even after an earlier lock is refused", async () => {
  const { mount, settled } = cell();
  const menu = mount();
  act(() => menu.result.current.setLocked(true));
  const lock = await requestAt(0);
  act(() => {
    menu.result.current.toggleFlag(VERIFIED);
    menu.result.current.setLocked(false);
  });
  lock.respond(Response.json({ message: "Refused" }, { status: 409 }));
  const verified = await requestAt(1);
  expect(verified.body).toMatchObject({
    manualFlags: [VERIFIED],
    locked: false,
  });
  verified.respond(Response.json({ success: true }));
  await settled();
});

test.each([true, false])(
  "a server lock choice survives refusal of a matching pending edit (locked=%s)",
  async (locked) => {
    const { mount, settled } = cell();
    const menu = mount();
    menu.rerender({ version: 1, manualFlags: [], locked: !locked });
    act(() => menu.result.current.setLocked(locked));
    const first = await requestAt(0);
    menu.rerender({ version: 1, manualFlags: [], locked });
    act(() => menu.result.current.setLocked(!locked));
    first.respond(Response.json({ message: "Refused" }, { status: 409 }));
    const second = await requestAt(1);
    expect(second.body).toMatchObject({ locked: !locked });
    second.respond(Response.json({ success: true }));
    await settled();
  },
);

test.each([IMPORTANT, VERIFIED])(
  "two queued toggles of %s cancel against the pending edit",
  async (flag) => {
    const { mount, settled } = cell();
    const menu = mount();
    const corner = mount();
    act(() => menu.result.current.toggleFlag(flag));
    menu.unmount();
    const add = await requestAt(0);
    act(() => {
      corner.result.current.toggleFlag(flag);
      corner.result.current.toggleFlag(flag);
    });
    corner.unmount();
    add.respond(Response.json({ success: true }));
    await settled();
    expect(requests).toHaveLength(1);
  },
);

test("a fast second window cannot expose an older snapshot in a slower window", async () => {
  const context = cell();
  const refresh = Promise.withResolvers<WorkspaceCellMetadata>();
  const slow = observeCell(context, async () => await refresh.promise);
  const fast = observeCell(
    context,
    async () => ({ version: 1, manualFlags: [IMPORTANT] }),
    "filtered",
  );
  act(() => fast.result.current.toggleFlag(IMPORTANT));
  const add = await requestAt(0);
  add.respond(Response.json({ success: true }));
  await waitFor(() => expect(context.client.isFetching()).toBe(1));
  expect(slow.result.current.activeFlags.map(({ id }) => id)).toEqual([
    IMPORTANT,
  ]);
  refresh.resolve({ version: 1, manualFlags: [IMPORTANT] });
  await waitFor(() => expect(context.client.isFetching()).toBe(0));
  expect(
    useCellMetadataOverridesStore.getState().overrides[
      cellOverrideKey(context.target)
    ],
  ).toBeUndefined();
  slow.unmount();
  fast.unmount();
  context.client.clear();
});
