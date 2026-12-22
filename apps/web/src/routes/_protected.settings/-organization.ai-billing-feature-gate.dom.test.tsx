import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { aiAvailableResponse } from "@/__fixtures__/ai-availability";
import messages from "@/i18n/langs/en.json";
import type { api } from "@/lib/api";
import type { OrganizationAIConfig } from "@/lib/organization/ai-config-queries";

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/organization/ai",
});
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });

// The Markdown EditContext polyfill wraps these browser commands.
Object.assign(document, {
  execCommand: () => false,
  queryCommandEnabled: () => false,
  queryCommandSupported: () => false,
  queryCommandState: () => false,
  queryCommandValue: () => "",
});

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});

const { QueryClient, QueryClientProvider, notifyManager } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { PendingTextIntlScope } = await import("@/components/pending-text");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { roleOptions, sessionOptions } = await import("@/lib/auth-queries");
const { workspacesNavigationOptions } =
  await import("@/lib/workspaces/queries");
const { Route } = await import("./organization.ai");
const Page = Route.options.component ?? panic("AI settings page is missing");

const USER = {
  activeOrganizationId: "billing-admin-organization",
  id: "billing-admin",
  email: "admin@example.test",
  image: null,
  name: "Admin",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const BILLING_PATH = "/v1/organization-settings/billing-drafts";
const NAVIGATION_PATH = "/v1/workspaces/navigation";
const clients: InstanceType<typeof QueryClient>[] = [];
const aiResponses: ReturnType<typeof Promise.withResolvers<Response>>[] = [];
type BillingConfiguration = NonNullable<
  Awaited<
    ReturnType<(typeof api)["organization-settings"]["billing-drafts"]["get"]>
  >["data"]
>;

afterEach(async () => {
  cleanup();
  for (const client of clients.splice(0)) {
    client.clear();
  }
  // Keep the unrelated AI provider form loading while exercising the real page.
  // Complete its transport only after unmount, so no request is left pending.
  await act(async () => {
    for (const response of aiResponses.splice(0)) {
      response.resolve(
        Response.json({
          configured: false,
          defaultModels: {
            chat: null,
            fast: null,
            reasoning: null,
            pdf: null,
            browse: null,
          },
          providerDefaultModels: [],
          instanceProvisioned: false,
          decisionInstanceProvisioned: false,
          verificationDecisionModel: { enabled: false, available: false },
        } satisfies OrganizationAIConfig),
      );
    }
  });
  globalThis.fetch = originalFetch;
});
afterAll(async () => await unregisterDomEnvironment());

const mount = async (
  timeBilling: boolean,
  knowledge?: (request: Request) => Promise<Response | undefined>,
) => {
  const paths: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      paths.push(url.pathname);
      if (url.pathname === "/api/auth/get-session") {
        return Response.json({
          user: USER,
          session: {
            userId: USER.id,
            activeOrganizationId: USER.activeOrganizationId,
          },
        });
      }
      const billingResponse = await knowledge?.(new Request(input, init));
      if (billingResponse) {
        return billingResponse;
      }
      switch (url.pathname) {
        case "/v1/organization-settings/ai-availability":
          return Response.json(aiAvailableResponse());
        case NAVIGATION_PATH:
          return Response.json({
            items: [],
            workspaces: [],
            limit: 100,
            nextCursor: null,
            features: { timeBilling },
          });
        case "/v1/organization-settings/ai-config": {
          const response = Promise.withResolvers<Response>();
          aiResponses.push(response);
          return await response.promise;
        }
        case BILLING_PATH:
          return Response.json({
            mode: "disabled",
            updatedAt: "2026-10-01T12:00:00.000Z",
            files: [],
            unpublishedFiles: [],
            timeBillingFormat: "categories",
          } satisfies BillingConfiguration);
        case `${BILLING_PATH}/knowledge-files`:
          return Response.json({ items: [], nextCursor: null, limit: 20 });
        default:
          return panic("Unexpected AI settings request", url.pathname);
      }
    },
    { preconnect: () => undefined },
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  // The signed-in frame has read the session before a settings page shows.
  await client.query(sessionOptions);
  client.setQueryData(roleOptions.queryKey, "owner");
  const root = router.createRootRoute({ component: router.Outlet });
  const protectedRoute = router.createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ user: USER }),
    component: router.Outlet,
  });
  const page = router.createRoute({
    getParentRoute: () => protectedRoute,
    path: "/settings/organization/ai",
    component: Page,
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({
      initialEntries: ["/settings/organization/ai"],
    }),
    isServer: false,
    routeTree: root.addChildren([protectedRoute.addChildren([page])]),
  });
  await appRouter.load();
  const view = render(
    <QueryClientProvider client={client}>
      <AuthenticatedUserProvider user={USER}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <PendingTextIntlScope formattingLocale="en">
            <FormattingProvider locale="en" timeZone="UTC">
              <router.RouterProvider router={appRouter} />
            </FormattingProvider>
          </PendingTextIntlScope>
        </IntlProvider>
      </AuthenticatedUserProvider>
    </QueryClientProvider>,
  );
  const navigation = workspacesNavigationOptions({
    userId: USER.id,
    organizationId: USER.activeOrganizationId,
  });
  await act(async () => {
    await client.query(navigation);
    // Wait behind the observer notifications queued by the settled query.
    await new Promise((resolve) => {
      notifyManager.schedule(() => resolve(undefined));
    });
  });
  expect(client.getQueryState(navigation.queryKey)?.status).toBe("success");
  return { view, paths, client };
};

