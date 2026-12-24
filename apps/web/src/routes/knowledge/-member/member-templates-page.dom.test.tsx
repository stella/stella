import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import type { AuthenticatedUser } from "@/lib/authenticated-user-context";
import type { TemplateStudio } from "@/routes/knowledge/-components/template-studio-store";

registerDomEnvironment({ url: "http://localhost:3000/knowledge/templates" });

const originalFetch = globalThis.fetch;
const { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } =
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
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { getInspectorView } =
  await import("@/components/inspector/view-registry");
const { ToastProvider } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { loadLocaleMessages } = await import("@/i18n/i18n-store");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { templateDetailOptions } = await import("@/lib/knowledge/queries");
const { useOpenTemplateStudio } =
  await import("@/routes/knowledge/-components/template-studio-store");
const { templatesSearchSchema } =
  await import("@/routes/knowledge/-templates-search");
const { useTemplateNavStore } =
  await import("@/stores/knowledge/template-nav-store");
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
  { id: "44444444-4444-4444-8444-444444444441", name: "Lease" },
  { id: "44444444-4444-4444-8444-444444444442", name: "Power of attorney" },
] as const;
const [LEASE, POWER_OF_ATTORNEY] = TEMPLATES;

type Block = ReturnType<
  typeof createEmptyDocument
>["package"]["document"]["content"][number];
const paragraph = (text: string): Extract<Block, { type: "paragraph" }> => ({
  type: "paragraph",
  content: [{ type: "run", content: [{ type: "text", text }] }],
});
/** One row of a document in two languages, over a paragraph of its own. */
const bilingual = (text: string) => {
  const document = createEmptyDocument({ initialText: text });
  document.package.document.content.unshift({
    type: "table",
    columnWidths: [4500, 4500],
    rows: [
      {
        type: "tableRow",
        cells: ["Signed by Ada", "Podepsal Karel"].map((cell) => ({
          type: "tableCell",
          content: [paragraph(cell)],
        })),
      },
    ],
  });
  return document;
};
const TEXTS = {
  [LEASE.id]: "The landlord lets the flat to {{tenant}}.",
  [POWER_OF_ATTORNEY.id]: "The client appoints the attorney.",
};

const TYPED = "Signed in Prague. ";
const STORAGE = "https://storage.example.test";

type ServerOptions = {
  /** Answers a template's document, instead of the stored one. */
  onDocument?: (id: string) => Promise<Response | undefined>;
  /** Answers a rename. */
  onRename?: () => Promise<Response>;
  /** Answers a request for field suggestions. */
  onSuggest?: () => Promise<Response>;
};

