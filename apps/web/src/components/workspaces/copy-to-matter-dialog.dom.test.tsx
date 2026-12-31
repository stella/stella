import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, type Mock, spyOn, test } from "bun:test";

import type {
  HandlerErrorDroppedColumns,
  HandlerErrorUnsavedText,
} from "@stll/api-contract/handler-refusal";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const originalFetch = globalThis.fetch;
let transferResponse = async (): Promise<Response> =>
  Response.json({ message: "No transfer configured" }, { status: 503 });
let createFolder = async (): Promise<Response> =>
  Response.json({ message: "No folder configured" }, { status: 503 });
const listTargetMatter = async (): Promise<Response> =>
  Response.json({
    workspaces: [
      {
        id: "target-matter",
        name: "Novák v. Dvořák",
        client: null,
        color: null,
        icon: null,
      },
    ],
  });
let listMatters = listTargetMatter;
const transfers: unknown[] = [];
/** The answer to a transfer that left nothing out. */
const TRANSFERRED = {
  entityId: "transferred-item",
  droppedColumns: [],
  droppedFiles: { count: 0, files: [] },
};
/** The target's name as a sentence quotes it. */
const IN_TARGET = "“\u2068Novák v. Dvořák\u2069”";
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
      return await listMatters();
    }
    return Response.json({ message: "No session" }, { status: 401 });
  },
  { preconnect: () => undefined },
);

