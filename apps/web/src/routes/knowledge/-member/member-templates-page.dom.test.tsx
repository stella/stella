import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import type { AuthenticatedUser } from "@/lib/authenticated-user-context";

registerDomEnvironment({ url: "http://localhost:3000/knowledge/templates" });

const originalFetch = globalThis.fetch;
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { detectPlatform } = await import("@tanstack/react-hotkeys");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { createEmptyDocument } = await import("@stll/folio-react");
const { createDocx, docxToMarkdown } = await import("@stll/folio-core/server");
const { aiAvailableResponse } = await import("@/__fixtures__/ai-availability");
const { AIAvailabilityProvider } = await import("@/components/require-ai-key");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { loadLocaleMessages } = await import("@/i18n/i18n-store");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { templateDetailOptions, templateDocxBufferOptions } =
  await import("@/lib/knowledge/queries");
const { useTemplateStudioStore } =
  await import("@/routes/knowledge/-components/template-studio-store");
const { templatesSearchSchema } =
  await import("@/routes/knowledge/-templates-search");
const { MemberTemplatesPage } = await import("./member-templates-page");

afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = originalFetch;
});
afterAll(async () => await unregisterDomEnvironment());

const { session, user } = MEMBER_SESSION;
const ORGANIZATION_ID = session.activeOrganizationId;
const USER: AuthenticatedUser = {
  activeOrganizationId: ORGANIZATION_ID,
  email: user.email,
  id: user.id,
  image: null,
  name: user.name,
  preferredName: null,
  timezoneId: user.timezoneId,
  wordEditShortcut: null,
};

const TEMPLATES = [
  {
    id: "44444444-4444-4444-8444-444444444441",
    name: "Lease",
    text: "The landlord lets the flat.",
  },
  {
    id: "44444444-4444-4444-8444-444444444442",
    name: "Power of attorney",
    text: "The client appoints the attorney.",
  },
] as const;
const [LEASE, POWER_OF_ATTORNEY] = TEMPLATES;

const TYPED = "Signed in Prague. ";

const STORAGE = "https://storage.example.test";

/** The template API: what it stores, and each document it is sent. */
const templateServer = async () => {
  const saved = new Map<string, string>();
  const documents = new Map(
    await Promise.all(
      TEMPLATES.map(
        async ({ id, text }) =>
          [
            id,
            await createDocx(createEmptyDocument({ initialText: text })),
          ] as const,
      ),
    ),
  );
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const { origin, pathname } = new URL(request.url);
      const template = TEMPLATES.find(({ id }) => pathname.includes(id));
      if (pathname.endsWith("/organization-settings/ai-availability")) {
        return Response.json(aiAvailableResponse());
      }
      if (pathname.endsWith("/chat/template-thread")) {
        // The chat beside the document has its own loading state; it is left
        // there.
        return await new Promise<Response>(() => {});
      }
      if (template === undefined) {
        return Response.json({ message: "Not found" }, { status: 404 });
      }
      if (origin === STORAGE) {
        return new Response(documents.get(template.id));
      }
      if (request.method === "POST" && pathname.endsWith("/document")) {
        const file = (await request.formData()).get("file");
        if (!(file instanceof Blob)) {
          return panic("The save carries no document");
        }
        saved.set(template.id, await docxToMarkdown(await file.arrayBuffer()));
        return Response.json({ id: template.id });
      }
      if (pathname.endsWith(`/templates/${template.id}`)) {
        return Response.json({
          id: template.id,
          name: template.name,
          fileName: `${template.name}.docx`,
          fieldCount: 0,
          manifest: null,
          createdAt: "2026-12-01T09:00:00.000Z",
          download: {
            downloadUrl: `${STORAGE}/${template.id}`,
            sha256: template.id,
          },
        });
      }
      return Response.json({ message: "Not found" }, { status: 404 });
    },
    { preconnect: originalFetch.preconnect },
  );
  return { saved };
};

test("a template opened from another one is shown and saved with its own document", async () => {
  const { saved } = await templateServer();
  const messages = await loadLocaleMessages("en");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  // Both were open before, so each is shown without a load in between.
  for (const { id } of TEMPLATES) {
    const detail = await client.fetchQuery(
      templateDetailOptions(ORGANIZATION_ID, id),
    );
    await client.fetchQuery(
      templateDocxBufferOptions(ORGANIZATION_ID, id, detail.download),
    );
  }

  const rootRoute = createRootRoute();
  const templatesRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/knowledge/templates",
    validateSearch: templatesSearchSchema,
    component: () => <MemberTemplatesPage organizationId={ORGANIZATION_ID} />,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([templatesRoute]),
    history: createMemoryHistory({
      initialEntries: [`/knowledge/templates?template=${LEASE.id}`],
    }),
  });
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <AuthenticatedUserProvider user={USER}>
          <QueryClientProvider client={client}>
            <AIAvailabilityProvider>
              <RouterProvider router={router} />
            </AIAvailabilityProvider>
          </QueryClientProvider>
        </AuthenticatedUserProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
  const editable = async () =>
    await waitFor(
      () =>
        document.querySelector('.ProseMirror[contenteditable="true"]') ??
        panic("The document takes no edits yet"),
    );

  await editable();
  expect(document.body.textContent).toContain(LEASE.text);
  await act(
    async () =>
      await router.navigate({
        to: "/knowledge/templates",
        search: { template: POWER_OF_ATTORNEY.id },
      }),
  );
  await waitFor(() =>
    expect(useTemplateStudioStore.getState().templateId).toBe(
      POWER_OF_ATTORNEY.id,
    ),
  );

  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", TYPED);
  fireEvent.paste(await editable(), { clipboardData });
  await waitFor(() =>
    expect(useTemplateStudioStore.getState().isDirty).toBe(true),
  );
  fireEvent.keyDown(document, {
    key: "s",
    code: "KeyS",
    ctrlKey: detectPlatform() !== "mac",
    metaKey: detectPlatform() === "mac",
  });
  await waitFor(() => expect(saved.size).toBe(1));

  const stored = saved.get(POWER_OF_ATTORNEY.id);
  expect(stored).toContain(TYPED);
  expect(stored).toContain(POWER_OF_ATTORNEY.text);
  expect(stored).not.toContain(LEASE.text);
  // The buttons beside the document act on it as well.
  expect(useTemplateStudioStore.getState().actions).not.toBeNull();
});
