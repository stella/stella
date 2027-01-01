import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { DOCUMENT_OCR_AVAILABILITY } from "@stll/api-contract/document-ocr-availability";
import type { DocumentOcrAvailability } from "@stll/api-contract/document-ocr-availability";
import { ORGANIZATION_ROLE_NAMES } from "@stll/auth-model";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json";

import { resolveActionCapabilities } from "./action-capabilities.logic";
import type { Capability } from "./action-capabilities.logic";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(new Request(input, init).url).pathname;
    if (path.endsWith("/organization-settings/deepl")) {
      return Response.json({ configured: true });
    }
    if (path.endsWith("/document-translations/prepare")) {
      return Response.json({ entityVersionId: "version", hasComments: false });
    }
    return Response.json(null);
  },
  { preconnect: () => undefined },
);
const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { ActionCapabilitiesProvider, CapabilityAction, useActionCapabilities } =
  await import("./capability-actions");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { aiAvailabilityOptions } =
  await import("@/lib/organization/ai-config-queries");
const { roleOptions } = await import("@/lib/auth-queries");
const { Menu, MenuPopup } = await import("@stll/ui/menu");
const { Button } = await import("@stll/ui/button");
const { RowFeatureMenuActions, RowOcrMenuActions, SelectionChatButton } =
  await import("@/routes/_protected.workspaces/$workspaceId/-components/row-actions");
const { TranslateDocumentDialog } =
  await import("@/routes/_protected.workspaces/$workspaceId/-components/translate-document-dialog");
const router = await import("@tanstack/react-router");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { toSafeId } = await import("@/lib/safe-id");
const { CommandActionItem } =
  await import("@/components/search-dialog-results");
const { COMMAND_ACTIONS } =
  await import("@/features/command-palette/lib/registry");