const { act } = await import("react");
const { cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { stellaToast } = await import("@stll/ui/toast");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { workspacesOptions } = await import("@/lib/workspaces/queries");
const { workspacesKeys } = await import("@/lib/workspaces/queries.logic");
const { entitiesKeys } =
  await import("@/lib/workspaces/queries/entities.logic");
const { tasksQueryRoot } = await import("@/lib/resource-query-roots.logic");
const { CopyToMatterDialog } = await import("./copy-to-matter-dialog");

afterEach(() => {
  cleanup();
  transfers.length = 0;
  listMatters = listTargetMatter;
});
afterAll(async () => {
  cleanup();
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const { copyToMatter } = messages.workspaces;
const unsaved = (
  text: HandlerErrorUnsavedText,
  message: string,
): { code: string; reason: string; unsavedText?: HandlerErrorUnsavedText } => ({
  code: "entity_transfer_unsaved_text",
  reason: message
    .replace("{documentName}", () => text.documentName)
    .replace("{columnName}", "Signed copy")
    .replace("{editorName}", () =>
      text.kind === "colleague-draft" && text.editorName !== null
        ? text.editorName
        : messages.common.unknownUser,
    ),
  unsavedText: text,
});
const inAgreement = {
  entityId: "agreement",
  documentName: "Agreement.docx",
} as const;
const refusals = [
  {
    code: "entity_transfer_source_changed",
    reason: copyToMatter.sourceChanged,
  },
  {
    code: "entity_transfer_source_limit",
    reason: copyToMatter.sourceVersionLimit,
  },
  { code: "entity_transfer_source_in_use", reason: copyToMatter.sourceInUse },
  {
    code: "entity_transfer_source_referenced",
    reason: copyToMatter.sourceReferenced,
  },
  {
    code: "entity_transfer_unavailable",
    reason: copyToMatter.sourceUnavailable,
  },
  {
    code: "entity_transfer_source_unsaved_copy",
    reason: copyToMatter.sourceUnsavedCopy,
  },
  unsaved({ ...inAgreement, kind: "own-draft" }, copyToMatter.unsavedOwnDraft),
  unsaved(
    { ...inAgreement, kind: "own-desktop-edit" },
    copyToMatter.unsavedOwnDesktopEdit,
  ),
  unsaved(
    {
      ...inAgreement,
      kind: "colleague-draft",
      editorName: "Jana Example",
    },
    copyToMatter.unsavedColleagueDraft,
  ),
  unsaved(
    { ...inAgreement, kind: "colleague-draft", editorName: null },
    copyToMatter.unsavedColleagueDraft,
  ),
  unsaved(
    { ...inAgreement, kind: "shared-edit" },
    copyToMatter.unsavedSharedEdit,
  ),
  unsaved(
    { ...inAgreement, kind: "recovery-draft", columnName: "Signed copy" },
    copyToMatter.unsavedRecoveryDraft,
  ),
].map((refusal) => ({ unsavedText: undefined, ...refusal }));

test("the mounted move dialog localizes deferred refusals for complete and partial transfers", async () => {
  for (const partial of [false, true]) {
    for (const { code, reason, unsavedText } of refusals) {
      const response = Promise.withResolvers<Response>();
      const started = Promise.withResolvers<undefined>();
      let requestCount = 0;
      transferResponse = async () => {
        requestCount += 1;
        if (partial && requestCount === 1) {
          return Response.json(TRANSFERRED);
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
      await queryClient.query(workspacesOptions("test-org"));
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
                <FormattingProvider locale="en" timeZone="UTC">
                  <TooltipProvider>
                    <router.RouterProvider router={appRouter} />
                  </TooltipProvider>
                </FormattingProvider>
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
                unsavedText,
                retryable:
                  code !== "entity_transfer_source_limit" &&
                  code !== "entity_transfer_source_referenced" &&
                  code !== "entity_transfer_source_unsaved_copy",
              },
              { status: 409 },
            ),
          );
        });
        await waitFor(() =>
          expect(add).toHaveBeenCalledWith(
            expect.objectContaining({ type: partial ? "warning" : "error" }),
          ),
        );
        const { description, title } =
          add.mock.lastCall?.[0] ?? panic("No notification was shown");
        expect(render(<div>{description}</div>).container.textContent).toBe(
          partial ? `second-item: ${reason}` : reason,
        );
        if (partial) {
          expect(title).toBe("1 item was not moved");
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
          <FormattingProvider locale="en" timeZone="UTC">
            <TooltipProvider>
              <router.RouterProvider router={appRouter} />
            </TooltipProvider>
          </FormattingProvider>
        </IntlProvider>
      </AuthenticatedUserProvider>
    </QueryClientProvider>,
  );
  const submit = (name: string) =>
    view.getByRole("button", { name, hidden: true });
  const click = (name: string) => {
    fireEvent.click(view.getByRole("button", { name, hidden: true }));
  };

  return { view, queryClient, click, submit };
};

test("every opening starts over from the preset target matter", async () => {
  const { view, queryClient, click, submit } = await renderTransfer([
    "first-item",
  ]);
  // The preset is a target, so the transfer can go; Move changes the button.
  await waitFor(() => {
    expect(isDisabledControl(submit(messages.common.copy))).toBe(false);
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
    expect(isDisabledControl(submit(messages.common.copy))).toBe(false);
  });

  // A drop without a preset, while open, starts with no target at all.
  fireEvent.click(view.getByTestId("open-without-preset"));
  await waitFor(() => {
    expect(isDisabledControl(submit(messages.common.copy))).toBe(true);
  });

  view.unmount();
  queryClient.clear();
});

test.each([false, true])(
  "transfer leaves the next opening intact (partial=%s)",
  async (partial) => {
    const { view, queryClient, click, submit } = await renderTransfer(
      partial ? ["first-item", "second-item"] : ["first-item"],
    );
    const response = Promise.withResolvers<Response>();
    transferResponse = async () => {
      if (partial && transfers.length === 1) {
        return Response.json(TRANSFERRED);
      }
      return await response.promise;
    };
    const add = spyOn(stellaToast, "add").mockReturnValue("transfer");
    try {
      await waitFor(() => {
        expect(isDisabledControl(submit(messages.common.copy))).toBe(false);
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
        expect(isDisabledControl(submit(messages.common.loading))).toBe(true);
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
            : Response.json(TRANSFERRED),
        );
      });
      await waitFor(() => {
        expect(
          isDisabledControl(
            submit(messages.workspaces.copyToMatter.moveButton),
          ),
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

test.each([
  {
    answer: "no answer",
    respond: async (): Promise<Response> => {
      throw new TypeError("Failed to fetch");
    },
  },
  {
    answer: "an empty answer",
    respond: async () => new Response(null, { status: 502 }),
  },
])(
  "an item that gets $answer is reported and the rest still go",
  async ({ respond }) => {
    const { view, queryClient, click, submit } = await renderTransfer([
      "first-item",
      "second-item",
    ]);
    transferResponse = async () =>
      transfers.length === 1 ? await respond() : Response.json(TRANSFERRED);
    const add = spyOn(stellaToast, "add").mockReturnValue("transfer");
    try {
      await waitFor(() => {
        expect(isDisabledControl(submit(messages.common.copy))).toBe(false);
      });
      click(messages.common.copy);
      await waitFor(() =>
        expect(add).toHaveBeenCalledWith(
          expect.objectContaining({ type: "warning" }),
        ),
      );
      expect(transfers).toHaveLength(2);
      const { description } =
        add.mock.lastCall?.[0] ?? panic("No notification was shown");
      expect(render(<div>{description}</div>).container.textContent).toBe(
        `first-item: ${messages.errors.actionFailed}`,
      );
    } finally {
      add.mockRestore();
      view.unmount();
      queryClient.clear();
    }
  },
);

test("a move locks the pending folder and mode through refusal and retries the same folder", async () => {
  const { view, queryClient, click, submit } = await renderTransfer([
    "first-item",
  ]);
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
      expect(isDisabledControl(submit(labels.copyOption))).toBe(true);
      expect(isDisabledControl(submit(messages.common.cancel))).toBe(true);
      expect(submit(labels.rootFolder).closest("[inert]")).not.toBeNull();
      click(labels.copyOption);
      click(labels.rootFolder);
      click(messages.common.cancel);
      const dialog = view.getByRole("dialog");
      fireEvent.keyDown(dialog, { key: "Escape" });
      fireEvent.keyDown(dialog, { key: "Escape" });
      expect(isDisabledControl(submit(messages.common.loading))).toBe(true);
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
      expect(isDisabledControl(submit(labels.moveButton))).toBe(false),
    );
    expect(submit(labels.rootFolder).closest("[inert]")).toBeNull();
    transferResponse = async () => Response.json(TRANSFERRED);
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
  const { view, queryClient, click, submit } = await renderTransfer([
    "first-item",
    "second-item",
  ]);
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
    return Response.json(TRANSFERRED);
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
      expect(isDisabledControl(submit(messages.common.loading))).toBe(true);
      expect(isDisabledControl(submit(messages.common.cancel))).toBe(false);
    });
    click(messages.common.loading);
    await act(async () => {
      folder.resolve(Response.json({ entityId: "filing-folder" }));
    });
    await waitFor(() => {
      expect(isDisabledControl(submit(messages.common.copy))).toBe(true);
    });
    expect(created).toBe(1);
    // Losing the completed mutation from the cache cannot revive a moved item.
    await act(async () => {
      queryClient.getMutationCache().clear();
    });
    expect(isDisabledControl(submit(messages.common.copy))).toBe(true);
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
      expect(isDisabledControl(submit(messages.common.copy))).toBe(false),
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

const linksRefusal = (count: number) =>
  Response.json(
    {
      code: "entity_transfer_drops_task_links",
      message: "Raw server details",
      taskLinks: { count },
    },
    { status: 409 },
  );

/** Answers a move with the links it would drop until that number is confirmed. */
const linkedTo = (counts: Record<string, number>) => async () => {
  const body = transfers.at(-1);
  if (typeof body !== "object" || body === null || !("entityId" in body)) {
    return expect.unreachable("A transfer names its item");
  }
  const count = counts[String(body.entityId)] ?? 0;
  const confirmed =
    "confirmedTaskLinks" in body ? Number(body.confirmedTaskLinks) : 0;
  return count > confirmed ? linksRefusal(count) : Response.json(TRANSFERRED);
};

type Transfer = Awaited<ReturnType<typeof renderTransfer>>;

/** The dialog once it asks: its first step is gone. */
const secondStep = async ({ view }: Transfer) =>
  await waitFor(() => {
    expect(
      view.queryByText(messages.workspaces.copyToMatter.operation) === null,
    ).toBe(true);
    return view.getByRole("dialog");
  });

const answerStep = async (transfer: Transfer, name: string) => {
  const dialog = await secondStep(transfer);
  const button = within(dialog).getByRole("button", { name });
  // A press takes the focus along, which a bare click event does not.
  button.focus();
  fireEvent.click(button);
};

const closed = async ({ view }: Transfer) => {
  await waitFor(() => expect(view.queryByRole("dialog") === null).toBe(true));
};

/** Chooses Move for the preset matter and submits. */
const startMove = async ({ click, submit }: Transfer) => {
  await waitFor(() =>
    expect(isDisabledControl(submit(messages.common.copy))).toBe(false),
  );
  click(messages.workspaces.copyToMatter.moveOption);
  click(messages.workspaces.copyToMatter.moveButton);
};

test("a move asks before it drops task links, and leaves the item when the answer is no", async () => {
  const transfer = await renderTransfer(["first-item"]);
  const { view, queryClient, click } = transfer;
  const labels = messages.workspaces.copyToMatter;
  transferResponse = linkedTo({ "first-item": 2 });
  const add = spyOn(stellaToast, "add").mockReturnValue("transfer");
  try {
    await startMove(transfer);
    const asked = await secondStep(transfer);
    expect(asked.textContent).toContain("2 task links");
    expect(transfers).toHaveLength(1);
    expect(transfers.at(0)).not.toHaveProperty("confirmedTaskLinks");

    await answerStep(transfer, messages.common.back);
    await waitFor(() =>
      expect(view.queryByText(labels.title) === null).toBe(false),
    );
    expect(transfers).toHaveLength(1);
    expect(add).not.toHaveBeenCalled();

    click(labels.moveButton);
    await answerStep(transfer, labels.moveButton);
    await closed(transfer);
    expect(transfers).toHaveLength(3);
    expect(transfers.at(-1)).toMatchObject({
      entityId: "first-item",
      deleteSource: true,
      targetWorkspaceId: "target-matter",
      confirmedTaskLinks: 2,
    });
    expect(add).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ type: "success" }),
    );
  } finally {
    add.mockRestore();
    view.unmount();
    queryClient.clear();
  }
});

test("several items ask once with the number of each, and only the linked ones are sent again", async () => {
  const transfer = await renderTransfer([
    "first-item",
    "second-item",
    "third-item",
  ]);
  const { view, queryClient } = transfer;
  const labels = messages.workspaces.copyToMatter;
  transferResponse = linkedTo({ "first-item": 1, "third-item": 2 });
  const add = spyOn(stellaToast, "add").mockReturnValue("transfer");
  try {
    await startMove(transfer);
    const asked = await secondStep(transfer);
    expect(transfers).toHaveLength(3);
    // Two items may share a link, so no total is claimed.
    expect(asked.textContent).toContain(labels.taskLinksDescriptionSeveral);
    expect(asked.textContent).not.toContain("3 task links");
    expect(asked.textContent).toContain("first-item1 task link");
    expect(asked.textContent).toContain("third-item2 task links");
    expect(asked.textContent.split("second-item")).toHaveLength(2);
    expect(asked.textContent).toContain(
      "Already moved: \u2068second-item\u2069",
    );

    await answerStep(transfer, labels.moveButton);
    await closed(transfer);
    expect(transfers).toHaveLength(5);
    expect(transfers.at(3)).toMatchObject({
      entityId: "first-item",
      confirmedTaskLinks: 1,
    });
    expect(transfers.at(4)).toMatchObject({
      entityId: "third-item",
      confirmedTaskLinks: 2,
    });
  } finally {
    add.mockRestore();
    view.unmount();
    queryClient.clear();
  }
});

type DroppedValues = Extract<HandlerErrorDroppedColumns, { type: "values" }>;

const valuesRefusal = (
  droppedColumns: HandlerErrorDroppedColumns,
  taskLinks?: number,
) =>
  Response.json(
    {
      code: "entity_transfer_unavailable",
      message: "Raw server details",
      droppedColumns,
      ...(taskLinks !== undefined && { taskLinks: { count: taskLinks } }),
    },
    { status: 409 },
  );

const JUDGE: DroppedValues = {
  type: "values",
  confirmation: "judge",
  columns: [{ columnName: "Judge", documents: 1 }],
};

test("a move asks before it deletes values, and again when the list has changed", async () => {
  const transfer = await renderTransfer(["first-item"]);
  const { view, queryClient, click } = transfer;
  const labels = messages.workspaces.copyToMatter;
  const changed: DroppedValues = {
    type: "values",
    confirmation: "judge-and-court",
    columns: [
      { columnName: "Judge", documents: 1 },
      { columnName: "Court", documents: 1 },
    ],
  };
  // The links are agreed with the first answer, so only the values are new.
  const answers = [
    valuesRefusal(JUDGE, 2),
    valuesRefusal(JUDGE, 2),
    valuesRefusal(changed),
    Response.json(TRANSFERRED),
  ];
  transferResponse = async () =>
    answers.shift() ?? panic("One transfer too many");
  const add = spyOn(stellaToast, "add").mockReturnValue("transfer");
  try {
    await startMove(transfer);
    const { textContent } = await secondStep(transfer);
    expect(textContent).toContain(labels.lossTitle);
    expect(textContent).toContain("Judge");
    expect(textContent).toContain("2 task links");
    expect(textContent).toContain("first-item");
    expect(textContent).toContain(`The matter ${IN_TARGET} has no columns`);
    expect(textContent).toContain(labels.valuesStay);
    await answerStep(transfer, messages.common.back);
    await waitFor(() =>
      expect(view.queryByText(labels.title) === null).toBe(false),
    );
    expect(transfers).toHaveLength(1);
    expect(add).not.toHaveBeenCalled();

    click(labels.moveButton);
    await answerStep(transfer, labels.moveAndDelete);
    await waitFor(() => expect(transfers).toHaveLength(3));
    await waitFor(() =>
      expect(view.getByRole("dialog").textContent).toContain("Court"),
    );
    // The new list is a new question: it is read from its title on.
    expect(document.activeElement?.textContent).toBe(labels.lossTitle);
    await answerStep(transfer, labels.moveAndDelete);
    await closed(transfer);
    expect(transfers.at(0)).not.toHaveProperty("confirmedDroppedColumns");
    expect(transfers.at(2)).toMatchObject({
      confirmedDroppedColumns: "judge",
      confirmedTaskLinks: 2,
    });
    expect(transfers.at(3)).toMatchObject({
      confirmedDroppedColumns: "judge-and-court",
      confirmedTaskLinks: 2,
    });
    expect(add).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ type: "success" }),
    );
  } finally {
    add.mockRestore();
    view.unmount();
    queryClient.clear();
  }
});

test("several items ask once and name what each of them loses", async () => {
  const transfer = await renderTransfer([
    "first-item",
    "second-item",
    "third-item",
  ]);
  const { view, queryClient } = transfer;
  const labels = messages.workspaces.copyToMatter;
  const answers = [
    valuesRefusal(JUDGE, 1),
    linksRefusal(2),
    Response.json(TRANSFERRED),
    Response.json(TRANSFERRED),
    Response.json(TRANSFERRED),
  ];
  transferResponse = async () =>
    answers.shift() ?? panic("One transfer too many");
  const add = spyOn(stellaToast, "add").mockReturnValue("transfer");
  try {
    await startMove(transfer);
    const asked = await secondStep(transfer);
    expect(asked.textContent).toMatch(/first-item.?Judge.? and 1 task link/u);
    expect(asked.textContent).toContain("second-item2 task links");
    // One has already moved: the step says so, and no other message does.
    expect(asked.textContent.split("third-item")).toHaveLength(2);
    expect(asked.textContent).toContain(
      "Already moved: \u2068third-item\u2069",
    );
    expect(add).not.toHaveBeenCalled();
    expect(
      within(asked).queryByRole("button", { name: messages.common.back }) ===
        null,
    ).toBe(true);
    await answerStep(transfer, labels.moveAndDelete);
    await closed(transfer);
    expect(add).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({
        title: `2 items moved to the matter ${IN_TARGET}`,
      }),
    );
    expect(transfers.at(3)).toMatchObject({
      entityId: "first-item",
      confirmedDroppedColumns: "judge",
      confirmedTaskLinks: 1,
    });
    expect(transfers.at(4)).toMatchObject({
      entityId: "second-item",
      confirmedTaskLinks: 2,
    });
    expect(transfers.at(4)).not.toHaveProperty("confirmedDroppedColumns");
  } finally {
    add.mockRestore();
    view.unmount();
    queryClient.clear();
  }
});

