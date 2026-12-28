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
  createBrowserHistory,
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

const UPDATED_AT = "2026-12-01T09:00:00.000Z";
const SAVED_AT = "2026-12-02T09:00:00.000Z";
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
  onRename?: (request: Request) => Promise<Response>;
  /** Answers a save, instead of storing the document. */
  onSave?: () => Promise<Response | undefined>;
  /** Answers a request for field suggestions. */
  onSuggest?: () => Promise<Response>;
};

/** The template API: what it stores, and each document it is sent. */
const templateServer = async ({
  onDocument,
  onRename,
  onSave,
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
        const refusal = await onSave?.();
        if (refusal !== undefined) {
          return refusal;
        }
        saved.set(template.id, await docxToMarkdown(await file.arrayBuffer()));
        return Response.json({ id: template.id, updatedAt: SAVED_AT });
      }
      if (pathname.endsWith(`/templates/${template.id}`)) {
        if (request.method !== "GET" && onRename) {
          return await onRename(request);
        }
        return Response.json({
          id: template.id,
          name: template.name,
          fileName: `${template.name}.docx`,
          fieldCount: 0,
          languages: [],
          manifest: null,
          createdAt: "2026-12-01T09:00:00.000Z",
          updatedAt: UPDATED_AT,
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

/** The question about unsaved edits, and an answer to it. */
const isAsked = () => screen.queryByRole("alertdialog") !== null;
const answer = async (label: string) => {
  const dialog = within(await screen.findByRole("alertdialog"));
  await act(async () =>
    fireEvent.click(dialog.getByRole("button", { name: label })),
  );
};

/** A window's session history, which happy-dom lacks: Back moves to the entry
 *  before and tells of it afterwards. */
const sessionHistory = (addresses: string[]) => {
  const events = new EventTarget();
  const entries: { href: string; state: unknown }[] = addresses.map(
    (href, index) => ({
      href,
      state: { __TSR_index: index, __TSR_key: `entry-${index}` },
    }),
  );
  let current = entries.length - 1;
  const entry = () => entries.at(current) ?? panic("Went past the history");
  const go = (delta: number) => {
    current += delta;
    queueMicrotask(() => {
      events.dispatchEvent(new Event("popstate"));
    });
  };
  return {
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    /** Closes the page: false when it asks first. */
    unload: () =>
      events.dispatchEvent(new Event("beforeunload", { cancelable: true })),
    document,
    get location() {
      return new URL(entry().href, window.location.origin);
    },
    history: {
      get state() {
        return entry().state;
      },
      get length() {
        return entries.length;
      },
      pushState: (state: unknown, _title: string, href: string) => {
        current += 1;
        entries.splice(current, entries.length, { href, state });
      },
      replaceState: (state: unknown, _title: string, href: string) => {
        entries.splice(current, 1, { href, state });
      },
      go,
      back: () => go(-1),
      forward: () => go(1),
    },
  };
};

const ELSEWHERE = "/elsewhere";

/** The library with the lease open in its Studio, after the other template. */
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
  const browser = sessionHistory([
    studioAddress(POWER_OF_ATTORNEY.id),
    studioAddress(LEASE.id),
  ]);
  const history = createBrowserHistory({ window: browser });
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
      createRoute({
        getParentRoute: () => rootRoute,
        path: ELSEWHERE,
        component: () => <p>{ELSEWHERE}</p>,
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
    /** What the address bar shows. */
    address: () => `${browser.location.pathname}${browser.location.search}`,
    history,
    unload: browser.unload,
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
  const { history } = await openLease({
    onSuggest: async () => {
      asked.resolve(undefined);
      return await suggested.promise;
    },
  });
  const lease = studioOf(LEASE);
  await makeFieldOf(lease, "Signed by Ada", "Signed by ".length);
  await asked.promise;
  await act(async () => history.push(studioAddress(POWER_OF_ATTORNEY.id)));
  await answer(messages.folio.discardChanges);
  await inspector().findByText(POWER_OF_ATTORNEY.name);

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
    onRename: async (request) => {
      expect(await request.json()).toEqual({
        name: "Sublease",
        expectedUpdatedAt: UPDATED_AT,
      });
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
    renamed.resolve(Response.json({ id: LEASE.id, updatedAt: SAVED_AT }));
    await renamed.promise;
  });
  await screen.findByText(messages.templates.templateRenamed);
  const { activeId, tabs } = useInspectorTabsStore.getState();
  expect(tabs.map(({ label }) => label)).toEqual([POWER_OF_ATTORNEY.name]);
  expect(activeId).toBe(tabs.at(0)?.id ?? null);
});

type History = Awaited<ReturnType<typeof openLease>>["history"];

/** Every way out of the open template, and the address each leads to. */
const WAYS_OUT = {
  "another template": {
    leave: (history: History) =>
      history.push(studioAddress(POWER_OF_ATTORNEY.id)),
    to: studioAddress(POWER_OF_ATTORNEY.id),
  },
  "the list": {
    leave: () => useTemplateNavStore.getState().open?.exit(),
    to: LIST_ADDRESS,
  },
  "another page": {
    leave: (history: History) => history.push(ELSEWHERE),
    to: ELSEWHERE,
  },
  "the page before": {
    leave: (history: History) => history.back(),
    to: studioAddress(POWER_OF_ATTORNEY.id),
  },
} as const;

for (const [name, { leave, to }] of Object.entries(WAYS_OUT)) {
  test(`unsaved edits are asked about on the way to ${name}`, async () => {
    const { address, history, saved } = await openLease();
    const lease = studioOf(LEASE);
    await type(TYPED);
    // At once: the editor has not told of the change yet.
    await act(async () => leave(history));

    await answer(messages.common.goBackToEditing);
    await waitFor(() => expect(isAsked()).toBe(false));
    expect(address()).toBe(studioAddress(LEASE.id));
    expect((await editable()).textContent).toContain(TYPED);
    expect(studioOf(LEASE)).toBe(lease);
    await waitFor(() => expect(lease.getState().isDirty).toBe(true));

    await act(async () => leave(history));
    await answer(messages.folio.discardChanges);
    await waitFor(() => expect(address()).toBe(to));
    await waitFor(() => expect(isAsked()).toBe(false));
    expect(document.body.textContent).not.toContain(TYPED);
    expect(saved.size).toBe(0);
  });

  test(`an untouched template is left for ${name} without a question`, async () => {
    const { address, history } = await openLease();
    // A click into the text changes nothing.
    fireEvent.focus(await editable());
    await act(async () => leave(history));

    await waitFor(() => expect(address()).toBe(to));
    expect(isAsked()).toBe(false);
  });
}

test("closing the page asks about an edit from the moment it is made", async () => {
  const { unload } = await openLease();
  expect(unload()).toBe(true);
  await type(TYPED);
  expect(unload()).toBe(false);
});

test("saving on the way out stores the edits and leaves", async () => {
  const { address, history, saved } = await openLease();
  await type(TYPED);
  await act(async () => history.push(LIST_ADDRESS));
  await answer(messages.common.saveAndLeave);

  await waitFor(() => expect(address()).toBe(LIST_ADDRESS));
  expect(saved.get(LEASE.id)).toContain(TYPED);
  expect(saved.size).toBe(1);
});

/** What a save can meet on its way to the server, and what the person reads. */
const FAILED_SAVES = {
  "is refused": {
    fail: async () =>
      Response.json({ message: "Changed elsewhere" }, { status: 409 }),
    says: messages.templates.saveFailed,
  },
  "fails on the server": {
    fail: async () =>
      Response.json({ message: "Unavailable" }, { status: 503 }),
    says: messages.templates.saveFailed,
  },
  "does not get through": {
    fail: async () =>
      await Promise.reject<Response>(new TypeError("Failed to fetch")),
    says: messages.common.networkError,
  },
} as const;

for (const [name, { fail, says }] of Object.entries(FAILED_SAVES)) {
  test(`edits stay unsaved when the save on the way out ${name}`, async () => {
    let answerSave: (() => Promise<Response>) | null = fail;
    const { address, history, saved, unload } = await openLease({
      onSave: async () => await answerSave?.(),
    });
    const lease = studioOf(LEASE);
    await type(TYPED);
    // At once: the editor has not told of the change yet.
    await act(async () => history.push(LIST_ADDRESS));
    await answer(messages.common.saveAndLeave);
    await screen.findByText(says);
    await waitFor(() => expect(isAsked()).toBe(false));

    expect(address()).toBe(studioAddress(LEASE.id));
    expect(saved.size).toBe(0);
    expect(unload()).toBe(false);
    await act(async () => history.push(LIST_ADDRESS));
    await answer(messages.common.goBackToEditing);
    await waitFor(() => expect(isAsked()).toBe(false));

    answerSave = null;
    pressSave();
    await waitFor(() => expect(saved.get(LEASE.id)).toContain(TYPED));
    await waitFor(() => expect(lease.getState().isDirty).toBe(false));
    expect(unload()).toBe(true);
  });
}

test("the save shortcut stores an edit from the moment it is made", async () => {
  const { saved } = await openLease();
  await type(TYPED);
  pressSave();

  await waitFor(() => expect(saved.get(LEASE.id)).toContain(TYPED));
});

test("a saved template is left without a question", async () => {
  const { address, history, saved } = await openLease();
  const lease = studioOf(LEASE);
  await type(TYPED);
  await waitFor(() => expect(lease.getState().isDirty).toBe(true));
  pressSave();
  await waitFor(() => expect(saved.size).toBe(1));
  await waitFor(() => expect(lease.getState().isDirty).toBe(false));
  await act(async () => history.push(LIST_ADDRESS));

  await waitFor(() => expect(address()).toBe(LIST_ADDRESS));
  expect(isAsked()).toBe(false);
});

test("opening the same address again leaves nothing", async () => {
  const { history } = await openLease();
  const lease = studioOf(LEASE);
  await type(TYPED);
  await act(async () => history.push(studioAddress(LEASE.id)));

  expect(isAsked()).toBe(false);
  expect(studioOf(LEASE)).toBe(lease);
  expect((await editable()).textContent).toContain(TYPED);
});
