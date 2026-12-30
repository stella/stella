import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/organization/models",
});
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
// The editor's EditContext polyfill wraps these legacy browser commands.
Object.assign(document, {
  execCommand: () => false,
  queryCommandEnabled: () => false,
  queryCommandState: () => false,
  queryCommandSupported: () => false,
  queryCommandValue: () => "",
});

const USER = {
  activeOrganizationId: "org-1",
  email: "member@example.test",
  id: "user-1",
  image: null,
  name: "Member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
} satisfies AuthenticatedUser;

const FILE = {
  id: "5512b419-8350-409d-aefa-d850cfbb9791",
  path: "guidelines.md",
  skillId: "f8016926-e953-4539-a3a1-206b954a942e",
  skillName: "Billing",
};

const originalFetch = globalThis.fetch;
const BILLING_DRAFTS = "/v1/organization-settings/billing-drafts";
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(new Request(input, init).url).pathname;
    switch (path) {
      case BILLING_DRAFTS:
        return Response.json({
          mode: "enabled",
          updatedAt: "2026-01-01T00:00:00.000Z",
          files: [],
          unpublishedFiles: [],
          timeBillingFormat: "categories",
        });
      case `${BILLING_DRAFTS}/knowledge-files`:
        return Response.json({ items: [FILE], nextCursor: null, limit: 20 });
      case `${BILLING_DRAFTS}/knowledge-files/${FILE.id}`:
        return Response.json({
          copyVersion: "1",
          path: FILE.path,
          content: "- [ ] Round to six minutes",
        });
      default:
        return Response.json(null);
    }
  },
  { preconnect: () => undefined },
);

const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} = await import("@tanstack/react-router");
const { cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { BillingDraftsCard } = await import("./billing-drafts-card");

afterEach(cleanup);
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

test("cancelling an edited guideline asks before its text is lost", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(roleOptions.queryKey, "owner");
  const router = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  render(
    <RouterContextProvider router={router}>
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <AuthenticatedUserProvider user={USER}>
              <BillingDraftsCard />
            </AuthenticatedUserProvider>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>
    </RouterContextProvider>,
  );
  fireEvent.click(
    await screen.findByRole("button", {
      name: `${messages.settings.organization.billingDrafts.title} ${
        messages.knowledge.mcp.on
      }`,
    }),
  );
  const isOpen = () =>
    screen.queryByRole("button", { name: messages.common.save }) !== null;
  const open = async () => {
    fireEvent.click(
      await screen.findByRole("button", { name: messages.common.edit }),
    );
    await waitFor(() => expect(isOpen()).toBe(true));
  };
  // The file's own checkbox in the list is named by its path.
  const task = async (checked: boolean) =>
    await waitFor(() => {
      const box = screen
        .getAllByRole("checkbox", { checked })
        .find((found) => found.getAttribute("aria-label") !== FILE.path);
      return box ?? panic("The task is not on the page");
    });
  const cancel = () =>
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.cancel }),
    );

  // Unchanged text has nothing to lose, and one button leaves the editor.
  await open();
  expect(
    screen.queryByRole("button", { name: messages.common.close }),
  ).toBeNull();
  cancel();
  await waitFor(() => expect(isOpen()).toBe(false));

  await open();
  fireEvent.click(await task(false));
  await task(true);
  cancel();
  fireEvent.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", {
      name: messages.common.goBackToEditing,
    }),
  );
  await waitFor(() =>
    expect(screen.queryByRole("alertdialog") === null).toBe(true),
  );
  expect(isOpen()).toBe(true);
  await task(true);

  cancel();
  fireEvent.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", {
      name: messages.common.leaveUnsavedAction,
    }),
  );
  await waitFor(() => expect(isOpen()).toBe(false));
  client.clear();
});