/** The text of the last notification, without the marks around names. */
const lastDescription = (add: Mock<(typeof stellaToast)["add"]>) => {
  const { description } =
    add.mock.lastCall?.[0] ?? panic("No notification was shown");
  const { container } = render(<div>{description}</div>);
  return container.textContent.replaceAll(/[\u2068\u2069]/gu, "");
};

const ANNEX = {
  columnName: "Attachment",
  documentName: "first-item",
  fileName: "annex.pdf",
};

/** What a transfer sent, with the fields these tests compare. */
const sentTransfers = () =>
  transfers.map((body) =>
    typeof body === "object" && body !== null
      ? body
      : expect.unreachable("A transfer has a body"),
  );

test.each([
  { count: 1, says: "“annex.pdf” would be lost" },
  { count: 3, says: "annex.pdf (in the column “Attachment”) and 2 more" },
])(
  "a move that would lose $count files names them and offers only the copy",
  async ({ count, says }) => {
    const transfer = await renderTransfer(["first-item"]);
    const { view, queryClient } = transfer;
    transferResponse = async () =>
      transfers.length === 1
        ? valuesRefusal({ type: "files", count, files: [ANNEX] })
        : Response.json({
            ...TRANSFERRED,
            droppedFiles: { count, files: [ANNEX] },
          });
    const add = spyOn(stellaToast, "add").mockReturnValue("transfer");
    try {
      await startMove(transfer);
      const step = await secondStep(transfer);
      const text = step.textContent.replaceAll(/[\u2068\u2069]/gu, "");
      expect(text).toContain("This document cannot be moved");
      expect(text).toContain(says);
      expect(
        within(step)
          .getAllByRole("button")
          .map(({ textContent }) => textContent)
          .filter((name) => name.includes("Move")),
      ).toEqual([]);
      expect(add).not.toHaveBeenCalled();

      await answerStep(transfer, messages.common.copy);
      await closed(transfer);
      expect(sentTransfers()).toMatchObject([
        { entityId: "first-item", deleteSource: true },
        {
          entityId: "first-item",
          deleteSource: false,
          targetWorkspaceId: "target-matter",
        },
      ]);
      expect(lastDescription(add)).toContain("annex.pdf");
    } finally {
      add.mockRestore();
      view.unmount();
      queryClient.clear();
    }
  },
);