test("an unenrolled administrator sees no billing drafts card and sends no billing requests", async () => {
  const { view, paths } = await mount(false);
  expect(paths).toContain(NAVIGATION_PATH);
  expect(paths.filter((path) => path.startsWith(BILLING_PATH))).toEqual([]);
  expect(
    view.queryByRole("heading", {
      name: messages.settings.organization.billingDrafts.title,
    }),
  ).toBeNull();
});

test("an enrolled administrator loads the billing drafts card through the API client", async () => {
  const { view, paths } = await mount(true);
  expect(
    await view.findByRole("heading", {
      name: messages.settings.organization.billingDrafts.title,
    }),
  ).toBeDefined();
  expect(
    paths.filter((path) => path.startsWith(BILLING_PATH)).toSorted(),
  ).toEqual([BILLING_PATH, `${BILLING_PATH}/knowledge-files`].toSorted());
});

const replaceSource = (editor: Element) => {
  const target = "editContext" in editor && editor.editContext;
  if (
    !(target instanceof EventTarget) ||
    !("text" in target) ||
    typeof target.text !== "string"
  ) {
    panic("Expected a mounted Markdown EditContext");
  }
  const text = "Local revision";
  target.dispatchEvent(
    Object.assign(new Event("textupdate"), {
      text,
      updateRangeStart: 0,
      updateRangeEnd: target.text.length,
      selectionStart: text.length,
      selectionEnd: text.length,
    }),
  );
};