const { panic } = await import("better-result");
const commandAction = (() => {
  const action = COMMAND_ACTIONS.find((entry) => entry.id === "new-chat");
  if (action === undefined) {
    return panic("New chat command fixture is missing");
  }
  return action;
})();
const clients: InstanceType<typeof QueryClient>[] = [];
test("confirmed capability and role observations survive failed background refreshes", () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false } },
  });
  clients.push(client);
  const organizationId = "cached-capability-org";
  const aiKey = aiAvailabilityOptions({
    organizationId,
    userId: "cached-user",
  }).queryKey;
  client.setQueryData(aiKey, {
    available: true,
    unavailableReason: null,
    providerConfiguration: "allowed",
    deferredServiceTierAvailable: false,
    instanceProvisioned: false,
    mockAnswers: false,
    computer: { status: "none" },
    computerActionKinds: [],
    orgConfigured: true,
  });
  client.setQueryData(roleOptions.queryKey, "admin");
  for (const queryKey of [aiKey, roleOptions.queryKey]) {
    const query =
      client.getQueryCache().find({ queryKey }) ??
      panic("Cached capability fixture is missing");
    query.setState({
      status: "error",
      error: new Error("Background refresh failed"),
      fetchStatus: "idle",
    });
  }
  const Probe = () => {
    const capabilities = useActionCapabilities({
      capability: "ai",
      actionKind: "versions.summarize",
    });
    return (
      <span>
        {capabilities.role}:{capabilities.capabilities.ai.type}
      </span>
    );
  };
  render(
    <QueryClientProvider client={client}>
      <AuthenticatedUserProvider
        user={{
          activeOrganizationId: organizationId,
          email: "member@example.test",
          id: "cached-user",
          image: null,
          name: "Member",
          preferredName: null,
          timezoneId: "UTC",
          wordEditShortcut: null,
        }}
      >
        <Probe />
      </AuthenticatedUserProvider>
    </QueryClientProvider>,
  );
  expect(screen.getByText("admin:available")).toBeDefined();
});
afterEach(() => {
  cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const entity = {
  entityId: toSafeId<"entity">("entity"),
  kind: "document",
  name: "document",
  parentId: null,
  createdAt: "2025-01-01T00:00:00.000Z",
  createdBy: null,
  createdByUserId: null,
  createdByImage: null,
  createdByDeletedAt: null,
  updatedAt: null,
  version: 1,
  currentVersionReference: null,
  status: null,
  priority: null,
  listItemType: null,
  dueDate: null,
  agendaKind: "task",
  startAt: null,
  endAt: null,
  occurredAt: null,
  remindAt: null,
  allDay: false,
  timeZone: null,
  location: null,
  onlineMeetingUrl: null,
  availability: null,
  sensitivity: null,
  organizer: null,
  attendees: null,
  recurrence: null,
  agendaSource: "manual",
  externalSource: null,
  externalId: null,
  externalChangeKey: null,
  externalICalUid: null,
  readOnly: false,
  sortOrder: null,
  activeEditBy: null,
  cellMetadata: {},
  assignees: [],
  fields: {},
} satisfies Parameters<typeof RowFeatureMenuActions>[0]["entity"];
const surfaces = [
  {
    name: "file context menu",
    capability: "deepl",
    surface: "menu",
    label: messages.common.translate,
  },
  {
    name: "document toolbar",
    capability: "deepl",
    surface: "control",
    label: messages.common.translate,
  },
  {
    name: "row actions",
    capability: "ocr",
    surface: "menu",
    label: messages.workspaces.files.queueForOcr,
  },
  {
    name: "command palette",
    capability: "ai",
    surface: "control",
    label: "Run action",
  },
  {
    name: "selection chat",
    capability: "ai",
    surface: "control",
    label: messages.common.ask,
  },
  {
    name: "chat insert",
    capability: "ai",
    surface: "menu",
    label: messages.chat.chatAbout,
  },
] as const satisfies readonly {
  name: string;
  capability: Capability;
  surface: "menu" | "control";
  label: string;
}[];

test("an unavailable flex control keeps its layout and remains explanatory", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  const value = resolveActionCapabilities({
    role: "admin",
    ai: false,
    deepl: false,
    ocr: DOCUMENT_OCR_AVAILABILITY.unconfigured,
    desktop: "none",
    settings: undefined,
  });

  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <ActionCapabilitiesProvider value={value}>
          <div className="flex" data-testid="flex-parent">
            <CapabilityAction
              action={{ capability: "ai", actionKind: "versions.summarize" }}
              surface="control"
            >
              {(capabilityProps) => (
                <Button
                  render={
                    <button className="min-w-0 flex-1 truncate" type="button" />
                  }
                  {...capabilityProps}
                >
                  {messages.common.translate}
                </Button>
              )}
            </CapabilityAction>
          </div>
        </ActionCapabilitiesProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );

  const parent = screen.getByTestId("flex-parent");
  const control = screen.getByRole("button", {
    name: messages.common.translate,
  });
  expect(control.parentElement).toBe(parent);
  expect(control.classList.contains("min-w-0")).toBe(true);
  expect(control.classList.contains("flex-1")).toBe(true);
  expect(control.classList.contains("truncate")).toBe(true);
  expect(control.classList.contains("opacity-64")).toBe(true);
  expect(control.classList.contains("cursor-not-allowed")).toBe(true);
  expect(control.getAttribute("aria-disabled")).toBe("true");
  control.focus();
  expect(document.activeElement).toBe(control);

  fireEvent.click(control);
  expect(
    await screen.findByRole("link", {
      name: messages.capabilityActions.openSettings,
    }),
  ).toBeTruthy();
  fireEvent.keyDown(control, { key: "Escape" });
  await waitFor(() =>
    expect(control.getAttribute("aria-expanded")).toBe("false"),
  );
  fireEvent.keyDown(control, { key: "Enter" });
  expect(
    await screen.findByRole("link", {
      name: messages.capabilityActions.openSettings,
    }),
  ).toBeTruthy();
});