test("copying instead makes one copy of each item that stayed, also after a lost answer", async () => {
  const transfer = await renderTransfer([
    "first-item",
    "second-item",
    "third-item",
  ]);
  const { view, queryClient } = transfer;
  const lost = Promise.withResolvers<Response>();
  const answers: (() => Promise<Response>)[] = [
    async () => Response.json(TRANSFERRED),
    async () => valuesRefusal(JUDGE),
    async () => valuesRefusal({ type: "files", count: 1, files: [ANNEX] }),
    // The copies: the first answer never arrives, and both are sent again.
    async () => await lost.promise,
    async () => Response.json(TRANSFERRED),
    async () =>
      Response.json({ ...TRANSFERRED, droppedColumns: JUDGE.columns }),
    async () => Response.json(TRANSFERRED),
  ];
  transferResponse = async () =>
    await (answers.shift() ?? panic("One transfer too many"))();
  const add = spyOn(stellaToast, "add").mockReturnValue("transfer");
  try {
    await startMove(transfer);
    await answerStep(transfer, messages.common.copy);
    // A second press while the first one runs sends nothing.
    await answerStep(transfer, messages.common.copy);
    await waitFor(() => expect(transfers).toHaveLength(4));
    await act(async () => {
      lost.reject(new TypeError("Failed to fetch"));
    });
    await waitFor(() => expect(transfers).toHaveLength(5));
    await waitFor(() => expect(add).toHaveBeenCalledTimes(1));
    const step = await secondStep(transfer);
    await waitFor(() =>
      expect(
        isDisabledControl(
          within(step).getByRole("button", { name: messages.common.copy }),
        ),
      ).toBe(false),
    );
    await answerStep(transfer, messages.common.copy);
    await closed(transfer);

    const copies = sentTransfers().slice(3);
    expect(copies).toMatchObject(
      ["second-item", "third-item", "second-item", "third-item"].map(
        (entityId) => ({
          entityId,
          deleteSource: false,
          targetWorkspaceId: "target-matter",
        }),
      ),
    );
    for (const copy of copies) {
      expect(copy).not.toHaveProperty("confirmedDroppedColumns");
    }
    // The same id again: the API answers with the copy it already made.
    const ids = copies.map((copy) =>
      "targetEntityId" in copy ? copy.targetEntityId : undefined,
    );
    expect(new Set(ids).size).toBe(2);
    expect(ids).not.toContain(undefined);
    expect(ids.slice(2)).toEqual(ids.slice(0, 2));
    expect(add.mock.lastCall?.[0]).toMatchObject({
      title: `2 items copied to the matter ${IN_TARGET}`,
      type: "success",
    });
    expect(lastDescription(add)).toContain("Judge");
  } finally {
    add.mockRestore();
    view.unmount();
    queryClient.clear();
  }
});

