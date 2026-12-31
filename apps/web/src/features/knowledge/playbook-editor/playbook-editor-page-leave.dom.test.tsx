import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, jest, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json";
import type { api } from "@/lib/api";

type PlaybookDetailData = Exclude<
  NonNullable<
    Extract<
      Awaited<ReturnType<ReturnType<typeof api.playbooks>["get"]>>,
      { data: unknown }
    >["data"]
  >,
  Response
>;

const PLAYBOOK_ID = "00000000-0000-4000-8000-000000000514";
const ORGANIZATION_ID = "editor-page-leave-organization";
const LIST_TEXT = "The playbook list";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

const savedAt = "2026-10-08T08:01:00.000Z";
let creations = 0;
let creation: ReturnType<typeof Promise.withResolvers<Response>> | null = null;
let stored: PlaybookDetailData | null = null;
const originalFetch = globalThis.fetch;
// The playbook's own address only: a save answers with its new stamp, and a
// read returns what was saved.
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const address = input instanceof Request ? input.url : String(input);
    const url = new URL(address, "http://localhost:3000");
    const method =
      init?.method ?? (input instanceof Request ? input.method : "GET");
    if (creation && method === "POST" && url.pathname.endsWith("/playbooks")) {
      creations += 1;
      return creation.promise;
    }
    if (url.pathname.endsWith(`/playbooks/${PLAYBOOK_ID}`) && stored) {
      if (method === "PUT") {
        let body = "";
        if (typeof init?.body === "string") {
          body = init.body;
        } else if (input instanceof Request) {
          body = await input.clone().text();
        }
        const fields: unknown = JSON.parse(body);
        stored = {
          ...stored,
          ...(typeof fields === "object" && fields !== null ? fields : {}),
          updatedAt: savedAt,
        };
        return Response.json({ updatedAt: savedAt });
      }
      if (method === "GET") {
        return Response.json(stored);
      }
    }
    return Response.json({ message: "Unexpected request" }, { status: 500 });
  },
  { preconnect: () => undefined },
);

