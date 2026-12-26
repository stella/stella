import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import { personContact } from "@/__fixtures__/person-contact";
import messages from "@/i18n/langs/en.json";
import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const { act } = await import("react");
const { cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { PartiesSection } = await import("./parties-section");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { useUpdateContact } = await import("@/lib/contacts/mutations");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { STALE_TIME } = await import("@/lib/consts");
const { workspaceContactsOptions } =
  await import("@/lib/workspaces/queries/workspace-contacts");

type ContactRead = NonNullable<
  Awaited<
    ReturnType<
      NonNullable<ReturnType<typeof workspaceContactsOptions>["queryFn"]>
    >
  >
>;
const WORKSPACE_ID = "00000000-0000-4000-8000-000000000001";
const ORGANIZATION_ID = toSafeId<"organization">("organization-parties-test");
const TEST_USER = {
  activeOrganizationId: ORGANIZATION_ID,
  id: "user-parties-test",
  email: "member@example.test",
  image: null,
  name: "Test member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const originalFetch = globalThis.fetch;
const clients: InstanceType<typeof QueryClient>[] = [];

afterEach(() => {
  cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const renderParties = async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  clients.push(client);
  const root = createRootRoute({
    component: () => <PartiesSection workspaceId={WORKSPACE_ID} />,
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <AuthenticatedUserProvider user={TEST_USER}>
          <QueryClientProvider client={client}>
            <RouterProvider router={router} />
          </QueryClientProvider>
        </AuthenticatedUserProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
  return view;
};

test.each([
  { kind: "client", status: 500, code: "internal_server_error" },
  { kind: "personal", status: 500, code: "internal_server_error" },
  { kind: "client", status: 422, code: "matter_contact_capacity_exceeded" },
  { kind: "personal", status: 422, code: "matter_contact_capacity_exceeded" },
])(
  "a failed $kind contacts read ($code) shows an error and retry",
  async ({ kind, status, code }) => {
    let reads = 0;
    const initialRead = Promise.withResolvers<Response>();
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        if (url.pathname === `/v1/workspaces/${WORKSPACE_ID}`) {
          return Response.json({
            id: WORKSPACE_ID,
            name: "Matter",
            client:
              kind === "personal"
                ? null
                : {
                    id: "00000000-0000-4000-a000-000000000001",
                    type: "person",
                    displayName: "Client",
                    color: null,
                  },
          });
        }
        if (url.pathname === `/v1/workspaces/${WORKSPACE_ID}/contacts`) {
          reads += 1;
          if (reads === 1) {
            return await initialRead.promise;
          }
          return Response.json({
            contacts: [],
            overflow: false,
          } satisfies ContactRead);
        }
        throw new Error(`Unexpected parties transport: ${url.pathname}`);
      },
      { preconnect: () => undefined },
    );
    const view = await renderParties();
    await waitFor(() =>
      expect(
        view.getByRole("status", { name: messages.common.loading }),
      ).toBeDefined(),
    );
    expect(view.queryByText(messages.workspaces.parties.noParties)).toBeNull();
    await act(async () => {
      initialRead.resolve(
        Response.json({ code, message: "Internal read details" }, { status }),
      );
    });
    await waitFor(() =>
      expect(view.getByRole("alert").textContent).toContain(
        status === 422
          ? messages.errors.apiCodes.matterContactCapacityExceeded
          : messages.errors.actionFailed,
      ),
    );
    expect(view.queryByText(messages.workspaces.parties.noParties)).toBeNull();
    expect(view.queryByText("Internal read details")).toBeNull();
    fireEvent.click(view.getByRole("button", { name: messages.common.retry }));
    await waitFor(() =>
      expect(
        view.getByText(messages.workspaces.parties.noParties),
      ).toBeDefined(),
    );
    expect(view.queryByRole("alert")).toBeNull();
    expect(reads).toBe(2);
  },
);

test.each(["client", "personal"])(
  "an overflowing %s matter retains visible links and allows removing them",
  async (kind) => {
    const links = Array.from(
      { length: 101 },
      (_, index) =>
        ({
          id: toSafeId<"workspaceContact">(
            `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
          ),
          workspaceId: toSafeId<"workspace">(WORKSPACE_ID),
          organizationId: toSafeId<"organization">("org_parties"),
          contactId: toSafeId<"contact">(
            `00000000-0000-4000-9000-${String(index + 1).padStart(12, "0")}`,
          ),
          role: "witness" as const,
          isPrimary: false,
          notes: null,
          createdAt: "2026-10-01T00:00:00.000Z",
          contact: {
            id: toSafeId<"contact">(
              `00000000-0000-4000-9000-${String(index + 1).padStart(12, "0")}`,
            ),
            type: "person" as const,
            displayName: `Witness ${index + 1}`,
            color: null,
          },
        }) satisfies ContactRead["contacts"][number],
    );
    const initialRead = Promise.withResolvers<Response>();
    const deletions: string[] = [];
    let reads = 0;
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        if (url.pathname === `/v1/workspaces/${WORKSPACE_ID}`) {
          return Response.json({
            id: WORKSPACE_ID,
            name: "Matter",
            client:
              kind === "personal"
                ? null
                : {
                    id: "00000000-0000-4000-a000-000000000001",
                    type: "person",
                    displayName: "Client",
                    color: null,
                  },
          });
        }
        if (url.pathname === `/v1/workspaces/${WORKSPACE_ID}/contacts`) {
          reads += 1;
          if (reads === 1) {
            return await initialRead.promise;
          }
          return Response.json({
            contacts: links.slice(1),
            overflow: false,
          } satisfies ContactRead);
        }
        if (
          (init?.method ??
            (input instanceof Request ? input.method : "GET")) === "DELETE"
        ) {
          deletions.push(url.pathname);
          return Response.json({ success: true });
        }
        throw new Error(`Unexpected parties transport: ${url.pathname}`);
      },
      { preconnect: () => undefined },
    );
    const view = await renderParties();
    await waitFor(() =>
      expect(
        view.getByRole("status", { name: messages.common.loading }),
      ).toBeDefined(),
    );
    expect(view.queryByText(messages.workspaces.parties.noParties)).toBeNull();
    await act(async () => {
      initialRead.resolve(
        Response.json({
          contacts: links.slice(0, 100),
          overflow: true,
        } satisfies ContactRead),
      );
    });
    await waitFor(() =>
      expect(view.getByRole("status").textContent).toContain(
        messages.errors.apiCodes.matterContactCapacityExceeded,
      ),
    );
    expect(
      view.getAllByRole("button", {
        name: messages.workspaces.parties.removeParty,
      }),
    ).toHaveLength(100);
    expect(view.getByText("Witness 1")).toBeDefined();
    expect(view.queryByText("Witness 101")).toBeNull();
    const button = view
      .getAllByRole("button", { name: messages.workspaces.parties.removeParty })
      .at(0);
    expect(button).toBeDefined();
    if (!button) {
      throw new Error("expected a remove contact link button");
    }
    const removedLink = links.at(0);
    if (!removedLink) {
      throw new Error("expected a first contact link fixture");
    }
    fireEvent.click(button);
    const title = messages.workspaces.parties.removePartyTitle.replace(
      "{name}",
      "Witness 1",
    );
    const cancelled = await view.findByRole("alertdialog", { name: title });
    fireEvent.click(
      within(cancelled).getByRole("button", { name: messages.common.cancel }),
    );
    await waitFor(() =>
      expect(view.queryByRole("alertdialog") === null).toBe(true),
    );
    expect(deletions).toEqual([]);

    fireEvent.click(button);
    const dialog = await view.findByRole("alertdialog", { name: title });
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: messages.workspaces.parties.removeParty,
      }),
    );
    await waitFor(() =>
      expect(deletions).toEqual([
        `/v1/workspaces/${WORKSPACE_ID}/contacts/${removedLink.id}`,
      ]),
    );
    await waitFor(() => expect(view.getByText("Witness 101")).toBeDefined());
    expect(view.queryByText("Witness 1")).toBeNull();
    expect(view.queryByRole("status")).toBeNull();
    expect(
      view.getAllByRole("button", {
        name: messages.workspaces.parties.removeParty,
      }),
    ).toHaveLength(100);
  },
);

test("creating a client from a personal matter sends a replay key and no contact id", async () => {
  const contactId = "00000000-0000-4000-9000-000000000010";
  const createRequests: {
    body: Record<string, unknown>;
    replayKey: string | null;
  }[] = [];
  const workspaceUpdates: { body: unknown; replayKey: string | null }[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (
        url.pathname === `/v1/workspaces/${WORKSPACE_ID}` &&
        request.method === "GET"
      ) {
        return Response.json({
          id: WORKSPACE_ID,
          name: "Matter",
          client: null,
        });
      }
      if (url.pathname === `/v1/workspaces/${WORKSPACE_ID}/contacts`) {
        return Response.json({
          contacts: [],
          overflow: false,
        } satisfies ContactRead);
      }
      if (url.pathname === "/v1/workspaces") {
        return Response.json({ workspaces: [] });
      }
      if (url.pathname === "/v1/contacts/search") {
        return Response.json({ items: [] });
      }
      if (url.pathname === "/v1/contacts" && request.method === "PUT") {
        const body = await request.json();
        createRequests.push({
          body,
          replayKey: request.headers.get("Idempotency-Key"),
        });
        return Response.json({
          id: contactId,
          type: "person",
          displayName: "Avery Counsel",
          ...body,
        });
      }
      if (
        url.pathname === `/v1/workspaces/${WORKSPACE_ID}` &&
        request.method === "POST"
      ) {
        workspaceUpdates.push({
          body: await request.json(),
          replayKey: request.headers.get("Idempotency-Key"),
        });
        return Response.json({});
      }
      throw new Error(
        `Unexpected parties transport: ${request.method} ${url.pathname}`,
      );
    },
    { preconnect: () => undefined },
  );

  await renderParties();
  await waitFor(() =>
    expect(
      screen.getByRole("button", {
        name: messages.workspaces.parties.promoteCta,
      }),
    ).toBeDefined(),
  );
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.workspaces.parties.promoteCta,
    }),
  );
  fireEvent.input(screen.getByRole("combobox"), {
    target: { value: "Avery Counsel" },
    inputType: "insertText",
  });
  const createChoice = await screen.findByText(
    messages.contacts.createPerson.replace("{name}", "Avery Counsel"),
  );
  fireEvent.click(createChoice);

  await waitFor(() => expect(createRequests).toHaveLength(1));
  const createRequest = createRequests.at(0);
  expect(createRequest).toBeDefined();
  if (!createRequest) {
    throw new Error("expected a contact creation request");
  }
  // The server mints the contact id; the replay key makes a retry safe.
  expect(typeof createRequest.replayKey).toBe("string");
  expect(createRequest.body).toMatchObject({
    displayName: "Avery Counsel",
    type: "person",
  });
  expect(createRequest.body["id"]).toBeUndefined();
  expect(screen.getByText("Avery Counsel")).toBeDefined();

  const promoteButton = screen
    .getAllByRole("button", { name: messages.workspaces.parties.promoteCta })
    .find(
      (button) =>
        !isDisabledControl(button) &&
        button.getAttribute("aria-disabled") !== "true",
    );
  expect(promoteButton).toBeDefined();
  if (!promoteButton) {
    throw new Error("expected a selected client to enable promotion");
  }
  fireEvent.click(promoteButton);
  await waitFor(() => expect(workspaceUpdates).toHaveLength(1));
  expect(workspaceUpdates).toEqual([
    {
      body: { clientId: contactId, expectedClientId: null },
      replayKey: null,
    },
  ]);
});

const PARTY_CONTACT_ID = toSafeId<"contact">(
  "00000000-0000-4000-a000-000000000002",
);
const PARTY_CONTACT = personContact({
  id: PARTY_CONTACT_ID,
  organizationId: ORGANIZATION_ID,
  displayName: "Marta Holm",
});
const RENAME_CONTACT = "rename-contact";

/** The contact page's own save, as the matter's sheet stays cached. */
const RenameContact = () => {
  const updateContact = useUpdateContact({
    contactId: PARTY_CONTACT_ID,
    changeShows: "as-notice",
  });
  return (
    <button
      data-testid={RENAME_CONTACT}
      onClick={() =>
        updateContact.mutate({
          contactId: PARTY_CONTACT_ID,
          organizationId: ORGANIZATION_ID,
          read: PARTY_CONTACT,
          displayName: "Marta Lindqvist",
        })
      }
      type="button"
    />
  );
};

test("a matter's parties show a contact's new name after it is saved", async () => {
  let displayName = "Marta Holm";
  let reads = 0;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (
        request.method === "POST" &&
        pathname === `/v1/contacts/${PARTY_CONTACT_ID}`
      ) {
        displayName = "Marta Lindqvist";
        return Response.json({ id: PARTY_CONTACT_ID });
      }
      if (pathname === `/v1/workspaces/${WORKSPACE_ID}`) {
        return Response.json({
          id: WORKSPACE_ID,
          name: "Matter",
          client: null,
        });
      }
      if (pathname === `/v1/workspaces/${WORKSPACE_ID}/contacts`) {
        reads += 1;
        return Response.json({
          contacts: [
            {
              id: "00000000-0000-4000-a000-000000000003",
              role: "opposing_party",
              contact: {
                id: PARTY_CONTACT_ID,
                type: "person",
                displayName,
                color: null,
              },
            },
          ],
          overflow: false,
        });
      }
      throw new TypeError(`Unexpected parties transport: ${pathname}`);
    },
    { preconnect: () => undefined },
  );
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: STALE_TIME.FIVE.MINUTES },
    },
  });
  clients.push(client);
  client.setQueryData(sessionOptions.queryKey, {
    user: { ...MEMBER_SESSION.user, id: TEST_USER.id },
    session: {
      ...MEMBER_SESSION.session,
      activeOrganizationId: ORGANIZATION_ID,
    },
  });
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => <PartiesSection workspaceId={WORKSPACE_ID} />,
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <AuthenticatedUserProvider user={TEST_USER}>
          <QueryClientProvider client={client}>
            <RouterProvider router={router} />
            <RenameContact />
          </QueryClientProvider>
        </AuthenticatedUserProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
  await screen.findByText("Marta Holm");
  await act(async () => {
    fireEvent.click(screen.getByTestId(RENAME_CONTACT));
  });
  await screen.findByText("Marta Lindqvist");
  expect(reads).toBe(2);
});