test("what cannot move stays in question after the rest has moved", async () => {
  const transfer = await renderTransfer(["first-item", "second-item"]);
  const { view, queryClient } = transfer;
  const labels = messages.workspaces.copyToMatter;
  const answers = [
    valuesRefusal(JUDGE),
    valuesRefusal({ type: "files", count: 1, files: [ANNEX] }),
    Response.json(TRANSFERRED),
  ];
  transferResponse = async () =>
    answers.shift() ?? panic("One transfer too many");
  const add = spyOn(stellaToast, "add").mockReturnValue("transfer");
  try {
    await startMove(transfer);
    const asked = await secondStep(transfer);
    expect(asked.textContent).toContain(labels.mixedTitle);
    expect(asked.textContent).toContain("Judge");
    expect(asked.textContent).toContain("annex.pdf");
    await answerStep(transfer, "Move 1 item and delete information");
    await waitFor(() =>
      expect(view.getByRole("dialog").textContent).toContain(
        "Already moved: \u2068first-item\u2069",
      ),
    );
    const left = view.getByRole("dialog");
    expect(left.textContent).toContain("Some items cannot be moved");
    expect(left.textContent).toContain("second-item");
    expect(left.textContent.split("first-item")).toHaveLength(2);
    expect(transfers.at(-1)).toMatchObject({
      entityId: "first-item",
      deleteSource: true,
      confirmedDroppedColumns: "judge",
    });
    expect(transfers).toHaveLength(3);
    expect(add.mock.calls).toMatchObject([
      [
        {
          title: `1 item moved to the matter ${IN_TARGET}`,
          type: "success",
        },
      ],
    ]);

    // Closing keeps what stayed, and says nothing that is not so.
    fireEvent.click(
      within(left).getByRole("button", { name: messages.common.close }),
    );
    await closed(transfer);
    expect(transfers).toHaveLength(3);
    expect(add).toHaveBeenCalledTimes(1);
  } finally {
    add.mockRestore();
    view.unmount();
    queryClient.clear();
  }
});

