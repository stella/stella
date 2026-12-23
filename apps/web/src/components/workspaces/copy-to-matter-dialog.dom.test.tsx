import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const originalFetch = globalThis.fetch;
let transferResponse = async (): Promise<Response> =>
  Response.json({ message: "No transfer configured" }, { status: 503 });
let createFolder = async (): Promise<Response> =>
  Response.json({ message: "No folder configured" }, { status: 503 });
const transfers: unknown[] = [];
const urlOf = (input: string | URL | Request) => {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return input.url;
};
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(urlOf(input));
    if (url.pathname.endsWith("/copy-to-workspace")) {
      transfers.push(await new Request(input, init).json());
      return await transferResponse();
    }
    if (url.pathname === "/v1/entities/target-matter") {
      return await createFolder();
    }
    if (url.pathname.endsWith("/folders")) {
      return Response.json({ items: [], nextCursor: null });
    }
    if (url.pathname.endsWith("/workspaces")) {
      return Response.json({ workspaces: [] });
    }
    return Response.json({ message: "No session" }, { status: 401 });
  },
  { preconnect: () => undefined },
);

const { act } = await import("react");
const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { stellaToast } = await import("@stll/ui/toast");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { CopyToMatterDialog } = await import("./copy-to-matter-dialog");

afterEach(() => {
  cleanup();
  transfers.length = 0;
});
afterAll(async () => {
  cleanup();
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

test("the mounted move dialog localizes deferred refusals for complete and partial transfers", async () => {
  for (const partial of [false, true]) {
    for (const [code, description] of [
      [
        "entity_transfer_source_changed",
        messages.workspaces.copyToMatter.sourceChanged,
      ],
      [
        "entity_transfer_source_limit",
        messages.workspaces.copyToMatter.sourceVersionLimit,
      ],
      [
        "entity_transfer_source_in_use",
        messages.workspaces.copyToMatter.sourceInUse,
      ],
      [
        "entity_transfer_source_referenced",
        messages.workspaces.copyToMatter.sourceReferenced,
      ],
    ] as const) {
      const response = Promise.withResolvers<Response>();
      const started = Promise.withResolvers<undefined>();
      let requestCount = 0;
      transferResponse = async () => {
        requestCount += 1;
        if (partial && requestCount === 1) {
          return Response.json({ entityId: "transferred-item" });
        }
        started.resolve(undefined);
        return await response.promise;
      };
      const queryClient = new QueryClient({
        defaultOptions: {
          queries: { retry: false },
          mutations: { retry: false },
        },
      });
      const closed: boolean[] = [];
      const rootRoute = router.createRootRoute({
        component: () => (
          <CopyToMatterDialog
            entities={(partial
              ? ["first-item", "second-item"]
              : ["first-item"]
            ).map((entityId) => ({
              entityId,
              entityName: entityId,
              kind: "document",
              ancestorIds: [],
            }))}
            initialTargetWorkspaceId="target-matter"
            onOpenChange={(open) => {
              closed.push(open);
            }}
            open
            sourceWorkspaceId="source-matter"
          />
        ),
      });
      const appRouter = router.createRouter({
        history: router.createMemoryHistory({ initialEntries: ["/"] }),
        isServer: false,
        routeTree: rootRoute,
      });
      const add = spyOn(stellaToast, "add").mockReturnValue("move-refusal");
      try {
        const view = render(
          <QueryClientProvider client={queryClient}>
            <AuthenticatedUserProvider
              user={{
                activeOrganizationId: "test-org",
                email: "member@example.test",
                id: "member",
                image: null,
                name: "Member",
                preferredName: null,
                timezoneId: "UTC",
                wordEditShortcut: null,
              }}
            >
              <IntlProvider locale="en" messages={messages} timeZone="UTC">
                <TooltipProvider>
                  <router.RouterProvider router={appRouter} />
                </TooltipProvider>
              </IntlProvider>
            </AuthenticatedUserProvider>
          </QueryClientProvider>,
        );
        await waitFor(() =>
          expect(
            view.getByRole("button", {
              name: messages.workspaces.copyToMatter.moveOption,
            }),
          ).toBeDefined(),
        );
        fireEvent.click(
          view.getByRole("button", {
            name: messages.workspaces.copyToMatter.moveOption,
          }),
        );
        fireEvent.click(
          view.getByRole("button", {
            name: messages.workspaces.copyToMatter.moveButton,
          }),
        );
        await started.promise;
        expect(add).not.toHaveBeenCalled();
        await act(async () => {
          response.resolve(
            Response.json(
              {
                code,
                message: "Raw server details",
                retryable:
                  code !== "entity_transfer_source_limit" &&
                  code !== "entity_transfer_source_referenced",
              },
              { status: 409 },
            ),
          );
        });
        if (partial) {
          await waitFor(() =>
            expect(add).toHaveBeenCalledWith(
              expect.objectContaining({ description, type: "warning" }),
            ),
          );
        } else {
          await waitFor(() =>
            expect(
              view.queryByRole("alert")?.textContent?.includes(description),
            ).toBe(true),
          );
          expect(add).not.toHaveBeenCalled();
        }
        expect(requestCount).toBe(partial ? 2 : 1);
        expect(closed).toEqual(partial ? [false] : []);
        view.unmount();
      } finally {
        add.mockRestore();
        queryClient.clear();
      }
    }
  }
});

const renderTransfer = async (ids: string[]) => {
  const { useState } = await import("react");
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  queryClient.setQueryData(roleOptions.queryKey, "owner");
  type Opening = { open: boolean; preset: string | null };
  const Harness = () => {
    const [selection, setSelection] = useState(ids);
    const [instance, setInstance] = useState(0);
    const [opening, setOpening] = useState<Opening>({
      open: true,
      preset: "target-matter",
    });
    return (
      <>
        <button
          onClick={() => setOpening({ open: false, preset: opening.preset })}
          data-testid="close"
          type="button"
        />
        <button
          onClick={() => setOpening({ open: true, preset: "target-matter" })}
          data-testid="open-with-preset"
          type="button"
        />
        <button
          onClick={() => setOpening({ open: true, preset: null })}
          data-testid="open-without-preset"
          type="button"
        />
        <button
          data-testid="replace-dialog"
          onClick={() => setInstance((value) => value + 1)}
          type="button"
        />
        <button
          data-testid="select-second"
          onClick={() => setSelection(["second-item"])}
          type="button"
        />
        <CopyToMatterDialog
          key={instance}
          entities={selection.map((entityId) => ({
            entityId,
            entityName: entityId,
            kind: "document",
            ancestorIds: [],
          }))}
          initialTargetWorkspaceId={opening.preset}
          onOpenChange={(open) => {
            setOpening({ open, preset: opening.preset });
          }}
          open={opening.open}
          sourceWorkspaceId="source-matter"
        />
      </>
    );
  };
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
    routeTree: router.createRootRoute({ component: Harness }),
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <AuthenticatedUserProvider
        user={{
          activeOrganizationId: "test-org",
          email: "member@example.test",
          id: "member",
          image: null,
          name: "Member",
          preferredName: null,
          timezoneId: "UTC",
          wordEditShortcut: null,
        }}
      >
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <TooltipProvider>
            <router.RouterProvider router={appRouter} />
          </TooltipProvider>
        </IntlProvider>
      </AuthenticatedUserProvider>
    </QueryClientProvider>,
  );
  const submit = (name: string) =>
    view.getByRole("button", { name, hidden: true });
  const isDisabled = (button: HTMLElement) =>
    button.hasAttribute("disabled") ||
    button.getAttribute("aria-disabled") === "true";
  const click = (name: string) => {
    fireEvent.click(view.getByRole("button", { name, hidden: true }));
  };

  return { view, queryClient, click, submit, isDisabled };
};

test("every opening starts over from the preset target matter", async () => {
  const { view, queryClient, click, submit, isDisabled } = await renderTransfer(
    ["first-item"],
  );
  // The preset is a target, so the transfer can go; Move changes the button.
  await waitFor(() => {
    expect(isDisabled(submit(messages.common.copy))).toBe(false);
  });
  click(messages.workspaces.copyToMatter.moveOption);
  expect(submit(messages.workspaces.copyToMatter.moveButton)).toBeDefined();

  // Closed by its owner, and opened again: back to copying into the preset.
  fireEvent.click(view.getByTestId("close"));
  await waitFor(() => {
    expect(
      view.queryByText(messages.workspaces.copyToMatter.title) === null,
    ).toBe(true);
  });
  fireEvent.click(view.getByTestId("open-with-preset"));
  await waitFor(() => {
    expect(isDisabled(submit(messages.common.copy))).toBe(false);
  });

  // A drop without a preset, while open, starts with no target at all.
  fireEvent.click(view.getByTestId("open-without-preset"));
  await waitFor(() => {
    expect(isDisabled(submit(messages.common.copy))).toBe(true);
  });

  view.unmount();
  queryClient.clear();
});

test.each([false, true])(
  "transfer leaves the next opening intact (partial=%s)",
  async (partial) => {
    const { view, queryClient, click, submit, isDisabled } =
      await renderTransfer(
        partial ? ["first-item", "second-item"] : ["first-item"],
      );
    const response = Promise.withResolvers<Response>();
    transferResponse = async () => {
      if (partial && transfers.length === 1) {
        return Response.json({ entityId: "copied-item" });
      }
      return await response.promise;
    };
    const add = spyOn(stellaToast, "add").mockReturnValue("transfer");
    try {
      await waitFor(() => {
        expect(isDisabled(submit(messages.common.copy))).toBe(false);
      });
      click(messages.common.copy);
      await waitFor(() => expect(transfers).toHaveLength(partial ? 2 : 1));
      fireEvent.click(view.getByTestId("close"));
      await waitFor(() => {
        expect(
          view.queryByText(messages.workspaces.copyToMatter.title) === null,
        ).toBe(true);
      });
      fireEvent.click(view.getByTestId("open-with-preset"));
      await waitFor(() => {
        expect(isDisabled(submit(messages.common.loading))).toBe(true);
      });
      click(messages.workspaces.copyToMatter.moveOption);
      click(messages.common.loading);
      await act(async () => {
        response.resolve(
          partial
            ? Response.json(
                { code: "entity_transfer_source_in_use" },
                { status: 409 },
              )
            : Response.json({ entityId: "copied-item" }),
        );
      });
      await waitFor(() => {
        expect(
          isDisabled(submit(messages.workspaces.copyToMatter.moveButton)),
        ).toBe(false);
      });
      expect(transfers).toHaveLength(partial ? 2 : 1);
      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({ type: partial ? "warning" : "success" }),
      );
    } finally {
      add.mockRestore();
      view.unmount();
      queryClient.clear();
    }
  },
);

