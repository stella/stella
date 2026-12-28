import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { WorkspaceGroup } from "@/lib/workspaces/types";

GlobalRegistrator.register({ url: "https://app.example.test/workspaces" });
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { ClientGroupHeader } = await import("./client-group-header");

afterEach(cleanup);
afterAll(async () => {
  cleanup();
  await unregisterDomEnvironment();
});

const CLIENT_GROUP: WorkspaceGroup = {
  type: "client",
  groupId: "group-dvorak",
  clientId: "contact-dvorak",
  clientName: "Dvořák & Partneři s.r.o.",
  responsibleAttorneyName: "Kateřina Horáková",
  workspaces: [],
};

const PERSONAL_GROUP: WorkspaceGroup = {
  type: "personal",
  groupId: "personal",
  workspaces: [],
};

/** Renders the header in a router, so its link resolves to a real href. */
const renderHeader = async (group: WorkspaceGroup) => {
  const toggles: boolean[] = [];
  const rootRoute = router.createRootRoute({
    component: () => (
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <ClientGroupHeader
            collapsed={false}
            contentId="group-matters"
            group={group}
            onToggle={() => {
              toggles.push(true);
            }}
            personalLabel="Personal"
          />
        </FormattingProvider>
      </IntlProvider>
    ),
  });
  const contactRoute = router.createRoute({
    getParentRoute: () => rootRoute,
    path: "/contacts/$contactId",
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
    routeTree: rootRoute.addChildren([contactRoute]),
  });
  await appRouter.load();
  render(<router.RouterProvider router={appRouter} />);
  await waitFor(() => screen.getByRole("button"));
  return { appRouter, toggles };
};

/** Every interactive element that holds another one, in the rendered DOM. */
const nestedControls = (): Element[] =>
  [
    ...document.querySelectorAll(
      "button, a, [role=button], [role=link], [tabindex]:not([tabindex='-1'])",
    ),
  ].filter(
    (control) =>
      control.querySelector(
        "button, a, input, [role=button], [role=link], [tabindex]:not([tabindex='-1'])",
      ) !== null,
  );

describe("ClientGroupHeader", () => {
  test("a client group has a toggle and a separate link to the client", async () => {
    const { appRouter, toggles } = await renderHeader(CLIENT_GROUP);

    // The toggle names what it does; the link names the client.
    const toggle = screen.getByRole("button", {
      name: `Collapse ${CLIENT_GROUP.clientName}`,
    });
    const link = screen.getByRole("link", { name: CLIENT_GROUP.clientName });
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(screen.getAllByRole("link")).toHaveLength(1);
    expect(
      screen.getByText(messages.contacts.attorneys.responsible),
    ).toBeDefined();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("aria-controls")).toBe("group-matters");
    expect(link.tagName).toBe("A");
    expect(link.getAttribute("href")).toBe("/contacts/contact-dvorak");
    expect(toggle.contains(link) || link.contains(toggle)).toBe(false);
    expect(nestedControls()).toEqual([]);

    fireEvent.click(toggle);
    expect(toggles).toEqual([true]);

    await act(async () => {
      fireEvent.click(link);
    });
    await waitFor(() =>
      expect(appRouter.state.location.pathname).toBe(
        "/contacts/contact-dvorak",
      ),
    );
    expect(toggles).toEqual([true]);
  });

  test("the personal group is one toggle and no link", async () => {
    const { toggles } = await renderHeader(PERSONAL_GROUP);

    const toggle = screen.getByRole("button", { name: "Collapse Personal" });
    expect(screen.queryAllByRole("link")).toEqual([]);
    expect(nestedControls()).toEqual([]);
    fireEvent.click(toggle);
    expect(toggles).toEqual([true]);
  });
});