for (const fixture of surfaces) {
  describe(`${fixture.name} shared renderer admission`, () => {
    for (const role of ORGANIZATION_ROLE_NAMES) {
      for (const available of [false, true]) {
        test(`${role}: ${available ? "available action retains behavior" : "unavailable action cannot activate"}`, async () => {
          let calls = 0;
          const client = new QueryClient({
            defaultOptions: { queries: { retry: false } },
          });
          clients.push(client);
          const value = resolveActionCapabilities({
            role,
            ai: fixture.name === "document toolbar" ? false : available,
            deepl: available,
            ocr: available
              ? DOCUMENT_OCR_AVAILABILITY.live
              : DOCUMENT_OCR_AVAILABILITY.unconfigured,
            desktop: available ? "current" : "none",
            settings: undefined,
          });
          const action = (() => {
            switch (fixture.name) {
              case "selection chat":
                return (
                  <SelectionChatButton
                    onChatAbout={() => {
                      calls += 1;
                    }}
                  />
                );
              case "command palette":
                return (
                  <CommandActionItem
                    action={{ ...commandAction, title: "Run action" }}
                    onSelect={() => {
                      calls += 1;
                    }}
                  />
                );
              case "document toolbar":
                return (
                  <TranslateDocumentDialog
                    workspaceId="matter"
                    viewId="view"
                    entityId="entity"
                    fieldId="field"
                    entityVersionKey="1"
                    isDocx={false}
                  />
                );
              case "row actions":
                return (
                  <RowOcrMenuActions
                    canRunOcr
                    isPending={false}
                    onRun={async () => {
                      calls += 1;
                    }}
                    rowSources={[]}
                    selectedSource={undefined}
                  />
                );
              case "file context menu":
              case "chat insert":
                return (
                  <RowFeatureMenuActions
                    canCreateEntity
                    entity={entity}
                    file={null}
                    isBulk={false}
                    isFolder={false}
                    onChatAbout={() => {
                      calls += 1;
                    }}
                    onEditPages={undefined}
                    onOpenVersionHistory={undefined}
                    onTranslate={() => {
                      calls += 1;
                    }}
                    translationTarget={
                      fixture.name === "file context menu"
                        ? {
                            encrypted: false,
                            fieldId: "field",
                            mimeType: "application/pdf",
                          }
                        : null
                    }
                  />
                );
              default:
                fixture satisfies never;
                return panic("Unexpected action fixture");
            }
          })();
          const root = router.createRootRoute({ component: router.Outlet });
          const protectedRoute = router.createRoute({
            getParentRoute: () => root,
            id: "_protected",
            beforeLoad: () => ({
              user: { activeOrganizationId: "organization-a" },
            }),
            component: router.Outlet,
          });
          const route = router.createRoute({
            getParentRoute: () => protectedRoute,
            path: "/",
            component: () =>
              fixture.surface === "menu" ? (
                <Menu open>
                  <MenuPopup>{action}</MenuPopup>
                </Menu>
              ) : (
                action
              ),
          });
          const appRouter = router.createRouter({
            history: router.createMemoryHistory({ initialEntries: ["/"] }),
            routeTree: root.addChildren([protectedRoute.addChildren([route])]),
            isServer: false,
          });
          await appRouter.load();
          render(
            <QueryClientProvider client={client}>
              <IntlProvider locale="en" messages={messages} timeZone="UTC">
                <ActionCapabilitiesProvider value={value}>
                  <FormattingProvider locale="en" timeZone="UTC">
                    <router.RouterProvider router={appRouter} />
                  </FormattingProvider>
                </ActionCapabilitiesProvider>
              </IntlProvider>
            </QueryClientProvider>,
          );
          const actionRole = fixture.surface === "menu" ? "menuitem" : "button";
          if (!available && value.role === "member") {
            expect(
              screen.queryByRole(actionRole, { name: fixture.label }),
            ).toBeNull();
            expect(screen.queryAllByRole("link")).toHaveLength(0);
            expect(calls).toBe(0);
            return;
          }
          const control = await screen.findByRole(actionRole, {
            name: fixture.label,
          });
          if (available) {
            expect(isDisabledControl(control)).toBe(false);
            expect(screen.queryAllByRole("link")).toHaveLength(0);
            fireEvent.click(control);
            if (fixture.name === "document toolbar") {
              expect(await screen.findByRole("dialog")).toBeTruthy();
              await waitFor(() => {
                const provider = document.querySelector(
                  'input[value="translated:deepl"]',
                );
                expect(
                  provider instanceof HTMLInputElement && provider.checked,
                ).toBe(true);
              });
            } else {
              expect(calls).toBe(1);
            }
            return;
          }
          expect(control.getAttribute("aria-disabled")).toBe("true");
          const descriptionId = control.getAttribute("aria-describedby");
          expect(descriptionId).toBeTruthy();
          expect(
            document.querySelector(`#${CSS.escape(descriptionId ?? "")}`)
              ?.textContent.length,
          ).toBeGreaterThan(0);
          if (fixture.surface === "control") {
            expect(
              document
                .querySelector(`#${CSS.escape(descriptionId ?? "")}`)
                ?.classList.contains("sr-only"),
            ).toBe(true);
          }
          const state = value.capabilities[fixture.capability];
          expect(state.type).toBe("unavailable");
          if (fixture.surface === "control") {
            expect(control.classList.contains("opacity-64")).toBe(true);
            expect(
              screen.queryByRole("link", {
                name: messages.capabilityActions.openSettings,
              }),
            ).toBeNull();
            fireEvent.click(control);
            if (fixture.name === "document toolbar") {
              expect(
                await screen.findByText(
                  messages.capabilityActions.deeplPdfRequired,
                  { selector: "[data-slot='popover-popup'] span" },
                ),
              ).toBeTruthy();
            }
          }
          const settingsItems = await screen.findAllByRole(
            fixture.surface === "menu" ? "menuitem" : "link",
            { name: messages.capabilityActions.openSettings },
          );
          if (state.type === "unavailable") {
            expect(
              settingsItems.some(
                (item) => item.getAttribute("href") === state.settingsLink,
              ),
            ).toBe(true);
          }
          if (fixture.surface === "menu") {
            control.focus();
            fireEvent.keyDown(control, { key: "ArrowDown" });
            await waitFor(() => {
              expect(
                settingsItems.some((item) => item === document.activeElement),
              ).toBe(true);
            });
          }
          if (fixture.surface === "control") {
            fireEvent.keyDown(control, { key: "Escape" });
            await waitFor(() => {
              expect(control.getAttribute("aria-expanded")).toBe("false");
            });
          } else {
            fireEvent.click(control);
          }
          fireEvent.keyDown(control, { key: "Enter" });
          if (fixture.surface === "control") {
            expect(
              await screen.findByRole("link", {
                name: messages.capabilityActions.openSettings,
              }),
            ).toBeTruthy();
          }
          expect(calls).toBe(0);
          if (fixture.surface === "menu") {
            expect(screen.queryByRole("dialog")).toBeNull();
          }
        });
      }
    }
  });
}