test("a move locks the pending folder and mode through refusal and retries the same folder", async () => {
  const { view, queryClient, click, submit, isDisabled } = await renderTransfer(
    ["first-item"],
  );
  const labels = messages.workspaces.copyToMatter;
  const folder = Promise.withResolvers<Response>();
  let created = 0;
  createFolder = async () => {
    created += 1;
    return await folder.promise;
  };
  const transfer = Promise.withResolvers<Response>();
  transferResponse = async () => await transfer.promise;
  const add = spyOn(stellaToast, "add").mockReturnValue("transfer");
  try {
    await waitFor(() =>
      expect(submit(messages.workspaces.newFolder)).toBeDefined(),
    );
    click(labels.moveOption);
    click(messages.workspaces.newFolder);
    const input = view.getByRole("textbox", {
      name: messages.workspaces.newFolder,
    });
    fireEvent.change(input, { target: { value: "Filing" } });
    fireEvent.keyDown(input, { key: "Enter" });
    click(labels.moveButton);
    await waitFor(() => expect(created).toBe(1));

    const locked = () => {
      expect(isDisabled(submit(labels.copyOption))).toBe(true);
      expect(isDisabled(submit(messages.common.cancel))).toBe(true);
      expect(submit(labels.rootFolder).closest("[inert]")).not.toBeNull();
      click(labels.copyOption);
      click(labels.rootFolder);
      click(messages.common.cancel);
      const dialog = view.getByRole("dialog");
      fireEvent.keyDown(dialog, { key: "Escape" });
      fireEvent.keyDown(dialog, { key: "Escape" });
      expect(isDisabled(submit(messages.common.loading))).toBe(true);
    };
    locked();
    expect(transfers).toEqual([]);
    await act(async () => {
      folder.resolve(Response.json({ entityId: "filing-folder" }));
    });
    await waitFor(() => expect(transfers).toHaveLength(1));
    locked();
    await act(async () => {
      transfer.resolve(
        Response.json(
          { code: "entity_transfer_source_in_use" },
          { status: 409 },
        ),
      );
    });
    await waitFor(() =>
      expect(isDisabled(submit(labels.moveButton))).toBe(false),
    );
    expect(submit(labels.rootFolder).closest("[inert]")).toBeNull();
    transferResponse = async () => Response.json({ entityId: "moved-item" });
    click(labels.moveButton);
    await waitFor(() =>
      expect(view.queryByText(labels.title) === null).toBe(true),
    );
    expect(created).toBe(1);
    expect(transfers).toHaveLength(2);
    for (const body of transfers) {
      expect(body).toMatchObject({
        deleteSource: true,
        targetParentId: "filing-folder",
        targetWorkspaceId: "target-matter",
      });
    }
  } finally {
    add.mockRestore();
    view.unmount();
    queryClient.clear();
  }
});

