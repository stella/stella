import type { ComponentProps, ReactElement } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { DOCUMENT_OCR_AVAILABILITY } from "@stll/api-contract/document-ocr-availability";
import { PROPERTY_OPTION_IN_USE_CODE } from "@stll/api-contract/property-policy";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { aiUnavailableResponse } from "@/__fixtures__/ai-availability";
import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";
import type { WorkspaceProperty } from "@/lib/types";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { ActionCapabilitiesProvider } =
  await import("@/lib/organization/feature-access/capability-actions");
const { resolveActionCapabilities } =
  await import("@/lib/organization/feature-access/action-capabilities.logic");
const { propertiesOptions } =
  await import("@/lib/workspaces/queries/properties");
const { toSafeId } = await import("@/lib/safe-id");
const { CreateProperty } = await import("./create-property");

const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(() => {
  cleanup();
  mock.restore();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

type BuiltInTriggerVariant = Exclude<
  NonNullable<ComponentProps<typeof CreateProperty>["triggerVariant"]>,
  "none"
>;
const triggerVariants = {
  labelled: "labelled",
  icon: "icon",
  panel: "panel",
  "blank-cell": "blank-cell",
  rail: "rail",
} as const satisfies { [Variant in BuiltInTriggerVariant]: Variant };

/** Renders for a member whose organization has no AI. */
const renderWithoutAi = async (children: ReactElement) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  const capabilities = resolveActionCapabilities({
    role: "member",
    ai: false,
    deepl: false,
    ocr: DOCUMENT_OCR_AVAILABILITY.unconfigured,
    desktop: "none",
    settings: undefined,
  });
  expect(capabilities.capabilities.ai.type).toBe("unavailable");
  const user = {
    activeOrganizationId: "organization-a",
    email: "member@example.test",
    id: "member",
    image: null,
    name: "Member",
    preferredName: null,
    timezoneId: "UTC",
    wordEditShortcut: null,
  } satisfies AuthenticatedUser;
  const root = router.createRootRoute({ component: router.Outlet });
  const protectedRoute = router.createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ user }),
    component: router.Outlet,
  });
  const route = router.createRoute({
    getParentRoute: () => protectedRoute,
    path: "/",
    component: () => children,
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
        <ActionCapabilitiesProvider value={capabilities}>
          <FormattingProvider locale="en" timeZone="UTC">
            <AuthenticatedUserProvider user={user}>
              <router.RouterProvider router={appRouter} />
            </AuthenticatedUserProvider>
          </FormattingProvider>
        </ActionCapabilitiesProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return client;
};

test("a refused save says why in its place and leads through what to give back", async () => {
  const content = {
    version: 1,
    type: "single-select",
    options: [
      { value: "NDA", color: "red" },
      { value: "Lease", color: "green" },
      { value: "Loan", color: "blue" },
    ],
    fallback: null,
  } satisfies WorkspaceProperty["content"];
  const property = {
    id: toSafeId<"property">("kind"),
    workspaceId: toSafeId<"workspace">("matter"),
    name: "Kind",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    kinds: null,
    status: "fresh",
    content,
    tool: { version: 1, type: "manual-input" },
  } satisfies WorkspaceProperty;
  const saved: unknown[] = [];
  let optionsInUse = [
    { option: "NDA", columns: ["Penalty"] },
    { option: "Lease", columns: ["Rent", "Term"] },
  ];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname.endsWith("/ai-availability")) {
        return Response.json(aiUnavailableResponse());
      }
      if (request.method === "GET") {
        return Response.json([property]);
      }
      const body: unknown = await request.json();
      saved.push(body);
      return optionsInUse.length === 0
        ? Response.json(null)
        : Response.json(
            {
              code: PROPERTY_OPTION_IN_USE_CODE,
              message: "Server wording",
              optionsInUse,
            },
            { status: 409 },
          );
    },
    { preconnect: () => undefined },
  );
  const notices = spyOn(stellaToast, "add");
  await renderWithoutAi(
    <CreateProperty
      workspaceId="matter"
      propertyId="kind"
      triggerVariant="labelled"
    />,
  );
  const press = async (button: HTMLElement) => {
    await act(async () => {
      fireEvent.click(button);
    });
  };
  const save = () =>
    screen.getByRole("button", { name: messages.common.saveChanges });
  const describedAs = (control: HTMLElement) =>
    (control.getAttribute("aria-describedby") ?? "")
      .split(" ")
      .map((id) => document.querySelector(`[id="${id}"]`)?.textContent)
      .join(" ");

  await press(
    await screen.findByRole("button", {
      name: messages.workspaces.properties.newColumn,
    }),
  );
  await screen.findByDisplayValue("NDA");
  await press(
    screen.getByRole("button", {
      name: messages.workspaces.properties.chipText,
    }),
  );
  const warning = messages.workspaces.properties.typeChangeWarning;
  expect(screen.queryByText(warning) === null).toBe(false);
  await press(save());
  const restoreFormat = await screen.findByRole("button", {
    name: messages.workspaces.properties.formatInUseRestore,
  });
  expect(describedAs(restoreFormat)).toBe(
    "The format can't be changed while the conditions of the columns “Penalty”, “Rent”, and “Term” use the options “NDA” and “Lease”.",
  );
  expect(screen.queryByText(warning) === null).toBe(true);
  expect(document.activeElement === restoreFormat).toBe(true);
  await press(restoreFormat);
  expect(document.activeElement === save()).toBe(true);

  const nda = screen.getByDisplayValue("NDA");
  await act(async () => {
    fireEvent.change(nda, { target: { value: "Confidentiality" } });
    fireEvent.blur(nda);
  });
  await press(
    screen.getAllByRole("button", { name: messages.common.remove })[1] ??
      panic("The second option has no remove button"),
  );
  await press(save());

  const restoreName = await screen.findByRole("button", {
    name: messages.workspaces.properties.optionInUseRestoreName,
  });
  const restore = screen.getByRole("button", {
    name: messages.workspaces.properties.optionInUseRestore,
  });
  expect(screen.getAllByRole("listitem").map((row) => row.textContent)).toEqual(
    [
      "The condition of the column “Penalty” uses it.Restore original name",
      "LeaseThe conditions of the columns “Rent” and “Term” use it.Restore option",
      "",
    ],
  );
  const renamed = screen.getByDisplayValue("Confidentiality");
  expect(renamed.getAttribute("aria-invalid")).toBe("true");
  expect(document.activeElement === renamed).toBe(true);
  expect(notices).not.toHaveBeenCalled();

  expect(describedAs(renamed)).toBe(
    "The condition of the column “Penalty” uses it.",
  );
  expect(describedAs(restore)).toBe(
    "Lease The conditions of the columns “Rent” and “Term” use it.",
  );

  await press(restoreName);
  expect(document.activeElement === restore).toBe(true);
  await press(restore);
  expect(document.activeElement === save()).toBe(true);

  // An option the window did not open with has no row to stand at.
  await act(async () => {
    fireEvent.change(screen.getByDisplayValue("Kind"), {
      target: { value: "Type" },
    });
  });
  optionsInUse = [{ option: "Tender", columns: ["Deadline"] }];
  await press(save());
  await waitFor(() => {
    expect(notices).toHaveBeenCalledTimes(1);
  });
  expect(notices.mock.lastCall?.at(0)).toMatchObject({
    title:
      "The option “Tender” can't be renamed or removed. The condition of the column “Deadline” uses it.",
  });

  optionsInUse = [];
  await press(save());
  await waitFor(() => {
    expect(saved).toHaveLength(4);
  });
  expect(saved.at(3)).toMatchObject({ name: "Type", content });
});