const { act, cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");
const {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} = await import("@tanstack/react-router");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { documentTypesOptions, playbookDetailOptions } =
  await import("@/lib/knowledge/queries");
const { toSafeId } = await import("@/lib/safe-id");
const { PlaybooksBreadcrumb } =
  await import("@/components/breadcrumbs/playbooks-breadcrumb");
const {
  guideAnchor,
  guideReverseBlocked,
  guideAnchorSelector,
  GUIDE_REVERSE_BLOCKED_ATTRIBUTE,
} = await import("@/features/guides/guide-anchor");
const { GUIDE_ANCHORS } = await import("@/features/guides/guide-anchors");
const { resolveActionCapabilities } =
  await import("@/lib/organization/feature-access/action-capabilities.logic");
const { ActionCapabilitiesProvider } =
  await import("@/lib/organization/feature-access/capability-actions");
const { PlaybookEditor } = await import("./playbook-editor");

const detail = (
  positions: PlaybookDetailData["positions"]["items"] = [],
): PlaybookDetailData => ({
  id: toSafeId<"playbookDefinition">(PLAYBOOK_ID),
  name: "Saved playbook",
  description: "Saved description",
  scope: null,
  positions: { version: 3, items: positions },
  status: "draft",
  approvedAt: null,
  createdAt: "2026-10-08T08:00:00.000Z",
  updatedAt: "2026-10-08T08:00:00.000Z",
  positionDecisions: {},
  positionSources: [],
});

/** The Knowledge page's shape: the open playbook is the address's, so
 *  leaving the editor is a navigation back to the list. */
const mountPage = async ({
  edited = true,
  creating = false,
  chat = true,
  positions = [],
}: {
  edited?: boolean;
  creating?: boolean;
  /** Whether a chat can start. */
  chat?: boolean | "unknown";
  positions?: PlaybookDetailData["positions"]["items"];
} = {}) => {
  const checked: string[] = [];
  stored = detail(positions);
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity, staleTime: Infinity },
    },
  });
  client.setQueryData(roleOptions.queryKey, "owner");
  client.setQueryData(
    playbookDetailOptions(ORGANIZATION_ID, PLAYBOOK_ID).queryKey,
    detail(positions),
  );
  client.setQueryData(documentTypesOptions(ORGANIZATION_ID).queryKey, {
    items: [],
  });
  const root = createRootRoute({ component: Outlet });
  const history = createMemoryHistory({ initialEntries: ["/editor"] });
  // Through the history, as the page's own navigation goes, so the route
  // blocker sees it.
  const toList = () => {
    history.replace("/list");
  };
  const editor = createRoute({
    getParentRoute: () => root,
    path: "/editor",
    component: () => (
      <>
        <ol>
          <PlaybooksBreadcrumb />
        </ol>
        <PlaybookEditor
          host={{
            type: "page",
            onBack: toList,
            onSaved: toList,
            onCheck: (name) => {
              checked.push(name);
            },
            tourAnchors: {
              back: (dirty) => ({
                ...guideAnchor(GUIDE_ANCHORS.playbooksBack),
                ...guideReverseBlocked(dirty),
              }),
              basics: {},
              addPosition: {},
            },
          }}
          organizationId={ORGANIZATION_ID}
          playbookId={creating ? null : PLAYBOOK_ID}
        />
      </>
    ),
  });
  const list = createRoute({
    getParentRoute: () => root,
    path: "/list",
    component: () => <p>{LIST_TEXT}</p>,
  });
  const router = createRouter({
    routeTree: root.addChildren([editor, list]),
    history,
  });
  await router.load();
  const view = render(
    <IntlProvider locale="en" messages={messages}>
      <FormattingProvider locale="en" timeZone="UTC">
        <QueryClientProvider client={client}>
          <ActionCapabilitiesProvider
            value={resolveActionCapabilities({
              role: "member",
              ai: chat === "unknown" ? undefined : chat,
              deepl: false,
              ocr: undefined,
              desktop: "none",
              settings: undefined,
            })}
          >
            <RouterProvider router={router} />
          </ActionCapabilitiesProvider>
        </QueryClientProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
  if (creating) {
    await view.findByLabelText(messages.common.name);
  } else {
    await waitFor(() =>
      expect(view.getByDisplayValue(detail().name)).toBeDefined(),
    );
  }
  if (edited) {
    await act(async () => {
      fireEvent.change(view.getByLabelText(messages.common.name), {
        target: { value: "Edited playbook" },
      });
    });
  }
  return { view, client, checked };
};

afterEach(() => {
  cleanup();
  stored = null;
  creation = null;
  creations = 0;
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

test("a new playbook accepts no more edits between creation and leaving", async () => {
  creation = Promise.withResolvers<Response>();
  const { view, client } = await mountPage({ creating: true });
  expect(
    view
      .getByRole("button", { name: messages.common.details })
      .getAttribute("aria-expanded"),
  ).toBe("true");
  const name = view.getByLabelText(messages.common.name);
  expect(name.closest("[inert]")).toBeNull();
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: messages.common.save }));
  });
  const busy = name.closest("[inert]") !== null;
  await act(async () => {
    creation?.resolve(Response.json({ id: PLAYBOOK_ID, outcome: "created" }));
  });
  expect(busy).toBe(true);
  expect(creations).toBe(1);
  expect(await view.findByText(LIST_TEXT)).toBeDefined();
  client.clear();
});

test("a refused creation leaves the same editable draft and selection", async () => {
  const pending = Promise.withResolvers<Response>();
  creation = pending;
  const { view, client } = await mountPage({ creating: true });
  const name = view.getByLabelText(messages.common.name);
  if (!(name instanceof HTMLTextAreaElement)) {
    throw new TypeError("Expected name input");
  }
  const button = view.getByRole("button", { name: messages.common.save });
  name.focus();
  name.setSelectionRange(3, 6);
  await act(async () => {
    button.focus();
    fireEvent.click(button);
  });
  button.blur();
  await act(async () => {
    pending.resolve(Response.json({ message: "Refused" }, { status: 400 }));
  });
  expect(name.ownerDocument.activeElement === name).toBe(true);
  expect([name.selectionStart, name.selectionEnd]).toEqual([3, 6]);
  expect(name.value).toBe("Edited playbook");
  expect(name.closest("[inert]")).toBeNull();
  fireEvent.change(name, { target: { value: "Edited again" } });
  expect(name.value).toBe("Edited again");
  client.clear();
});