test("a replacement cannot resubmit a moved source but may transfer a refused sibling", async () => {
  const { view, queryClient, click, submit, isDisabled } = await renderTransfer(
    ["first-item", "second-item"],
  );
  const labels = messages.workspaces.copyToMatter;
  const folder = Promise.withResolvers<Response>();
  let created = 0;
  createFolder = async () => {
    created += 1;
    return await folder.promise;
  };
  transferResponse = async () => {
    if (transfers.length === 2) {
      return Response.json(
        { code: "entity_transfer_source_in_use" },
        { status: 409 },
      );
    }
    return Response.json({ entityId: "transferred-item" });
  };
  const add = spyOn(stellaToast, "add").mockReturnValue("transfer");
  try {
    await waitFor(() =>
      expect(submit(messages.workspaces.newFolder)).toBeDefined(),
    );
    click(labels.moveOption);
    click(messages.workspaces.newFolder);
    const input = view.getByRole("textbox", {
      name: messages.workspaces.newFolder,
    });
    fireEvent.change(input, { target: { value: "Filing" } });
    fireEvent.keyDown(input, { key: "Enter" });
    click(labels.moveButton);
    await waitFor(() => expect(created).toBe(1));

    // The sidebar can replace the whole dialog while the folder is being created.
    fireEvent.click(view.getByTestId("replace-dialog"));
    await waitFor(() => {
      expect(isDisabled(submit(messages.common.loading))).toBe(true);
      expect(isDisabled(submit(messages.common.cancel))).toBe(false);
    });
    click(messages.common.loading);
    await act(async () => {
      folder.resolve(Response.json({ entityId: "filing-folder" }));
    });
    await waitFor(() => {
      expect(isDisabled(submit(messages.common.copy))).toBe(true);
    });
    expect(created).toBe(1);
    // Losing the completed mutation from the cache cannot revive a moved item.
    await act(async () => {
      queryClient.getMutationCache().clear();
    });
    expect(isDisabled(submit(messages.common.copy))).toBe(true);
    expect(transfers).toHaveLength(2);
    for (const [index, entityId] of ["first-item", "second-item"].entries()) {
      expect(transfers.at(index)).toMatchObject({
        entityId,
        deleteSource: true,
        targetParentId: "filing-folder",
      });
    }
    click(messages.common.copy);
    fireEvent.click(view.getByTestId("select-second"));
    await waitFor(() =>
      expect(isDisabled(submit(messages.common.copy))).toBe(false),
    );
    click(messages.common.copy);
    await waitFor(() =>
      expect(view.queryByText(labels.title) === null).toBe(true),
    );
    expect(transfers).toHaveLength(3);
    expect(transfers.at(-1)).toMatchObject({
      entityId: "second-item",
      deleteSource: false,
      targetParentId: null,
    });
  } finally {
    add.mockRestore();
    view.unmount();
    queryClient.clear();
  }
});