test("both matters are read anew as soon as a part of the items has moved", async () => {
  const transfer = await renderTransfer(["first-item", "second-item"]);
  const { view, queryClient } = transfer;
  const readsOf = (workspaceId: string) => ({
    files: [...entitiesKeys.all(workspaceId), { filters: [] }],
    counts: [...entitiesKeys.all(workspaceId), "group-counts"],
    tasks: tasksQueryRoot(workspaceId),
    overview: workspacesKeys.overview(workspaceId),
    activity: workspacesKeys.overviewActivityAll(workspaceId),
  });
  const matters = {
    source: readsOf("source-matter"),
    target: readsOf("target-matter"),
    other: readsOf("other-matter"),
  };
  for (const reads of Object.values(matters)) {
    for (const queryKey of Object.values(reads)) {
      queryClient.setQueryData(queryKey, "read before the move");
    }
  }
  const staleReads = (reads: ReturnType<typeof readsOf>) =>
    Object.entries(reads)
      .filter(
        ([, queryKey]) => queryClient.getQueryState(queryKey)?.isInvalidated,
      )
      .map(([name]) => name);
  const answers = [Response.json(TRANSFERRED), valuesRefusal(JUDGE)];
  transferResponse = async () =>
    answers.shift() ?? panic("One transfer too many");
  const add = spyOn(stellaToast, "add").mockReturnValue("transfer");
  try {
    await startMove(transfer);
    const asked = await secondStep(transfer);
    expect(asked.textContent).toContain("Judge");
    expect(transfers).toHaveLength(2);

    const all = Object.keys(matters.source);
    expect(staleReads(matters.source)).toEqual(all);
    expect(staleReads(matters.target)).toEqual(all);
    expect(staleReads(matters.other)).toEqual([]);
  } finally {
    add.mockRestore();
    view.unmount();
    queryClient.clear();
  }
});

test("an item that loses only task links beside a refused file is not said to lose information", async () => {
  const transfer = await renderTransfer(["first-item", "second-item"]);
  const { view, queryClient } = transfer;
  const labels = messages.workspaces.copyToMatter;
  const answers = [
    linksRefusal(2),
    valuesRefusal({ type: "files", count: 1, files: [ANNEX] }),
    Response.json(TRANSFERRED),
  ];
  transferResponse = async () =>
    answers.shift() ?? panic("One transfer too many");
  try {
    await startMove(transfer);
    const { textContent } = await secondStep(transfer);
    expect(textContent).toContain(labels.taskLinksDescriptionSeveral);
    expect(textContent).toContain("2 task links");
    expect(textContent).not.toContain(labels.valuesGroup);
    // The button says that only one of the two goes.
    await answerStep(transfer, "Move 1 item");
    await waitFor(() =>
      expect(view.getByRole("dialog").textContent).toContain(
        "Already moved: \u2068first-item\u2069",
      ),
    );
    expect(transfers.at(2)).toMatchObject({
      confirmedTaskLinks: 2,
      entityId: "first-item",
    });
  } finally {
    view.unmount();
    queryClient.clear();
  }
});