test("The Playbooks breadcrumb on an unedited playbook shows the list without asking", async () => {
  const { view, client } = await mountPage({ edited: false });
  await act(async () => {
    expect(
      view
        .getByRole("button", { name: messages.common.playbooks })
        .closest("li")?.nextElementSibling,
    ).toBeNull();
    const crumb = view.getByRole("button", { name: messages.common.playbooks });
    expect(
      crumb.matches(guideAnchorSelector(GUIDE_ANCHORS.playbooksBack)),
    ).toBe(true);
    expect(crumb.hasAttribute(GUIDE_REVERSE_BLOCKED_ATTRIBUTE)).toBe(false);
    expect(
      view.queryByRole("button", { name: messages.common.back }),
    ).toBeNull();
    fireEvent.click(crumb);
  });
  await waitFor(() => expect(view.getByText(LIST_TEXT)).toBeDefined());
  expect(view.queryAllByRole("alertdialog")).toHaveLength(0);
  client.clear();
});

test("The Playbooks breadcrumb on an edited playbook asks once, and Discard shows the list", async () => {
  const { view, client } = await mountPage();
  await act(async () => {
    expect(
      view
        .getByRole("button", { name: messages.common.playbooks })
        .closest("li")?.nextElementSibling,
    ).toBeNull();
    const crumb = view.getByRole("button", { name: messages.common.playbooks });
    expect(
      crumb.matches(guideAnchorSelector(GUIDE_ANCHORS.playbooksBack)),
    ).toBe(true);
    expect(crumb.hasAttribute(GUIDE_REVERSE_BLOCKED_ATTRIBUTE)).toBe(true);
    expect(
      view.queryByRole("button", { name: messages.common.back }),
    ).toBeNull();
    fireEvent.click(crumb);
  });
  const dialog = await waitFor(() => {
    const open = view.getAllByRole("alertdialog");
    expect(open).toHaveLength(1);
    return open[0];
  });
  if (dialog === undefined) {
    throw new TypeError("No leave dialog");
  }
  await act(async () => {
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: messages.knowledge.playbooks.discardChanges,
      }),
    );
  });
  await waitFor(() => expect(view.getByText(LIST_TEXT)).toBeDefined());
  expect(view.queryAllByRole("alertdialog")).toHaveLength(0);
  client.clear();
});

test("saving an edited playbook goes back to the list without asking", async () => {
  const { view, client } = await mountPage();
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: messages.common.save }));
  });
  await waitFor(() => expect(view.getByText(LIST_TEXT)).toBeDefined());
  expect(view.queryAllByRole("alertdialog")).toHaveLength(0);
  client.clear();
});

test("Save opens every invalid position and scrolls to the first", async () => {
  const gradedPosition = (
    sourceId: string,
    issue: string,
  ): PlaybookDetailData["positions"]["items"][number] => ({
    mode: "graded",
    sourceId,
    issue,
    severity: "medium",
    standard: {
      source: "tiers",
      tiers: {
        acceptable: { rules: [] },
        fallback: { entries: [] },
        notAcceptable: { rules: [] },
      },
    },
    ask: { mode: "auto" },
    enabled: true,
  });
  const first = gradedPosition(
    "00000000-0000-4000-8000-000000000601",
    "First position",
  );
  const second = gradedPosition(
    "00000000-0000-4000-8000-000000000602",
    "Second position",
  );
  const { view, client } = await mountPage({
    edited: false,
    positions: [first, second],
  });
  await rename(view, "Edited playbook");
  const scrollContainer =
    view.container.querySelector<HTMLElement>(".overflow-y-auto");
  if (!scrollContainer) {
    throw new Error("expected the playbook scroll container");
  }
  let scrolled = false;
  scrollContainer.scrollTo = () => {
    scrolled = true;
  };
  const firstPosition = view.container.querySelector<HTMLElement>(
    `[data-position-id="${first.sourceId}"]`,
  );
  if (!firstPosition) {
    throw new Error("expected both positions");
  }
  const queryPosition = jest.spyOn(scrollContainer, "querySelector");
  scrollContainer.getBoundingClientRect = () => new DOMRect(0, 100, 640, 700);

  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: messages.common.save }));
  });

  await waitFor(() =>
    expect(view.queryAllByRole("alert").length === 2).toBe(true),
  );
  await waitFor(() => expect(scrolled).toBe(true));
  expect(queryPosition).toHaveBeenCalledWith(
    `[data-position-id="${CSS.escape(first.sourceId)}"]`,
  );
  expect(firstPosition.textContent).toContain("First position");
  expect(
    view.container.querySelector(`[data-position-id="${second.sourceId}"]`)
      ?.textContent,
  ).toContain("Second position");
  expect(stored?.positions.items).toHaveLength(2);
  client.clear();
});