test("a billing knowledge edit retains its source and original write target through refresh and refusal", async () => {
  const file = {
    id: "00000000-0000-4000-8000-000000000001",
    path: "references/rates.md",
    skillId: "00000000-0000-4000-8000-000000000002",
    skillName: "Rates",
  };
  const initial = {
    path: file.path,
    content: "Initial",
    updatedAt: "2026-10-01T10:00:00.000Z",
  };
  const remote = {
    path: "references/new.md",
    content: "Remote",
    updatedAt: "2026-10-01T11:00:00.000Z",
  };
  const filesPath = `${BILLING_PATH}/knowledge-files`;
  const writes: unknown[] = [];
  const save = Promise.withResolvers<Response>();
  const reload = Promise.withResolvers<Response>();
  let refreshing = false;
  const { view, client } = await mount(true, async (request) => {
    switch (new URL(request.url).pathname) {
      case BILLING_PATH:
        return refreshing ? await reload.promise : undefined;
      case filesPath:
        return Response.json({
          items: [
            file,
            {
              ...file,
              id: "00000000-0000-4000-8000-000000000003",
              path: "references/terms.md",
            },
          ],
          limit: 20,
          nextCursor: null,
        });
      case `${filesPath}/${file.id}`:
        return Response.json(refreshing ? remote : initial);
      case `/v1/skills/${file.skillId}/resources`:
        expect(request.method).toBe("PATCH");
        writes.push(await request.json());
        return writes.length === 1
          ? await save.promise
          : Response.json({ success: true });
      default:
        return undefined;
    }
  });
  const button = (name: string) => view.getByRole("button", { name });
  const edit = (index: number) =>
    view.getAllByRole("button", { name: messages.common.edit }).at(index) ??
    panic("Missing knowledge row");
  await view.findByText(file.path);
  fireEvent.click(edit(0));
  const editor = await waitFor(
    () =>
      view.container.querySelector(".md-editor") ??
      panic("Expected Markdown editor"),
  );
  refreshing = true;
  const config = {
    queryKey: [
      "billing-draft-configuration",
      USER.activeOrganizationId,
      USER.id,
      undefined,
    ],
    exact: true,
  };
  let reset: Promise<void> | undefined;
  await act(async () => {
    replaceSource(editor);
    reset = client.resetQueries(config);
    await client.invalidateQueries({
      queryKey: ["billing-draft-configuration", "editor"],
    });
  });
  await waitFor(() =>
    expect(view.queryByText("references/terms.md") === null).toBe(true),
  );
  expect(view.container.querySelector(".md-editor") === editor).toBe(true);
  await act(async () => {
    reload.resolve(Response.json({ message: "Unavailable" }, { status: 500 }));
    await reset;
  });
  await view.findByText(messages.common.somethingWentWrong);
  expect(view.container.querySelector(".md-editor") === editor).toBe(true);
  refreshing = false;
  await act(async () => await client.invalidateQueries(config));
  await view.findByText("references/terms.md");
  expect(edit(1).getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(edit(1));
  fireEvent.click(button(messages.common.save));
  const expected = {
    path: file.path,
    content: "Local revision",
    expectedUpdatedAt: initial.updatedAt,
  };
  await waitFor(() => expect(writes).toEqual([expected]));
  for (const action of [
    button(messages.common.cancel),
    button(messages.common.close),
  ]) {
    expect(action.closest("fieldset[disabled][inert]") !== null).toBe(true);
    fireEvent.click(action);
  }
  expect(edit(1).getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(edit(1));
  save.resolve(Response.json({ message: "Unavailable" }, { status: 503 }));
  await waitFor(() =>
    expect(view.container.querySelector(".md-editor") === editor).toBe(false),
  );
  await waitFor(() =>
    expect(view.container.querySelector(".md-editor")?.textContent).toContain(
      "Local revision",
    ),
  );
  fireEvent.click(button(messages.common.save));
  await waitFor(() => expect(writes).toEqual([expected, expected]));
  await waitFor(() =>
    expect(view.container.querySelector(".md-editor") === null).toBe(true),
  );
});

test("billing settings wait for the refreshed configuration revision before accepting another write", async () => {
  const reload = Promise.withResolvers<Response>();
  const writes: unknown[] = [];
  const updatedAt = "2026-10-01T13:00:00.000Z";
  const started = Promise.withResolvers<undefined>();
  const { view, client } = await mount(true, async (request) => {
    if (new URL(request.url).pathname !== BILLING_PATH) {
      return undefined;
    }
    if (request.method === "POST") {
      writes.push(await request.json());
      return Response.json({ updated: true, updatedAt });
    }
    if (writes.length === 1) {
      started.resolve(undefined);
      return await reload.promise;
    }
    return undefined;
  });
  const control = await view.findByRole("switch");
  fireEvent.click(control);
  await waitFor(() =>
    expect(writes).toEqual([
      { mode: "enabled", expectedUpdatedAt: "2026-10-01T12:00:00.000Z" },
    ]),
  );
  await started.promise;
  await waitFor(() => expect(client.isMutating()).toBe(0));
  await waitFor(() =>
    expect(control.getAttribute("aria-disabled")).toBe("true"),
  );
  fireEvent.click(control);
  reload.resolve(
    Response.json({
      mode: "enabled",
      updatedAt,
      files: [],
      unpublishedFiles: [],
      timeBillingFormat: "categories",
    } satisfies BillingConfiguration),
  );
  await waitFor(() =>
    expect(control.getAttribute("aria-checked")).toBe("true"),
  );
  expect(control.getAttribute("aria-disabled")).not.toBe("true");
  fireEvent.click(control);
  await waitFor(() =>
    expect(writes.at(1)).toEqual({
      mode: "disabled",
      expectedUpdatedAt: updatedAt,
    }),
  );
  expect(writes).toHaveLength(2);
});