/** The template API: what it stores, and each document it is sent. */
const templateServer = async ({
  onDocument,
  onRename,
  onSuggest,
}: ServerOptions) => {
  const saved = new Map<string, string>();
  const documents = new Map(
    await Promise.all(
      TEMPLATES.map(
        async ({ id }) => [id, await createDocx(bilingual(TEXTS[id]))] as const,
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
      if (pathname.endsWith("/templates/suggest-fields") && onSuggest) {
        return await onSuggest();
      }
      if (template === undefined) {
        return Response.json({ message: "Not found" }, { status: 404 });
      }
      if (origin === STORAGE) {
        return (
          (await onDocument?.(template.id)) ??
          new Response(documents.get(template.id))
        );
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
        if (request.method !== "GET" && onRename) {
          return await onRename();
        }
        return Response.json({
          id: template.id,
          name: template.name,
          fileName: `${template.name}.docx`,
          fieldCount: 0,
          languages: [],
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

const messages = await loadLocaleMessages("en");
const LIST_ADDRESS = "/knowledge/templates";
const studioAddress = (id: string) => `${LIST_ADDRESS}?template=${id}`;

/** The session of an open template. Reading it renders, so it is read outside
 *  of `act` and `waitFor`. */
const studioOf = ({ id }: (typeof TEMPLATES)[number]) => {
  const { result, unmount } = renderHook(() => useOpenTemplateStudio(id));
  unmount();
  return result.current ?? panic("The template is not open");
};

const editable = async () =>
  await waitFor(
    () =>
      document.querySelector('.ProseMirror[contenteditable="true"]') ??
      panic("The document takes no edits yet"),
  );

const type = async (text: string) => {
  const editor = await editable();
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", text);
  fireEvent.paste(editor, { clipboardData });
};

const pressSave = () =>
  fireEvent.keyDown(document, {
    key: "s",
    code: "KeyS",
    ctrlKey: detectPlatform() !== "mac",
    metaKey: detectPlatform() === "mac",
  });

/** Makes the text of a paragraph from its `from`th character a field. */
const makeFieldOf = async (
  studio: TemplateStudio,
  text: string,
  from: number,
) => {
  const editor = await editable();
  const block =
    [...editor.querySelectorAll("p")].find(
      ({ textContent }) => textContent === text,
    ) ?? panic(`The document has no paragraph "${text}"`);
  const node =
    document.createTreeWalker(block, NodeFilter.SHOW_TEXT).nextNode() ??
    panic("The paragraph has no text");
  await act(async () => {
    // Shown once it is laid out, which takes a real browser.
    editor.closest("[inert]")?.removeAttribute("inert");
    if (editor instanceof HTMLElement) {
      editor.focus();
    }
    document.getSelection()?.setBaseAndExtent(node, from, node, text.length);
    document.dispatchEvent(new Event("selectionchange"));
  });
  await act(async () => studio.getState().actions?.makeField());
};

const INSPECTOR = "inspector";
/** The panel beside the page: every open tab, as its view draws it. */
const Inspector = () => {
  const tabs = useInspectorTabsStore((state) => state.tabs);
  return (
    <aside data-testid={INSPECTOR}>
      {tabs.map((tab) => {
        const View =
          tab.type === "view" ? getInspectorView(tab.viewType)?.render : null;
        return tab.type === "view" && View ? (
          <View
            key={tab.id}
            onClose={() => {}}
            onMoveToMain={() => {}}
            tab={tab}
          />
        ) : null;
      })}
    </aside>
  );
};
const inspector = () => within(screen.getByTestId(INSPECTOR));

/** The library with the lease open in its Studio. */
const openLease = async (server: ServerOptions = {}) => {
  const { saved } = await templateServer(server);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  // Both were open before, so each Studio starts without a wait for them.
  for (const { id } of TEMPLATES) {
    await client.query(templateDetailOptions(ORGANIZATION_ID, id));
  }

  const rootRoute = createRootRoute();
  const history = createMemoryHistory({
    initialEntries: [studioAddress(LEASE.id)],
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      createRoute({
        getParentRoute: () => rootRoute,
        path: LIST_ADDRESS,
        validateSearch: templatesSearchSchema,
        component: () => (
          <>
            <MemberTemplatesPage organizationId={ORGANIZATION_ID} />
            <Inspector />
          </>
        ),
      }),
    ]),
    history,
  });
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <AuthenticatedUserProvider user={USER}>
          <QueryClientProvider client={client}>
            <AIAvailabilityProvider>
              <ToastProvider closeLabel="Close notification">
                <RouterProvider router={router} />
              </ToastProvider>
            </AIAvailabilityProvider>
          </QueryClientProvider>
        </AuthenticatedUserProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
  await editable();
  await inspector().findByText(LEASE.name);
  return {
    history,
    saved,
    openPowerOfAttorney: async () => {
      await act(async () => history.push(studioAddress(POWER_OF_ATTORNEY.id)));
      await inspector().findByText(POWER_OF_ATTORNEY.name);
    },
  };
};

test("a template opened from another one is saved with its own document", async () => {
  const { openPowerOfAttorney, saved } = await openLease();
  await openPowerOfAttorney();
  await type(TYPED);
  const studio = studioOf(POWER_OF_ATTORNEY);
  await waitFor(() => expect(studio.getState().isDirty).toBe(true));
  pressSave();
  await waitFor(() => expect(saved.size).toBe(1));

  const stored = saved.get(POWER_OF_ATTORNEY.id);
  expect(stored).toContain(TYPED);
  expect(stored).toContain(TEXTS[POWER_OF_ATTORNEY.id]);
  expect(stored).not.toContain(TEXTS[LEASE.id]);
  // The buttons beside the document act on it as well.
  expect(studio.getState().actions).not.toBeNull();
});

test("the panel shows no field of the template before while a document loads", async () => {
  const { openPowerOfAttorney } = await openLease({
    onDocument: async (id) =>
      id === POWER_OF_ATTORNEY.id
        ? await new Promise<Response>(() => {})
        : undefined,
  });
  await inspector().findByText("tenant");
  await openPowerOfAttorney();

  expect(inspector().queryByText("tenant")).toBeNull();
});

test("a proposal for the parallel text stays with the template it was asked for", async () => {
  const asked = Promise.withResolvers<undefined>();
  const suggested = Promise.withResolvers<Response>();
  const { openPowerOfAttorney } = await openLease({
    onSuggest: async () => {
      asked.resolve(undefined);
      return await suggested.promise;
    },
  });
  const lease = studioOf(LEASE);
  await makeFieldOf(lease, "Signed by Ada", "Signed by ".length);
  await asked.promise;
  await openPowerOfAttorney();

  suggested.resolve(Response.json({ suggestions: [{ literalText: "Karel" }] }));
  await waitFor(() =>
    expect(lease.getState().pendingMirrorRequests).toHaveLength(1),
  );
  expect(studioOf(POWER_OF_ATTORNEY).getState().pendingMirrorRequests).toEqual(
    [],
  );
});

test("a rename answered after its template was left opens no tab", async () => {
  const asked = Promise.withResolvers<undefined>();
  const renamed = Promise.withResolvers<Response>();
  const { openPowerOfAttorney } = await openLease({
    onRename: async () => {
      asked.resolve(undefined);
      return await renamed.promise;
    },
  });
  fireEvent.doubleClick(inspector().getByLabelText(LEASE.name));
  const input = await inspector().findByRole("textbox");
  fireEvent.change(input, { target: { value: "Sublease" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await asked.promise;
  await openPowerOfAttorney();

  await act(async () => {
    renamed.resolve(Response.json({ id: LEASE.id }));
    await renamed.promise;
  });
  await screen.findByText(messages.templates.templateRenamed);
  const { activeId, tabs } = useInspectorTabsStore.getState();
  expect(tabs.map(({ label }) => label)).toEqual([POWER_OF_ATTORNEY.name]);
  expect(activeId).toBe(tabs.at(0)?.id ?? null);
});

test("the question about one template's edits goes with it", async () => {
  const { history, openPowerOfAttorney } = await openLease();
  await type(TYPED);
  const studio = studioOf(LEASE);
  await waitFor(() => expect(studio.getState().isDirty).toBe(true));
  await act(async () => useTemplateNavStore.getState().open?.exit());
  await screen.findByRole("alertdialog");
  await openPowerOfAttorney();

  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(history.location.href).toBe(studioAddress(POWER_OF_ATTORNEY.id));
});