const CHECK = messages.knowledge.playbooks.checkDocument;
const SAVE = messages.common.save;
type PageView = Awaited<ReturnType<typeof mountPage>>["view"];
const rename = async (view: PageView, name: string) => {
  await act(async () => {
    fireEvent.change(view.getByLabelText(messages.common.name), {
      target: { value: name },
    });
  });
};

test("a document is checked against the saved rules only: unsaved changes put Save in its place", async () => {
  const { view, checked } = await mountPage({ edited: false });
  expect(view.queryByRole("button", { name: SAVE })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: CHECK }), { detail: 1 });
  expect(checked).toEqual(["Saved playbook"]);
  await rename(view, "Edited playbook");
  expect(view.queryByRole("button", { name: CHECK })).toBeNull();
  expect(view.queryByRole("button", { name: SAVE })).not.toBeNull();
});

test("Save that turns into the check keeps the focus and takes no second press of a double click", async () => {
  const { view, checked } = await mountPage();
  const save = view.getByRole("button", { name: SAVE });
  save.focus();
  await rename(view, detail().name);
  const check = view.getByRole("button", { name: CHECK });
  expect(document.activeElement === check).toBe(true);
  fireEvent.click(check, { detail: 2 });
  expect(checked).toEqual([]);
  // A press of the keyboard counts no clicks.
  fireEvent.click(check, { detail: 0 });
  expect(checked).toEqual([detail().name]);
});

test("the main button never leaves its place empty", async () => {
  const unknown = await mountPage({ edited: false, chat: "unknown" });
  const waiting = unknown.view.getByRole("button", { name: CHECK });
  expect(isDisabledControl(waiting)).toBe(true);
  cleanup();
  const without = await mountPage({ edited: false, chat: false });
  expect(without.view.queryByRole("button", { name: CHECK })).toBeNull();
  expect(without.view.queryByRole("button", { name: SAVE })).not.toBeNull();
});

test("a new playbook has nothing to check against yet", async () => {
  const { view } = await mountPage({ creating: true, edited: false });
  expect(view.queryByRole("button", { name: CHECK })).toBeNull();
  expect(view.queryByRole("button", { name: SAVE })).not.toBeNull();
});

test("Rename from the playbook menu focuses the name and updates the page title", async () => {
  const { view, client } = await mountPage({ edited: false });
  expect(
    view.getByRole("heading", {
      level: 1,
      name: /^Saved playbook$/u,
    }),
  ).toBeDefined();
  const actions = view.getAllByRole("button", {
    name: messages.common.actions,
  })[0];
  if (!actions) {
    throw new Error("expected playbook actions");
  }
  fireEvent.click(actions);
  fireEvent.click(
    await view.findByRole("menuitem", { name: messages.common.rename }),
  );
  const field = view.getByLabelText(messages.common.name);
  await waitFor(() =>
    expect(field.ownerDocument.activeElement === field).toBe(true),
  );
  fireEvent.change(field, { target: { value: "Commercial agreement" } });
  fireEvent.keyDown(field, { key: "Enter" });
  expect(view.getByRole("heading", { level: 1 }).textContent).toContain(
    "Commercial agreement",
  );
  client.clear();
});