for (const triggerVariant of Object.values(triggerVariants)) {
  test(`${triggerVariant}: member can open and save an existing manual column while AI is unavailable`, async () => {
    const property = {
      id: toSafeId<"property">("manual-column"),
      workspaceId: toSafeId<"workspace">("matter"),
      name: "Manual notes",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
      kinds: null,
      status: "fresh",
      content: { version: 1, type: "text" },
      tool: { version: 1, type: "manual-input" },
    } satisfies WorkspaceProperty;
    const aiProperty = {
      ...property,
      id: toSafeId<"property">("ai-column"),
      name: "AI notes",
      tool: {
        version: 1,
        type: "ai-model",
        prompt: "Extract notes",
        dependencies: [],
      },
    } satisfies WorkspaceProperty;
    let savedName = property.name;
    const updates: unknown[] = [];
    const unexpectedRequests: string[] = [];
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        const path = new URL(request.url).pathname;
        if (request.method === "GET" && path.endsWith("/properties/matter")) {
          return Response.json([{ ...property, name: savedName }, aiProperty]);
        }
        if (
          request.method === "GET" &&
          path.endsWith("/organization-settings/ai-availability")
        ) {
          return Response.json(aiUnavailableResponse());
        }
        if (
          request.method === "POST" &&
          path.endsWith("/properties/matter/property/manual-column")
        ) {
          const body: unknown = await request.json();
          updates.push(body);
          savedName = "Updated manual notes";
          return Response.json(null);
        }
        unexpectedRequests.push(`${request.method} ${path}`);
        return Response.json(
          { message: "Unexpected test request" },
          { status: 500 },
        );
      },
      { preconnect: () => undefined },
    );
    const client = await renderWithoutAi(
      <>
        <CreateProperty
          workspaceId="matter"
          propertyId="manual-column"
          triggerVariant={triggerVariant}
        />
        <CreateProperty
          workspaceId="matter"
          propertyId="ai-column"
          triggerVariant={triggerVariant}
        />
        <CreateProperty workspaceId="matter" triggerVariant={triggerVariant} />
      </>,
    );
    const trigger = await screen.findByRole("button", {
      name:
        triggerVariant === "panel"
          ? messages.workspaces.properties.extractEntityType
          : messages.workspaces.properties.newColumn,
    });
    // Only the manual edit is admitted; AI edit and creation stay hidden.
    expect(screen.getAllByRole("button")).toEqual([trigger]);
    expect(trigger.getAttribute("aria-disabled")).not.toBe("true");
    await act(async () => {
      fireEvent.click(trigger);
    });
    expect(
      await screen.findByRole("dialog", {
        name: messages.workspaces.properties.editColumn,
      }),
    ).toBeTruthy();
    const name = await screen.findByDisplayValue(property.name);
    await act(async () => {
      fireEvent.change(name, { target: { value: "Updated manual notes" } });
    });
    const save = screen.getByRole("button", {
      name: messages.common.saveChanges,
    });
    expect(isDisabledControl(save)).toBe(false);
    await act(async () => {
      fireEvent.click(save);
    });
    await waitFor(() => {
      expect(updates).toEqual([
        {
          name: "Updated manual notes",
          expectedUpdatedAt: property.updatedAt,
          content: property.content,
          tool: property.tool,
        },
      ]);
      const cachedProperties =
        client.getQueryData(propertiesOptions("matter").queryKey) ??
        panic("Updated properties are missing from the cache");
      expect(cachedProperties).toEqual([
        { ...property, name: "Updated manual notes" },
        aiProperty,
      ]);
      expect(
        screen.queryByRole("dialog", {
          name: messages.workspaces.properties.editColumn,
        }) === null,
      ).toBe(true);
    });
    expect(unexpectedRequests).toEqual([]);
  });
}