test("document toolbar preserves an unknown DeepL availability explanation", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  const root = router.createRootRoute({ component: router.Outlet });
  const protectedRoute = router.createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({
      user: { activeOrganizationId: "organization-a" },
    }),
    component: router.Outlet,
  });
  const route = router.createRoute({
    getParentRoute: () => protectedRoute,
    path: "/",
    component: () => (
      <TranslateDocumentDialog
        workspaceId="matter"
        viewId="view"
        entityId="entity"
        fieldId="field"
        entityVersionKey="1"
        isDocx={false}
      />
    ),
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: ["/"] }),
    routeTree: root.addChildren([protectedRoute.addChildren([route])]),
    isServer: false,
  });
  await appRouter.load();
  const value = resolveActionCapabilities({
    role: "admin",
    ai: false,
    deepl: { status: "error" },
    ocr: DOCUMENT_OCR_AVAILABILITY.unconfigured,
    desktop: "none",
    settings: undefined,
  });
  expect(value.capabilities.deepl).toMatchObject({
    type: "unavailable",
    reason: "availabilityUnknown",
  });
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <ActionCapabilitiesProvider value={value}>
          <FormattingProvider locale="en" timeZone="UTC">
            <router.RouterProvider router={appRouter} />
          </FormattingProvider>
        </ActionCapabilitiesProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  const control = await screen.findByRole("button", {
    name: messages.common.translate,
  });
  fireEvent.click(control);
  expect(
    await screen.findByText(messages.capabilityActions.availabilityUnknown, {
      selector: "[data-slot='popover-popup'] span",
    }),
  ).toBeTruthy();
  expect(
    screen.queryByText(messages.capabilityActions.deeplPdfRequired, {
      selector: "[data-slot='popover-popup'] span",
    }),
  ).toBeNull();
});

describe("OCR batch help", () => {
  // An administrator sees the action in every status, so the absence of
  // help below is not the absence of the whole row.
  const renderOcrActions = async (status: DocumentOcrAvailability) => {
    const runs = { count: 0 };
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    clients.push(client);
    render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <ActionCapabilitiesProvider
            value={resolveActionCapabilities({
              role: "admin",
              ai: true,
              deepl: true,
              ocr: status,
              desktop: "current",
              settings: undefined,
            })}
          >
            <Menu open>
              <MenuPopup>
                <RowOcrMenuActions
                  canRunOcr
                  isPending={false}
                  onRun={async () => {
                    runs.count += 1;
                  }}
                  rowSources={[]}
                  selectedSource={undefined}
                />
              </MenuPopup>
            </Menu>
          </ActionCapabilitiesProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );
    const queue = await screen.findByRole("menuitem", {
      name: messages.workspaces.files.queueForOcr,
    });
    return { queue, runs };
  };

  test("a batched deployment offers help that is its own menu item", async () => {
    const { queue, runs } = await renderOcrActions(
      DOCUMENT_OCR_AVAILABILITY.batched,
    );
    const help = screen.getByRole("menuitem", {
      name: messages.workspaces.files.ocrBatchHelp,
    });

    queue.focus();
    fireEvent.keyDown(queue, { key: "ArrowDown" });
    await waitFor(() => {
      expect(document.activeElement).toBe(help);
    });
    fireEvent.click(help);
    fireEvent.keyDown(help, { key: "Enter" });
    expect(runs.count).toBe(0);
    expect(
      screen.getByRole("menuitem", {
        name: messages.workspaces.files.queueForOcr,
      }),
    ).toBe(queue);

    fireEvent.click(queue);
    expect(runs.count).toBe(1);
  });

  test.each([
    DOCUMENT_OCR_AVAILABILITY.live,
    DOCUMENT_OCR_AVAILABILITY.unconfigured,
  ])("no batch help while OCR is $type", async (status) => {
    await renderOcrActions(status);

    expect(
      screen.queryByRole("menuitem", {
        name: messages.workspaces.files.ocrBatchHelp,
      }),
    ).toBeNull();
  });
});
