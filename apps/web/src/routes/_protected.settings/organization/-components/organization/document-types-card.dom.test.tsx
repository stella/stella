import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({ url: "http://localhost:3000/settings" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });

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

const originalFetch = globalThis.fetch;
let held = Promise.withResolvers<Response>();
const writes: unknown[] = [];
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path.endsWith("/get-session")) {
      return Response.json({
        session: {
          userId: USER.id,
          activeOrganizationId: USER.activeOrganizationId,
        },
        user: USER,
      });
    }
    if (path === "/v1/document-types/type-1" && request.method === "PATCH") {
      writes.push(await request.json());
      return await held.promise;
    }
    return Response.json(null);
  },
  { preconnect: () => undefined },
);

const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { stellaToast } = await import("@stll/ui/toast");
const { ReorderList } = await import("@stll/ui/reorder-handle");
const { pageWorkUnderWay } = await import("@/lib/account/page-work");
const { openWorkNow } = await import("@/hooks/open-work");
const { isTypedTextHeld } = await import("@/hooks/typed-text");
const { DocumentTypeRow } = await import("./document-types-card");

afterEach(() => {
  held.resolve(Response.json(null, { status: 400 }));
  cleanup();
  mock.restore();
  held = Promise.withResolvers<Response>();
  writes.length = 0;
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const type = {
  id: toSafeId<"documentType">("type-1"),
  key: "agreement",
  label: "Agreement",
  sortOrder: 1,
};
const unexpectedAction = () => panic("Unexpected row action");

const mountRow = () => {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  // Unsaved text asks before the page is left, so the row needs a router.
  const appRouter = router.createRouter({
    history: router.createMemoryHistory(),
    routeTree: router.createRootRoute(),
  });
  const editor = (label: string) => (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider user={USER}>
            <ReorderList
              itemIds={[type.id]}
              moveUpLabel="Move up"
              moveDownLabel="Move down"
              onMove={unexpectedAction}
            >
              <router.RouterContextProvider router={appRouter}>
                <DocumentTypeRow
                  type={{ ...type, label }}
                  index={0}
                  total={1}
                  onRequestDelete={unexpectedAction}
                />
              </router.RouterContextProvider>
            </ReorderList>
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const view = render(editor(type.label));
  const field = view.getByRole("textbox", {
    name: messages.settings.organization.documentTypes.labelAria,
  });
  if (!(field instanceof HTMLInputElement)) {
    panic("Missing document type input");
  }
  const edit = (value: string) => {
    fireEvent.focus(field);
    fireEvent.change(field, { target: { value } });
  };
  return { client, edit, editor, field, view };
};

const unsaved = () => [
  isTypedTextHeld(),
  openWorkNow().some((work) => work.isUnsaved()),
];

test("a document type's name counts as unsaved until it is stored or dropped", async () => {
  spyOn(stellaToast, "add").mockReturnValue("notice");
  const { client, edit, editor, field, view } = mountRow();
  expect(unsaved()).toEqual([false, false]);
  // Spaces around the stored name are nothing a save would store.
  edit("Agreement ");
  expect(unsaved()).toEqual([false, false]);
  edit("Contract");
  expect(unsaved()).toEqual([true, true]);
  fireEvent.keyDown(field, { key: "Escape" });
  expect(unsaved()).toEqual([false, false]);

  edit("Contract");
  fireEvent.blur(field);
  // Before the request goes out: a sign-out now waits for the save.
  expect([...pageWorkUnderWay()]).toEqual(["write"]);
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(unsaved()).toEqual([true, true]);
  held.resolve(Response.json({ message: "Unavailable" }, { status: 503 }));
  await waitFor(() => expect(client.isMutating()).toBe(0));
  expect(field.value).toBe("Contract");
  expect(unsaved()).toEqual([true, true]);
  // The save had arrived, only its answer was lost.
  view.rerender(editor("Contract"));
  await waitFor(() => expect(unsaved()).toEqual([false, false]));

  held = Promise.withResolvers<Response>();
  edit("Framework");
  fireEvent.blur(field);
  await waitFor(() => expect(writes).toHaveLength(2));
  held.resolve(Response.json({ ...type, label: "Framework" }));
  await waitFor(() => expect(client.isMutating()).toBe(0));
  await waitFor(() => expect(unsaved()).toEqual([false, false]));
});

test("a document type keeps the failed edit for retry and the next draft through a delayed refresh", async () => {
  const toasts = spyOn(stellaToast, "add").mockReturnValue("notice");
  const { client, edit, editor, field, view } = mountRow();
  edit("Contract");
  fireEvent.blur(field);
  await waitFor(() => expect(writes).toEqual([{ label: "Contract" }]));
  held.resolve(
    Response.json(
      { code: "document_type_name_taken", message: "Server wording" },
      { status: 409 },
    ),
  );
  await waitFor(() => expect(client.isMutating()).toBe(0));
  expect(toasts.mock.calls).toEqual([
    [
      {
        title: messages.errors.apiCodes.documentTypeNameTaken,
        type: "error",
      },
    ],
  ]);
  expect(field.value).toBe("Contract");
  expect(field.getAttribute("aria-invalid")).toBe("true");

  held = Promise.withResolvers<Response>();
  fireEvent.focus(field);
  fireEvent.blur(field);
  await waitFor(() =>
    expect(writes).toEqual([{ label: "Contract" }, { label: "Contract" }]),
  );
  expect(field.readOnly).toBe(true);
  held.resolve(Response.json({ ...type, label: "Contract" }));
  await waitFor(() => expect(field.readOnly).toBe(false));
  expect(field.value).toBe("Contract");
  edit("Contract draft");
  view.rerender(editor("Contract"));
  expect(field.value).toBe("Contract draft");

  held = Promise.withResolvers<Response>();
  fireEvent.blur(field);
  await waitFor(() =>
    expect(writes.at(-1)).toEqual({ label: "Contract draft" }),
  );
  held.resolve(Response.json({ ...type, label: "Contract draft" }));
  await waitFor(() => expect(field.readOnly).toBe(false));
  view.rerender(editor("Contract draft"));
  view.rerender(editor("Framework"));
  expect(field.value).toBe("Framework");
  edit("Unsubmitted");
  fireEvent.keyDown(field, { key: "Escape" });
  fireEvent.blur(field);
  expect(field.value).toBe("Framework");
  expect(writes).toHaveLength(3);
});