test("a transfer that started before the subscription renders blocks a still-enabled submit", async () => {
  const { view, queryClient, submit, isDisabled } = await renderTransfer([
    "first-item",
  ]);
  const pending = Promise.withResolvers<string[]>();
  const cache = queryClient.getMutationCache();
  const competing = cache.build(queryClient, {
    mutationKey: ["copy-to-matter", "source-matter"],
    mutationFn: async () => await pending.promise,
  });
  try {
    await waitFor(() =>
      expect(isDisabled(submit(messages.common.copy))).toBe(false),
    );
    await act(async () => {
      const delivery = competing.execute(undefined);
      const button = submit(messages.common.copy);
      expect(isDisabled(button)).toBe(false);
      fireEvent.click(button);
      expect(queryClient.isMutating()).toBe(1);
      pending.resolve([]);
      await delivery;
    });
    expect(transfers).toEqual([]);
  } finally {
    pending.resolve([]);
    view.unmount();
    queryClient.clear();
  }
});

test("a repeated copy keeps the target id of every item, and another folder gets its own", async () => {
  const { view, queryClient, click, submit, isDisabled } = await renderTransfer(
    ["first-item", "second-item"],
  );
  const labels = messages.workspaces.copyToMatter;
  const targetIds = (from: number) =>
    transfers.slice(from, from + 2).map((body) => {
      if (
        typeof body !== "object" ||
        body === null ||
        !("targetEntityId" in body)
      ) {
        return expect.unreachable("A copy names its target id");
      }
      return body.targetEntityId;
    });
  const ready = async () => {
    await waitFor(() =>
      expect(isDisabled(submit(messages.common.copy))).toBe(false),
    );
  };
  const copyBoth = async (attempt: number) => {
    click(messages.common.copy);
    await waitFor(() => expect(transfers).toHaveLength(attempt * 2));
    await ready();
  };
  const add = spyOn(stellaToast, "add").mockReturnValue("transfer");
  try {
    // The first reply is lost; the second item is copied.
    transferResponse = async () => {
      if (transfers.length === 1) {
        throw new TypeError("Failed to fetch");
      }
      return Response.json({ entityId: "copied-item" });
    };
    await ready();
    await copyBoth(1);
    const first = targetIds(0);
    expect(new Set(first).size).toBe(2);
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ type: "warning" }),
    );

    // The same items to the same place: the same ids, the copied one included.
    transferResponse = async () =>
      Response.json({ message: "Unavailable" }, { status: 503 });
    await copyBoth(2);
    expect(targetIds(2)).toEqual(first);

    // Another folder is another copy.
    createFolder = async () => Response.json({ entityId: "filing-folder" });
    click(messages.workspaces.newFolder);
    const input = view.getByRole("textbox", {
      name: messages.workspaces.newFolder,
    });
    fireEvent.change(input, { target: { value: "Filing" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await copyBoth(3);
    expect(transfers.at(-1)).toMatchObject({ targetParentId: "filing-folder" });
    expect(new Set([...first, ...targetIds(4)]).size).toBe(4);

    // A move takes no target id.
    click(labels.moveOption);
    click(labels.moveButton);
    await waitFor(() => expect(transfers).toHaveLength(8));
    for (const body of transfers.slice(6)) {
      expect(body).toMatchObject({ deleteSource: true });
      expect(body).not.toHaveProperty("targetEntityId");
    }
  } finally {
    add.mockRestore();
    view.unmount();
    queryClient.clear();
  }
});