test("an item that fails while a file still waits is named, and nothing is lost from sight", async () => {
  const transfer = await renderTransfer([
    "first-item",
    "second-item",
    "third-item",
  ]);
  const { view, queryClient } = transfer;
  const answers = [
    valuesRefusal(JUDGE),
    valuesRefusal({ type: "files", count: 1, files: [ANNEX] }),
    valuesRefusal(JUDGE),
    // The red button: the first item moves, the third is in use by now.
    Response.json(TRANSFERRED),
    Response.json({ code: "entity_transfer_source_in_use" }, { status: 409 }),
  ];
  transferResponse = async () =>
    answers.shift() ?? panic("One transfer too many");
  const add = spyOn(stellaToast, "add").mockReturnValue("transfer");
  try {
    await startMove(transfer);
    await answerStep(transfer, "Move 2 items and delete information");
    await waitFor(() => expect(add).toHaveBeenCalledTimes(1));
    expect(add.mock.lastCall?.[0]).toMatchObject({
      title: "1 item was not moved",
      type: "warning",
      // It stays until the person closes it.
      timeout: 0,
    });
    expect(lastDescription(add)).toBe(
      `third-item: ${messages.workspaces.copyToMatter.sourceInUse}`,
    );
    const step = view.getByRole("dialog");
    await waitFor(() =>
      expect(step.textContent).toContain(
        "Already moved: \u2068first-item\u2069",
      ),
    );
    expect(step.textContent).toContain("second-item");
    expect(step.textContent).toContain("annex.pdf");
    expect(transfers).toHaveLength(5);
  } finally {
    add.mockRestore();
    view.unmount();
    queryClient.clear();
  }
});

const CLOSED_QUESTIONS: { asks: string; loss: HandlerErrorDroppedColumns }[] = [
  { asks: "values", loss: JUDGE },
  { asks: "a file", loss: { type: "files", count: 1, files: [ANNEX] } },
];

test.each(CLOSED_QUESTIONS)(
  "closing the question about $asks moves, copies and deletes nothing",
  async ({ loss }) => {
    const transfer = await renderTransfer(["first-item"]);
    const { view, queryClient } = transfer;
    transferResponse = async () => valuesRefusal(loss);
    const add = spyOn(stellaToast, "add").mockReturnValue("transfer");
    try {
      await startMove(transfer);
      await answerStep(transfer, messages.common.close);
      await closed(transfer);
      // The refused question is all that was ever sent: it confirms nothing.
      expect(transfers).toHaveLength(1);
      expect(transfers.at(0)).not.toHaveProperty("confirmedDroppedColumns");
      expect(add).not.toHaveBeenCalled();
    } finally {
      add.mockRestore();
      view.unmount();
      queryClient.clear();
    }
  },
);

test.each([
  {
    list: "cannot be read",
    answer: async () => Response.json({ message: "Down" }, { status: 503 }),
    loss: JUDGE,
    says: messages.workspaces.copyToMatter.lossReasonUnnamed,
  },
  {
    list: "does not hold the target",
    answer: async () => Response.json({ workspaces: [] }),
    loss: CLOSED_QUESTIONS[1]?.loss ?? JUDGE,
    says: "the other matter has no column “Attachment”",
  },
])(
  "a transfer goes on without the matter's name when the list $list",
  async ({ answer, loss, says }) => {
    listMatters = answer;
    const transfer = await renderTransfer(["first-item"]);
    const { view, queryClient } = transfer;
    transferResponse = async () =>
      transfers.length === 1 ? valuesRefusal(loss) : Response.json(TRANSFERRED);
    const add = spyOn(stellaToast, "add").mockReturnValue("transfer");
    try {
      await startMove(transfer);
      expect((await secondStep(transfer)).textContent).toContain(says);
      await answerStep(transfer, messages.common.copy);
      await closed(transfer);
      expect(transfers).toHaveLength(2);
      expect(add.mock.lastCall?.[0]).toMatchObject({
        title: messages.workspaces.copyToMatter.copied,
        type: "success",
      });
    } finally {
      add.mockRestore();
      view.unmount();
      queryClient.clear();
    }
  },
);

test("a copy goes through when an older API does not say what it left out", async () => {
  const transfer = await renderTransfer(["first-item"]);
  const { view, queryClient, click, submit } = transfer;
  transferResponse = async () => Response.json({ entityId: "copied-item" });
  const add = spyOn(stellaToast, "add").mockReturnValue("transfer");
  try {
    await waitFor(() =>
      expect(isDisabledControl(submit(messages.common.copy))).toBe(false),
    );
    click(messages.common.copy);
    await closed(transfer);
    expect(transfers).toHaveLength(1);
    expect(add.mock.calls).toMatchObject([
      [
        {
          title: `Copied to the matter ${IN_TARGET}`,
          description: undefined,
          type: "success",
        },
      ],
    ]);
  } finally {
    add.mockRestore();
    view.unmount();
    queryClient.clear();
  }
});

test("a copy says which values and files it left out", async () => {
  const { view, queryClient, click, submit } = await renderTransfer([
    "first-item",
    "second-item",
  ]);
  transferResponse = async () =>
    Response.json({
      ...TRANSFERRED,
      droppedColumns: JUDGE.columns,
      droppedFiles: { count: 1, files: [ANNEX] },
    });
  const add = spyOn(stellaToast, "add").mockReturnValue("transfer");
  try {
    await waitFor(() =>
      expect(isDisabledControl(submit(messages.common.copy))).toBe(false),
    );
    click(messages.common.copy);
    await waitFor(() =>
      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({ type: "success" }),
      ),
    );
    expect(transfers).toHaveLength(2);
    // Both copies lack the same column; it is named once.
    const description = lastDescription(add);
    expect(description.split("Judge")).toHaveLength(2);
    expect(description).toContain("Without the files annex.pdf");
  } finally {
    add.mockRestore();
    view.unmount();
    queryClient.clear();
  }
});

/** Another dialog may be open by now, so the message names the item. */
const expectFirstItemReported = (add: Mock<(typeof stellaToast)["add"]>) => {
  const { description } =
    add.mock.lastCall?.[0] ?? panic("No notification was shown");
  const { textContent } = render(<div>{description}</div>).container;
  expect(textContent).toStartWith("first-item: ");
  expect(textContent).toContain("2 task links");
};

test("a move whose dialog is gone reports the task links instead of asking", async () => {
  const { view, queryClient, click, submit } = await renderTransfer([
    "first-item",
  ]);
  const labels = messages.workspaces.copyToMatter;
  const response = Promise.withResolvers<Response>();
  transferResponse = async () => await response.promise;
  const add = spyOn(stellaToast, "add").mockReturnValue("transfer");
  try {
    await waitFor(() =>
      expect(isDisabledControl(submit(messages.common.copy))).toBe(false),
    );
    click(labels.moveOption);
    click(labels.moveButton);
    await waitFor(() => expect(transfers).toHaveLength(1));
    fireEvent.click(view.getByTestId("replace-dialog"));
    await act(async () => {
      response.resolve(linksRefusal(2));
    });
    await waitFor(() =>
      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({ type: "error" }),
      ),
    );
    expectFirstItemReported(add);
    expect(view.queryByRole("alertdialog") === null).toBe(true);
  } finally {
    add.mockRestore();
    view.unmount();
    queryClient.clear();
  }
});

test("a dialog that goes after an item was refused still reports its task links", async () => {
  const { view, queryClient, click, submit } = await renderTransfer([
    "first-item",
    "second-item",
  ]);
  const labels = messages.workspaces.copyToMatter;
  const second = Promise.withResolvers<Response>();
  transferResponse = async () =>
    transfers.length === 1 ? linksRefusal(2) : await second.promise;
  const add = spyOn(stellaToast, "add").mockReturnValue("transfer");
  try {
    await waitFor(() =>
      expect(isDisabledControl(submit(messages.common.copy))).toBe(false),
    );
    click(labels.moveOption);
    click(labels.moveButton);
    await waitFor(() => expect(transfers).toHaveLength(2));
    fireEvent.click(view.getByTestId("replace-dialog"));
    await act(async () => {
      second.resolve(Response.json(TRANSFERRED));
    });
    await waitFor(() => expect(add).toHaveBeenCalledTimes(2));
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ type: "success" }),
    );
    expect(add.mock.lastCall?.[0]).toMatchObject({ type: "error" });
    expectFirstItemReported(add);
    expect(view.queryByRole("alertdialog") === null).toBe(true);
  } finally {
    add.mockRestore();
    view.unmount();
    queryClient.clear();
  }
});

test("a transfer that started before the subscription renders blocks a still-enabled submit", async () => {
  const { view, queryClient, submit } = await renderTransfer(["first-item"]);
  const pending = Promise.withResolvers<string[]>();
  const cache = queryClient.getMutationCache();
  const competing = cache.build(queryClient, {
    mutationKey: ["copy-to-matter", "source-matter"],
    mutationFn: async () => await pending.promise,
  });
  try {
    await waitFor(() =>
      expect(isDisabledControl(submit(messages.common.copy))).toBe(false),
    );
    await act(async () => {
      const delivery = competing.execute(undefined);
      const button = submit(messages.common.copy);
      expect(isDisabledControl(button)).toBe(false);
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
  const { view, queryClient, click, submit } = await renderTransfer([
    "first-item",
    "second-item",
  ]);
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
      expect(isDisabledControl(submit(messages.common.copy))).toBe(false),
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
      return Response.json(TRANSFERRED);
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
