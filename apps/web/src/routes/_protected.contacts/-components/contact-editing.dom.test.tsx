import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { QueryClient as Client } from "@tanstack/react-query";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import fc from "fast-check";
import * as v from "valibot";

import { cents } from "@stll/money";
import { assertProperty } from "@stll/property-testing";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { ContactUpdate } from "@/lib/contacts/mutations";
import type { ContactData } from "@/routes/_protected.contacts/-components/types";

GlobalRegistrator.register({ url: "http://localhost:3000/contacts/a" });

const originalFetch = globalThis.fetch;
type PendingPost = {
  url: string;
  body: Record<string, unknown>;
  response: ReturnType<typeof Promise.withResolvers<Response>>;
};
const posts: PendingPost[] = [];
const serverContacts = new Map<string, ContactData>();
const heldContactReads = new Map<
  string,
  {
    requested: ReturnType<typeof Promise.withResolvers<undefined>>;
    response: ReturnType<typeof Promise.withResolvers<Response>>;
  }
>();
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method === "GET") {
      const id = new URL(request.url).pathname.split("/").at(-1);
      const held = id ? heldContactReads.get(id) : undefined;
      if (held) {
        held.requested.resolve(undefined);
        return await held.response.promise;
      }
      const data = id ? serverContacts.get(id) : undefined;
      if (data) {
        return Response.json(data);
      }
    }
    if (request.method !== "POST") {
      throw new Error(`Unexpected request: ${request.method} ${request.url}`);
    }
    const response = Promise.withResolvers<Response>();
    posts.push({
      url: request.url,
      body: v.parse(v.record(v.string(), v.unknown()), await request.json()),
      response,
    });
    return await response.promise;
  },
  { preconnect: () => undefined },
);

const testing = await import("@testing-library/react");
const { QueryClient, QueryClientProvider, QueryObserver, useSuspenseQuery } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { Route: contactRoute } =
  await import("@/routes/_protected.contacts/$contactId");
const { Input } = await import("@stll/ui/input");
const { stellaToast } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { rootKeys } = await import("@/lib/auth-queries");
const { organizationKeys } = await import("@/lib/organization/queries");
const { Route: invoiceRoute } =
  await import("@/routes/_protected.workspaces/$workspaceId/invoices/$invoiceId");
const { ContactNotesEditor } =
  await import("@/routes/_protected.contacts/-components/contact-notes-editor");
const { EditableRow } =
  await import("@/routes/_protected.contacts/-components/editable-row");
const { VatPayerSelect } =
  await import("@/routes/_protected.contacts/-components/vat-payer-select");
const { ContactCommunicationEditor } =
  await import("@/routes/_protected.contacts/-components/contact-communication-editor");
const { ContactCustomFieldsEditor } =
  await import("@/routes/_protected.contacts/-components/contact-custom-fields-editor");
const { useUpdateContact } = await import("@/lib/contacts/mutations");
const { contactOptions, contactsKeys } = await import("@/lib/contacts/queries");
const { contactPickerKeys } =
  await import("@/components/contact-picker-queries");
const { workspacesKeys } = await import("@/lib/workspaces/queries");
const { AnalyticsContext } = await import("@/lib/analytics/provider");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { toSafeId } = await import("@/lib/safe-id");

const ORGANIZATION = toSafeId<"organization">("contact-editor-org");
const A = toSafeId<"contact">("00000000-0000-4000-8000-000000000001");
const B = toSafeId<"contact">("00000000-0000-4000-8000-000000000002");

const contact = (id: typeof A, notes: string | null) =>
  ({
    id,
    organizationId: ORGANIZATION,
    type: "person",
    displayName: id === A ? "Contact A" : "Contact B",
    prefix: null,
    firstName: null,
    middleName: null,
    lastName: null,
    suffix: null,
    organizationName: null,
    notes,
    emails: [],
    phones: [],
    addresses: null,
    tags: null,
    metadata: { version: 1, dataBoxes: [], customFields: [] },
    color: null,
    registrationNumber: null,
    taxId: null,
    vatId: null,
    vatPayer: null,
    invoiceLanguage: null,
    timeBillingFormat: "categories",
    bankAccounts: null,
    billingAddress: null,
    defaultHourlyRate: null,
    currency: null,
    paymentTermDays: null,
    originatingAttorneyId: null,
    responsibleAttorneyId: null,
    originatingAttorney: null,
    responsibleAttorney: null,
    dateOfBirth: null,
    nationalityCodes: [],
    sanctionsMonitoringMode: "included",
    externalSource: null,
    externalId: null,
    externalChangeKey: null,
    importedAt: null,
    createdBy: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    clientMatterCount: 0,
    clientMatters: [],
    partyCount: 0,
    partyMatters: [],
  }) satisfies ContactData;

afterEach(() => {
  testing.cleanup();
  mock.restore();
  posts.length = 0;
  serverContacts.clear();
  heldContactReads.clear();
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const mountPage = async (
  children: () => ReactNode,
  client: Client,
  role: "external" | "member" = "member",
) => {
  const remountDeps = contactRoute.options.remountDeps;
  if (!remountDeps) {
    throw new Error("Contact route must declare remountDeps");
  }
  client.setQueryData(rootKeys.role, role);
  client.setQueryData(organizationKeys.byOrganization(ORGANIZATION), null);
  let organizationId = ORGANIZATION;
  const root = router.createRootRoute({ component: router.Outlet });
  const protectedRoute = router.createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ user: { activeOrganizationId: organizationId } }),
  });
  const page = router.createRoute({
    getParentRoute: () => protectedRoute,
    path: "/contacts/$contactId",
    // Exercise the production route's identity policy with the real editors.
    remountDeps,
    component: children,
  });
  const appRouter = router.createRouter({
    routeTree: root.addChildren([protectedRoute.addChildren([page])]),
    history: router.createMemoryHistory({ initialEntries: [`/contacts/${A}`] }),
    isServer: false,
  });
  await appRouter.load();
  const view = testing.render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <router.RouterProvider router={appRouter} />
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return {
    view,
    appRouter,
    switchOrganization: async () => {
      organizationId = toSafeId<"organization">("other-org");
      await testing.act(async () => await appRouter.invalidate());
    },
  };
};

const createClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });

const nextPost = async (index = 0) => {
  await testing.waitFor(() => expect(posts.length).toBeGreaterThan(index));
  const post = posts.at(index);
  if (!post) {
    throw new Error("Expected pending contact update");
  }
  return post;
};

const NotesPage = () => {
  const contactId = router.useParams({
    from: "/_protected/contacts/$contactId",
    select: (params) => params.contactId,
  });
  const { data } = useSuspenseQuery(contactOptions(ORGANIZATION, contactId));
  return <ContactNotesEditor contact={data} />;
};

const VatPayerPage = () => {
  const { data } = useSuspenseQuery(contactOptions(ORGANIZATION, A));
  return <VatPayerSelect contact={data} />;
};

test("VAT payer selection submits the nullable contact field", async () => {
  const client = createClient();
  client.setQueryData(
    contactOptions(ORGANIZATION, A).queryKey,
    contact(A, null),
  );
  const { view } = await mountPage(VatPayerPage, client);

  testing.fireEvent.click(
    view.getByRole("combobox", { name: messages.contacts.fields.vatPayer }),
  );
  const yes = await view.findByRole("option", {
    name: messages.common.vatPayer,
  });
  testing.fireEvent.pointerDown(yes);
  testing.fireEvent.mouseDown(yes);
  testing.fireEvent.pointerUp(yes);
  testing.fireEvent.mouseUp(yes);
  testing.fireEvent.click(yes);

  const update = await nextPost();
  expect(update.body).toEqual({ vatPayer: true });
  await testing.act(async () =>
    update.response.resolve(Response.json({ success: true })),
  );
  view.unmount();
  client.clear();
});

const RatePage = () => {
  const { data } = useSuspenseQuery(contactOptions(ORGANIZATION, A));
  return (
    <EditableRow
      key={`default-hourly-rate-${data.currency ?? "none"}`}
      contact={data}
      field="defaultHourlyRate"
      label="Hourly rate"
    />
  );
};

for (const currency of ["EUR", "JPY", "KWD", null]) {
  test(`changing currency to ${currency ?? "none"} discards an active hourly-rate draft`, async () => {
    const client = createClient();
    const original = {
      ...contact(A, null),
      currency: "GBP",
      defaultHourlyRate: cents(100),
    };
    client.setQueryData(contactOptions(ORGANIZATION, A).queryKey, original);
    const { view } = await mountPage(RatePage, client);
    testing.fireEvent.click(view.getByRole("button"));
    testing.fireEvent.change(view.getByRole("textbox"), {
      target: { value: "150.50" },
    });
    await testing.act(async () => {
      client.setQueryData(contactOptions(ORGANIZATION, A).queryKey, {
        ...original,
        currency,
      });
    });
    await testing.waitFor(() => {
      expect(view.queryByRole("textbox") === null).toBe(true);
    });
    view.unmount();
    expect(posts).toEqual([]);
    client.clear();
  });
}

test("the rate and its currency cannot reopen on a stale value while the detail refreshes", async () => {
  const client = createClient();
  const original = {
    ...contact(A, null),
    currency: "GBP",
    taxId: "ABC",
    defaultHourlyRate: cents(100),
  };
  client.setQueryData(contactOptions(ORGANIZATION, A).queryKey, original);
  const BillingRows = () => {
    const { data } = useSuspenseQuery(contactOptions(ORGANIZATION, A));
    return (
      <>
        <RatePage />
        <EditableRow
          contact={data}
          field="currency"
          label="Currency"
          value={data.currency}
        />
        <EditableRow
          contact={data}
          field="taxId"
          label="Tax ID"
          value={data.taxId}
        />
      </>
    );
  };
  const initial = await mountPage(BillingRows, client);
  testing.fireEvent.click(initial.view.getByRole("button", { name: "1.00" }));
  const input = initial.view.getByRole("textbox");
  testing.fireEvent.change(input, { target: { value: "150.50" } });
  testing.fireEvent.blur(input);
  const first = await nextPost();
  expect(first.body).toEqual({ defaultHourlyRate: 15_050 });
  initial.view.unmount();

  const { view } = await mountPage(BillingRows, client);
  const button = (name: string) => view.getByRole("button", { name });
  const expectPending = () => {
    expect(button("1.00").getAttribute("aria-disabled")).toBe("true");
    expect(button("GBP").getAttribute("aria-disabled")).toBe("true");
    expect(button("ABC").getAttribute("aria-disabled")).toBeNull();
    testing.fireEvent.click(button("1.00"));
    expect(view.queryByRole("textbox") === null).toBe(true);
  };
  expectPending();
  const held = {
    requested: Promise.withResolvers<undefined>(),
    response: Promise.withResolvers<Response>(),
  };
  heldContactReads.set(A, held);
  await testing.act(async () => {
    first.response.resolve(Response.json({ id: A }));
    await held.requested.promise;
  });
  expectPending();
  heldContactReads.delete(A);
  await testing.act(async () => {
    held.response.resolve(
      Response.json({ ...original, defaultHourlyRate: cents(15_050) }),
    );
  });
  await testing.waitFor(() =>
    expect(button("150.50").getAttribute("aria-disabled")).toBeNull(),
  );
  testing.fireEvent.click(button("150.50"));
  const revert = view.getByRole("textbox");
  testing.fireEvent.change(revert, { target: { value: "1.00" } });
  testing.fireEvent.blur(revert);
  const second = await nextPost(1);
  expect(second.body).toEqual({ defaultHourlyRate: 100 });
  serverContacts.set(A, original);
  await testing.act(async () => {
    second.response.resolve(Response.json({ id: A }));
  });
  await testing.waitFor(() =>
    expect(button("1.00").getAttribute("aria-disabled")).toBeNull(),
  );
  expect(posts).toHaveLength(2);
  view.unmount();
  client.clear();
});

test("ordinary page unmount commits an active hourly-rate draft", async () => {
  const client = createClient();
  client.setQueryData(contactOptions(ORGANIZATION, A).queryKey, {
    ...contact(A, null),
    currency: "GBP",
    defaultHourlyRate: cents(100),
  });
  const { view } = await mountPage(RatePage, client);
  testing.fireEvent.click(view.getByRole("button"));
  testing.fireEvent.change(view.getByRole("textbox"), {
    target: { value: "150.50" },
  });
  view.unmount();
  const post = await nextPost();
  expect(post.body).toEqual({ defaultHourlyRate: 15_050 });
  await testing.act(async () =>
    post.response.resolve(Response.json({ success: true })),
  );
  client.clear();
});

test.each(["Call after the filing deadline", ""])(
  "a rejected note edit survives a refetch and retries unchanged on blur: %s",
  async (draft) => {
    const client = createClient();
    const options = contactOptions(ORGANIZATION, A);
    client.setQueryData(options.queryKey, contact(A, "Call before filing"));
    const toast = spyOn(stellaToast, "add").mockReturnValue("notes-save-error");
    const { view } = await mountPage(NotesPage, client);
    const notes = view.getByRole("textbox");
    testing.fireEvent.change(notes, { target: { value: draft } });
    testing.fireEvent.blur(notes);
    const first = await nextPost();
    expect(first.body).toEqual({ notes: draft === "" ? null : draft });
    await testing.act(async () => {
      first.response.resolve(
        Response.json(
          { message: "Contact update unavailable" },
          { status: 500 },
        ),
      );
    });
    await testing.waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    await testing.waitFor(() =>
      expect(notes).toHaveProperty("disabled", false),
    );
    await testing.act(async () => {
      await client.query({
        ...options,
        staleTime: 0,
        queryFn: async () => contact(A, "Call before filing"),
      });
    });
    expect(view.getByRole("textbox")).toHaveProperty("value", draft);
    testing.fireEvent.blur(view.getByRole("textbox"));
    const retry = await nextPost(1);
    expect(retry.body).toEqual(first.body);
    expect(retry.url).toBe(first.url);
    serverContacts.set(A, contact(A, draft === "" ? null : draft));
    await testing.act(async () => {
      retry.response.resolve(Response.json({ success: true }));
    });
    await testing.waitFor(() => expect(client.isMutating()).toBe(0));
    view.unmount();
    expect(posts).toHaveLength(2);
    client.clear();
  },
);

test("a same-contact refetch preserves an active notes draft", async () => {
  const client = createClient();
  client.setQueryData(
    contactOptions(ORGANIZATION, A).queryKey,
    contact(A, "original"),
  );
  const { view } = await mountPage(NotesPage, client);
  testing.fireEvent.change(view.getByRole("textbox"), {
    target: { value: "active draft" },
  });
  await testing.act(async () => {
    await client.query({
      ...contactOptions(ORGANIZATION, A),
      staleTime: 0,
      queryFn: async () => contact(A, "refetched"),
    });
  });

  expect((await view.findByRole("alert")).textContent).toContain("refetched");
  expect(view.getByRole("textbox")).toHaveProperty("value", "active draft");
  testing.fireEvent.blur(view.getByRole("textbox"));
  expect(posts).toHaveLength(0);
  testing.fireEvent.click(
    view.getByRole("button", { name: messages.clauses.keepMyText }),
  );
  const post = await nextPost();
  expect(post.body).toEqual({ notes: "active draft" });
  view.unmount();
  await testing.act(async () =>
    post.response.resolve(Response.json({ success: true })),
  );
  client.clear();
});

test("taking a concurrent update retires the local draft without publishing it on leave", async () => {
  const client = createClient();
  const options = contactOptions(ORGANIZATION, A);
  client.setQueryData(options.queryKey, contact(A, "original"));
  const { view, appRouter } = await mountPage(NotesPage, client);
  testing.fireEvent.change(view.getByRole("textbox"), {
    target: { value: "" },
  });
  await testing.act(async () => {
    await client.query({
      ...options,
      staleTime: 0,
      queryFn: async () => contact(A, "another device"),
    });
  });

  expect((await view.findByRole("alert")).textContent).toContain(
    "another device",
  );
  testing.fireEvent.blur(view.getByRole("textbox"));
  await testing.act(async () => appRouter.history.push(`/contacts/${B}`));
  const dialog = await view.findByRole("alertdialog");
  expect(Object.hasOwn(dialog.dataset, "open")).toBe(true);
  const stay = await view.findByRole("button", {
    name: messages.common.goBackToEditing,
  });
  await testing.act(async () => {
    testing.fireEvent.click(stay);
  });
  await testing.waitFor(() =>
    expect(Object.hasOwn(dialog.dataset, "open")).toBe(false),
  );
  expect(appRouter.history.location.pathname).toBe(`/contacts/${A}`);
  expect(view.getByRole("textbox")).toHaveProperty("value", "");
  testing.fireEvent.click(
    view.getByRole("button", { name: messages.clauses.takeTheirText }),
  );
  expect(view.getByRole("textbox")).toHaveProperty("value", "another device");
  view.unmount();
  expect(posts).toHaveLength(0);
  client.clear();
});

test("contact drafts belong to the current route identity", async () => {
  const notes = fc.option(fc.stringMatching(/^[a-zA-Z0-9 ]{0,24}$/u));
  await assertProperty(
    "contact drafts belong to the current route identity",
    fc.asyncProperty(
      notes,
      notes,
      fc.boolean(),
      async (aNotes, nextNotes, equalNotes) => {
        const bNotes = equalNotes ? aNotes : nextNotes;
        const client = createClient();
        client.setQueryData(
          contactOptions(ORGANIZATION, A).queryKey,
          contact(A, aNotes),
        );
        client.setQueryData(
          contactOptions(ORGANIZATION, B).queryKey,
          contact(B, bNotes),
        );
        const { view, appRouter } = await mountPage(NotesPage, client);
        try {
          testing.fireEvent.change(view.getByRole("textbox"), {
            target: { value: `${aNotes ?? ""} changed` },
          });
          view.getByRole("textbox").focus();
          await testing.act(async () => {
            await appRouter.navigate({
              to: "/contacts/$contactId",
              params: { contactId: B },
            });
          });
          expect(view.getByRole("textbox")).toHaveProperty(
            "value",
            bNotes ?? "",
          );
          testing.fireEvent.blur(view.getByRole("textbox"));
          const flushed = await nextPost();
          expect(flushed.url).toEndWith(`/contacts/${A}`);
          expect(flushed.body).toEqual({ notes: `${aNotes ?? ""} changed` });
          expect(posts).toHaveLength(1);
        } finally {
          view.unmount();
          for (const post of posts) {
            post.response.resolve(Response.json({ id: A }));
          }
          await testing.waitFor(() => expect(client.isMutating()).toBe(0));
          client.clear();
          posts.length = 0;
        }
      },
    ),
    { numRuns: 12 },
  );
});

test.each(["communication-first", "custom-fields-first"])(
  "section saves submit only owned metadata: %s",
  async (order) => {
    const client = createClient();
    const cached = contact(A, null);
    client.setQueryData(contactsKeys.byId(ORGANIZATION, A), cached);
    client.setQueryData(contactsKeys.lists(ORGANIZATION), []);
    const { view } = await mountPage(
      () => (
        <>
          <ContactCommunicationEditor contact={cached} />
          <ContactCustomFieldsEditor contact={cached} />
        </>
      ),
      client,
    );
    testing.fireEvent.change(
      view.getByPlaceholderText(
        messages.contacts.communication.dataBoxPlaceholder,
      ),
      {
        target: { value: "abc1234" },
      },
    );
    testing.fireEvent.click(
      view.getByRole("button", {
        name: messages.contacts.communication.addDataBox,
      }),
    );
    const communication = await nextPost();
    testing.fireEvent.change(
      view.getByPlaceholderText(
        messages.contacts.customFields.labelPlaceholder,
      ),
      {
        target: { value: "Reference" },
      },
    );
    testing.fireEvent.change(view.getByPlaceholderText(messages.common.value), {
      target: { value: "42" },
    });
    testing.fireEvent.click(
      view.getByRole("button", {
        name: messages.contacts.customFields.addField,
      }),
    );
    const custom = await nextPost(1);
    expect(communication.body).toEqual({
      metadata: { dataBoxes: [{ id: "abc1234", isPrimary: true }] },
    });
    expect(custom.body).toEqual({
      metadata: {
        customFields: [
          { id: expect.any(String), label: "Reference", value: "42" },
        ],
      },
    });
    for (const post of order === "communication-first"
      ? [communication, custom]
      : [custom, communication]) {
      await testing.act(async () =>
        post.response.resolve(Response.json({ id: A })),
      );
      expect(
        client.getQueryState(contactsKeys.byId(ORGANIZATION, A))?.isInvalidated,
      ).toBe(true);
      expect(
        client.getQueryState(contactsKeys.lists(ORGANIZATION))?.isInvalidated,
      ).toBe(true);
    }
    client.clear();
  },
);

test("section removals and field edits keep sibling metadata out of requests", async () => {
  const client = createClient();
  const cached = {
    ...contact(A, null),
    metadata: {
      version: 1,
      dataBoxes: [{ id: "abc1234", isPrimary: true }],
      customFields: [{ id: "reference", label: "Reference", value: "old" }],
    },
  } satisfies ContactData;
  const { view } = await mountPage(
    () => (
      <>
        <ContactCommunicationEditor contact={cached} />
        <ContactCustomFieldsEditor contact={cached} />
      </>
    ),
    client,
  );
  testing.fireEvent.click(
    view.getByRole("button", { name: messages.common.delete }),
  );
  const communication = await nextPost();
  expect(communication.body).toEqual({ metadata: { dataBoxes: [] } });
  await testing.act(async () =>
    communication.response.resolve(Response.json({ success: true })),
  );
  await testing.waitFor(() =>
    expect(
      view
        .getByRole("button", { name: messages.common.delete })
        .getAttribute("aria-disabled"),
    ).toBeNull(),
  );

  const fieldValue = view.getByRole("textbox", {
    name: messages.contacts.customFields.value,
  });
  testing.fireEvent.change(fieldValue, { target: { value: "new" } });
  testing.fireEvent.blur(fieldValue);
  const update = await nextPost(1);
  expect(update.body).toEqual({
    metadata: {
      customFields: [{ id: "reference", label: "Reference", value: "new" }],
    },
  });
  await testing.act(async () =>
    update.response.resolve(Response.json({ success: true })),
  );
  const removeButton = view.getByRole("button", {
    name: messages.contacts.customFields.removeField,
  });
  await testing.waitFor(() =>
    expect(removeButton.getAttribute("aria-disabled")).toBeNull(),
  );
  testing.fireEvent.click(removeButton);
  const removal = await nextPost(2);
  expect(removal.body).toEqual({ metadata: { customFields: [] } });
  view.unmount();
  await testing.act(async () =>
    removal.response.resolve(Response.json({ success: true })),
  );
  client.clear();
});

test.each([200, 500])(
  "update settlement after unmount refreshes only successful writes: %i",
  async (status) => {
    const toast = spyOn(stellaToast, "add").mockImplementation(
      () => "test-toast",
    );
    const client = createClient();
    const keys = [
      contactsKeys.byId(ORGANIZATION, A),
      contactsKeys.list(ORGANIZATION, {}),
      contactPickerKeys.search({ organizationId: ORGANIZATION, q: "A" }),
    ];
    const untouched = [
      contactsKeys.byId(ORGANIZATION, B),
      contactsKeys.list("other-org", {}),
    ];
    for (const key of [...keys, ...untouched]) {
      client.setQueryData(key, { warmed: true });
    }
    const captures: unknown[] = [];
    let successes = 0;
    const SaveButton = () => {
      const update = useUpdateContact();
      return (
        <button
          type="button"
          onClick={() =>
            update.mutate(
              { organizationId: ORGANIZATION, contactId: A, notes: "saved" },
              {
                onSuccess: () => {
                  successes++;
                },
              },
            )
          }
        >
          {messages.common.save}
        </button>
      );
    };
    const Save = () => (
      <AnalyticsContext
        value={{
          ...noopAnalytics,
          captureError: (error) => {
            captures.push(error);
          },
        }}
      >
        <SaveButton />
      </AnalyticsContext>
    );
    const { view, switchOrganization } = await mountPage(Save, client);
    testing.fireEvent.click(view.getByRole("button", { name: "Save" }));
    const post = await nextPost();
    const mutation = client.getMutationCache().getAll().at(0);
    await switchOrganization();
    view.unmount();
    await testing.act(async () =>
      post.response.resolve(
        Response.json(
          status === 200
            ? { success: true }
            : { message: "contact update unavailable" },
          { status },
        ),
      ),
    );
    await testing.waitFor(() =>
      expect(mutation?.state.status).toBe(status === 200 ? "success" : "error"),
    );
    for (const key of keys) {
      expect(client.getQueryState(key)?.isInvalidated).toBe(status === 200);
    }
    for (const key of untouched) {
      expect(client.getQueryState(key)?.isInvalidated).toBe(false);
    }
    expect(successes).toBe(0);
    expect(captures).toHaveLength(status === 200 ? 0 : 1);
    expect(posts).toHaveLength(1);
    expect(toast).toHaveBeenCalledTimes(status === 200 ? 0 : 1);
    client.clear();
  },
);

const workspaceProjectionCases = [
  { patch: { displayName: "Updated contact" }, refreshWorkspaces: true },
  { patch: { responsibleAttorneyId: null }, refreshWorkspaces: true },
  { patch: { originatingAttorneyId: null }, refreshWorkspaces: false },
  { patch: { notes: "updated" }, refreshWorkspaces: false },
] as const satisfies readonly {
  patch: ContactUpdate;
  refreshWorkspaces: boolean;
}[];

test.each(workspaceProjectionCases)(
  "workspace projections refresh for the submitted fields: %j",
  async ({ patch, refreshWorkspaces }) => {
    const client = createClient();
    const key = [...workspacesKeys.all, "warmed-matter"];
    client.setQueryData(key, { warmed: true });
    const Save = () => {
      const update = useUpdateContact();
      return (
        <button
          type="button"
          onClick={() =>
            update.mutate({
              organizationId: ORGANIZATION,
              contactId: A,
              ...patch,
            })
          }
        >
          {messages.common.save}
        </button>
      );
    };
    const { view } = await mountPage(Save, client);
    testing.fireEvent.click(view.getByRole("button", { name: "Save" }));
    const post = await nextPost();
    expect(post.body).toEqual(patch);
    view.unmount();
    const mutation = client.getMutationCache().getAll().at(0);
    await testing.act(async () =>
      post.response.resolve(Response.json({ success: true })),
    );
    await testing.waitFor(() => expect(mutation?.state.status).toBe("success"));
    expect(client.getQueryState(key)?.isInvalidated).toBe(refreshWorkspaces);
    client.clear();
  },
);

const RealPage = () => {
  const Component = contactRoute.options.component;
  if (!Component) {
    throw new Error("Contact route must declare a component");
  }
  return <Component />;
};
const warmPage = (client: Client) => {
  for (const id of [A, B]) {
    const data = {
      ...contact(id, `${id === A ? "A" : "B"} notes`),
      firstName: id === A ? "Alice" : "Bob",
    };
    serverContacts.set(id, data);
    client.setQueryData(contactOptions(ORGANIZATION, id).queryKey, data);
  }
};
const editBirthYear = (view: ReturnType<typeof testing.render>) => {
  testing.fireEvent.click(
    view.getByRole("combobox", { name: messages.contacts.datePrecision }),
  );
  testing.fireEvent.pointerDown(
    view.getByRole("option", { name: messages.contacts.precision.year }),
    { pointerType: "mouse" },
  );
  testing.fireEvent.click(
    view.getByRole("option", { name: messages.contacts.precision.year }),
  );
  const year = view.getByPlaceholderText(messages.contacts.fields.year);
  testing.fireEvent.change(year, { target: { value: "1990" } });
};
const dirtyPage = (view: ReturnType<typeof testing.render>) => {
  editBirthYear(view);
  testing.fireEvent.click(view.getByRole("button", { name: "Alice" }));
  testing.fireEvent.change(view.getByDisplayValue("Alice"), {
    target: { value: "Edited Alice" },
  });
  testing.fireEvent.change(
    view.getByRole("textbox", { name: messages.common.notes }),
    {
      target: { value: "Edited notes" },
    },
  );
  expect(document.activeElement).toBe(view.getByDisplayValue("Edited Alice"));
};
const settlePosts = async (client: Client) => {
  await testing.act(async () => {
    for (const post of posts) {
      post.response.resolve(Response.json({ id: A }));
    }
  });
  await testing.waitFor(() => expect(client.isMutating()).toBe(0));
};
test.each(["untouched", "year", "clear", "reverted", "nationality"])(
  "personal details only submit local edits after a refresh (%s)",
  async (edit) => {
    const client = createClient();
    warmPage(client);
    const key = contactOptions(ORGANIZATION, A).queryKey;
    const initial = {
      ...contact(A, "A notes"),
      firstName: "Alice",
      dateOfBirth: { precision: "year", year: 1985 },
    } satisfies ContactData;
    serverContacts.set(A, initial);
    client.setQueryData(key, initial);
    const { view, appRouter } = await mountPage(RealPage, client);
    const year = view.getByPlaceholderText(messages.contacts.fields.year);
    const editsYear = edit === "year" || edit === "clear";
    if (editsYear || edit === "reverted") {
      testing.fireEvent.change(year, {
        target: { value: edit === "clear" ? "" : "1990" },
      });
      if (edit === "reverted") {
        testing.fireEvent.change(year, { target: { value: "1985" } });
      }
    }
    if (edit === "nationality") {
      const search = view.getByRole("combobox", {
        name: messages.contacts.fields.nationalities,
      });
      testing.fireEvent.focus(search);
      testing.fireEvent.change(search, { target: { value: "Slovak" } });
      testing.fireEvent.click(
        await view.findByRole("option", { name: /Slovakia/u }),
      );
    }
    serverContacts.set(A, {
      ...initial,
      dateOfBirth: editsYear
        ? initial.dateOfBirth
        : { precision: "year", year: 1986 },
      nationalityCodes: edit === "nationality" ? [] : ["CZ"],
    });
    await testing.act(
      async () => await client.refetchQueries({ queryKey: key }),
    );
    if (editsYear) {
      await testing.waitFor(() =>
        expect(client.getQueryData(key)?.nationalityCodes).toEqual(["CZ"]),
      );
    } else {
      await testing.waitFor(() => expect(year).toHaveProperty("value", "1986"));
    }
    await testing.act(async () => appRouter.history.push(`/contacts/${B}`));
    await testing.waitFor(() =>
      expect(view.getByRole("button", { name: "Bob" })).toBeDefined(),
    );
    if (edit === "untouched" || edit === "reverted") {
      expect(posts).toHaveLength(0);
    } else {
      const post = await nextPost();
      expect(post.url.split("/").at(-1)).toBe(A);
      expect(post.body).toEqual(
        edit === "nationality"
          ? { nationalityCodes: ["SK"] }
          : {
              dateOfBirth:
                edit === "clear" ? null : { precision: "year", year: 1990 },
            },
      );
      await settlePosts(client);
      expect(posts).toHaveLength(1);
    }
    view.unmount();
    client.clear();
  },
);
test("a concurrent change to the edited detail blocks navigation until resolved", async () => {
  const client = createClient();
  warmPage(client);
  const { view, appRouter } = await mountPage(RealPage, client);
  editBirthYear(view);
  const remote = {
    ...contact(A, "A notes"),
    firstName: "Alice",
    dateOfBirth: { precision: "year", year: 2000 },
  } satisfies ContactData;
  serverContacts.set(A, remote);
  await testing.act(
    async () =>
      await client.refetchQueries({
        queryKey: contactOptions(ORGANIZATION, A).queryKey,
      }),
  );
  await testing.waitFor(() =>
    expect(view.getByRole("alert").textContent).toContain(
      messages.errors.apiCodes.versionConflict,
    ),
  );
  expect(view.getByDisplayValue("1990")).toBeDefined();
  await testing.act(async () => appRouter.history.push(`/contacts/${B}`));
  await view.findByRole("alertdialog");
  testing.fireEvent.click(
    view.getByRole("button", { name: messages.common.goBackToEditing }),
  );
  const reload = await view.findByRole("button", {
    name: messages.common.reload,
  });
  testing.fireEvent.click(reload);
  await testing.waitFor(() =>
    expect(view.getByDisplayValue("2000")).toBeDefined(),
  );
  view.unmount();
  await testing.act(async () => undefined);
  expect(posts).toHaveLength(0);
  client.clear();
});

test("personal details retain a refused change and never repeat a pending retry on exit", async () => {
  const client = createClient();
  warmPage(client);
  const { view, appRouter } = await mountPage(RealPage, client);
  editBirthYear(view);
  const save = () =>
    testing.fireEvent.click(
      view.getByRole("button", { name: messages.common.save }),
    );
  save();
  const first = await nextPost();
  expect(first.body).toEqual({
    dateOfBirth: { precision: "year", year: 1990 },
  });
  await testing.act(async () =>
    first.response.resolve(
      Response.json({ message: "Unavailable" }, { status: 400 }),
    ),
  );
  await testing.waitFor(() => expect(client.isMutating()).toBe(0));
  expect(view.getByDisplayValue("1990")).toBeDefined();
  await testing.act(async () => appRouter.history.push(`/contacts/${B}`));
  await view.findByRole("alertdialog");
  expect(posts).toHaveLength(1);
  testing.fireEvent.click(
    view.getByRole("button", { name: messages.common.goBackToEditing }),
  );
  await testing.waitFor(() =>
    expect(view.queryByRole("alertdialog") === null).toBe(true),
  );
  save();
  const retry = await nextPost(1);
  expect(retry.body).toEqual(first.body);
  await testing.waitFor(() =>
    expect(view.getByDisplayValue("1990").closest("fieldset")?.disabled).toBe(
      true,
    ),
  );
  view.unmount();
  await settlePosts(client);
  expect(posts).toHaveLength(2);
  client.clear();
});

test.each(["link", "history"])(
  "real contact page flushes its drafts on %s navigation",
  async (navigation) => {
    const client = createClient();
    warmPage(client);
    const { view, appRouter } = await mountPage(
      () => (
        <>
          <RealPage />
          <router.Link to="/contacts/$contactId" params={{ contactId: B }}>
            {messages.common.next}
          </router.Link>
        </>
      ),
      client,
    );
    if (navigation === "history") {
      await testing.act(async () => appRouter.history.push(`/contacts/${B}`));
      await testing.waitFor(() =>
        expect(view.getByRole("heading", { name: "Contact B" })).toBeDefined(),
      );
      await testing.act(async () => appRouter.history.back());
      await testing.waitFor(() =>
        expect(view.getByRole("heading", { name: "Contact A" })).toBeDefined(),
      );
    }
    dirtyPage(view);
    if (navigation === "link") {
      await testing.act(async () =>
        testing.fireEvent.click(
          view.getByRole("link", { name: messages.common.next }),
        ),
      );
    } else {
      await testing.act(async () => appRouter.history.forward());
    }
    await testing.waitFor(() =>
      expect(view.getByRole("heading", { name: "Contact B" })).toBeDefined(),
    );
    expect(view.getByRole("button", { name: "Bob" })).toBeDefined();
    expect(
      view.getByRole("textbox", { name: messages.common.notes }),
    ).toHaveProperty("value", "B notes");
    expect(view.getByRole("button", { name: /Date of birth/u })).toHaveProperty(
      "textContent",
      expect.stringContaining(messages.common.selectDate),
    );
    await testing.waitFor(() => expect(posts).toHaveLength(3));
    expect(posts.map(({ url }) => url.split("/").at(-1))).toEqual([A, A, A]);
    expect(posts.map(({ body }) => body)).toEqual(
      expect.arrayContaining([
        { firstName: "Edited Alice" },
        { notes: "Edited notes" },
        {
          dateOfBirth: { precision: "year", year: 1990 },
        },
      ]),
    );
    testing.fireEvent.blur(
      view.getByRole("textbox", { name: messages.common.notes }),
    );
    expect(posts).toHaveLength(3);
    await settlePosts(client);
    if (navigation === "history") {
      await testing.act(async () => appRouter.history.back());
      await testing.waitFor(() =>
        expect(view.getByRole("heading", { name: "Contact A" })).toBeDefined(),
      );
      await testing.act(async () => appRouter.history.forward());
      await testing.waitFor(() =>
        expect(view.getByRole("heading", { name: "Contact B" })).toBeDefined(),
      );
      expect(
        view.getByRole("textbox", { name: messages.common.notes }),
      ).toHaveProperty("value", "B notes");
    }
    view.unmount();
    client.clear();
  },
);
test("same-contact router invalidation preserves every active draft", async () => {
  const client = createClient();
  warmPage(client);
  const { view, appRouter } = await mountPage(RealPage, client);
  dirtyPage(view);
  const row = view.getByDisplayValue("Edited Alice");
  await testing.act(async () => await appRouter.invalidate());
  expect(view.getByDisplayValue("Edited Alice")).toBe(row);
  expect(
    view.getByRole("textbox", { name: messages.common.notes }),
  ).toHaveProperty("value", "Edited notes");
  expect(
    view.getByPlaceholderText(messages.contacts.fields.year),
  ).toHaveProperty("value", "1990");
  expect(posts).toHaveLength(0);
  await testing.act(async () =>
    appRouter.history.push(`/contacts/${A}?q=changed`),
  );
  await testing.waitFor(() =>
    expect(appRouter.state.location.searchStr).toBe("?q=changed"),
  );
  expect(view.getByDisplayValue("Edited Alice")).toBe(row);
  view.unmount();
  await testing.waitFor(() => expect(posts).toHaveLength(3));
  await settlePosts(client);
  client.clear();
});
test("two quick data-box additions build on refreshed detail while lists refetch", async () => {
  const client = createClient();
  warmPage(client);
  const listResponse = Promise.withResolvers<string[]>();
  const fetchList = async () => await listResponse.promise;
  const observer = new QueryObserver(client, {
    queryKey: contactsKeys.lists(ORGANIZATION),
    queryFn: fetchList,
    initialData: [],
    staleTime: Infinity,
  });
  const unsubscribe = observer.subscribe(() => undefined);
  const { view } = await mountPage(RealPage, client);
  const add = (id: string) => {
    testing.fireEvent.change(
      view.getByPlaceholderText(
        messages.contacts.communication.dataBoxPlaceholder,
      ),
      { target: { value: id } },
    );
    testing.fireEvent.click(
      view.getByRole("button", {
        name: messages.contacts.communication.addDataBox,
      }),
    );
  };
  add("abc1234");
  const first = await nextPost();
  const detailRead = {
    requested: Promise.withResolvers<undefined>(),
    response: Promise.withResolvers<Response>(),
  };
  heldContactReads.set(A, detailRead);
  const refreshed = {
    ...contact(A, "A notes"),
    metadata: {
      version: 1,
      dataBoxes: [{ id: "abc1234", isPrimary: true }],
      customFields: [],
    },
  } satisfies ContactData;
  serverContacts.set(A, refreshed);
  await testing.act(async () => {
    first.response.resolve(Response.json({ id: A }));
    await detailRead.requested.promise;
  });
  expect(client.isMutating()).toBe(1);
  expect(
    view
      .getByPlaceholderText(messages.contacts.communication.dataBoxPlaceholder)
      .hasAttribute("disabled"),
  ).toBe(true);
  heldContactReads.delete(A);
  await testing.act(async () =>
    detailRead.response.resolve(Response.json(refreshed)),
  );
  await testing.waitFor(() =>
    expect(
      view
        .getByPlaceholderText(
          messages.contacts.communication.dataBoxPlaceholder,
        )
        .hasAttribute("disabled"),
    ).toBe(false),
  );
  expect(observer.getCurrentResult().isFetching).toBe(true);
  add("def5678");
  const second = await nextPost(1);
  expect(second.body).toEqual({
    metadata: {
      dataBoxes: [
        { id: "abc1234", isPrimary: true },
        { id: "def5678", isPrimary: false },
      ],
    },
  });
  view.unmount();
  await testing.act(async () => {
    second.response.resolve(Response.json({ id: A }));
    listResponse.resolve([]);
  });
  await testing.waitFor(() => expect(client.isMutating()).toBe(0));
  unsubscribe();
  client.clear();
});

test("invoice draft identity ignores search changes", async () => {
  const remountDeps = invoiceRoute.options.remountDeps;
  if (!remountDeps) {
    throw new Error("Invoice route must declare remountDeps");
  }
  const root = router.createRootRoute({ component: router.Outlet });
  const protectedRoute = router.createRoute({
    getParentRoute: () => root,
    id: "_protected",
  });
  const page = router.createRoute({
    getParentRoute: () => protectedRoute,
    path: "/workspaces/$workspaceId/invoices/$invoiceId",
    component: () => (
      <Input aria-label="Invoice draft" defaultValue="original" />
    ),
  });
  Object.assign(page.options, { remountDeps });
  const appRouter = router.createRouter({
    routeTree: root.addChildren([protectedRoute.addChildren([page])]),
    history: router.createMemoryHistory({
      initialEntries: ["/workspaces/matter-a/invoices/invoice-a"],
    }),
    isServer: false,
  });
  await appRouter.load();
  const view = testing.render(<router.RouterProvider router={appRouter} />);
  const input = view.getByRole("textbox", { name: "Invoice draft" });
  testing.fireEvent.change(input, { target: { value: "active draft" } });
  await testing.act(async () =>
    appRouter.history.push("/workspaces/matter-a/invoices/invoice-a?q=next"),
  );
  await testing.waitFor(() =>
    expect(appRouter.state.location.searchStr).toBe("?q=next"),
  );
  expect(view.getByRole("textbox", { name: "Invoice draft" })).toBe(input);
  expect(input).toHaveProperty("value", "active draft");
  await testing.act(async () =>
    appRouter.history.push("/workspaces/matter-a/invoices/invoice-b?q=next"),
  );
  await testing.waitFor(() =>
    expect(view.getByRole("textbox", { name: "Invoice draft" }) === input).toBe(
      false,
    ),
  );
  expect(view.getByRole("textbox", { name: "Invoice draft" })).toHaveProperty(
    "value",
    "original",
  );
});

test("cancelled notes and inline drafts do not flush when leaving", async () => {
  const client = createClient();
  warmPage(client);
  const { view } = await mountPage(RealPage, client);
  testing.fireEvent.click(view.getByRole("button", { name: "Alice" }));
  const row = view.getByDisplayValue("Alice");
  testing.fireEvent.change(row, { target: { value: "cancelled name" } });
  testing.fireEvent.keyDown(row, { key: "Escape" });
  const notes = view.getByRole("textbox", { name: messages.common.notes });
  notes.focus();
  testing.fireEvent.change(notes, { target: { value: "cancelled notes" } });
  testing.fireEvent.keyDown(notes, { key: "Escape" });
  view.unmount();
  await testing.act(async () => undefined);
  expect(posts).toHaveLength(0);
  client.clear();
});
test("blurred notes and committed rows flush only once when leaving", async () => {
  const client = createClient();
  warmPage(client);
  const { view } = await mountPage(RealPage, client);
  testing.fireEvent.click(view.getByRole("button", { name: "Alice" }));
  const row = view.getByDisplayValue("Alice");
  testing.fireEvent.change(row, { target: { value: "saved name" } });
  testing.fireEvent.blur(row);
  const notes = view.getByRole("textbox", { name: messages.common.notes });
  testing.fireEvent.change(notes, { target: { value: "saved notes" } });
  testing.fireEvent.blur(notes);
  await testing.waitFor(() => expect(posts).toHaveLength(2));
  view.unmount();
  await settlePosts(client);
  expect(posts).toHaveLength(2);
  client.clear();
});

const addressField = (view: ReturnType<typeof testing.render>, label: string) =>
  view.getByRole("textbox", { name: label });

const { billingAddressCity, billingAddressLine1 } = messages.contacts.fields;

test("a billing address is typed on the page, kept when refused, and read back once saved", async () => {
  const client = createClient();
  warmPage(client);
  const { view } = await mountPage(RealPage, client);
  const street = addressField(view, billingAddressLine1);
  expect(street).toHaveProperty("value", "");
  testing.fireEvent.change(street, { target: { value: " Dlouhá 14 " } });
  expect(
    view.getByText(messages.errors.apiCodes.invoiceBuyerAddressMissing),
  ).toBeDefined();
  testing.fireEvent.change(addressField(view, billingAddressCity), {
    target: { value: "Brno" },
  });
  testing.fireEvent.change(addressField(view, messages.common.country), {
    target: { value: "CZ" },
  });
  expect(
    view.queryByText(messages.errors.apiCodes.invoiceBuyerAddressMissing),
  ).toBeNull();

  const save = () =>
    testing.fireEvent.click(
      view.getByRole("button", { name: messages.common.save }),
    );
  save();
  const refused = await nextPost();
  const billingAddress = { line1: "Dlouhá 14", city: "Brno", country: "CZ" };
  expect(refused.body).toEqual({ billingAddress });
  await testing.act(async () =>
    refused.response.resolve(
      Response.json({ message: "Refused" }, { status: 500 }),
    ),
  );
  await testing.waitFor(() => expect(client.isMutating()).toBe(0));
  expect(addressField(view, billingAddressLine1)).toHaveProperty(
    "value",
    " Dlouhá 14 ",
  );

  save();
  const accepted = await nextPost(1);
  expect(accepted.body).toEqual({ billingAddress });
  serverContacts.set(A, { ...contact(A, "A notes"), billingAddress });
  await testing.act(async () =>
    accepted.response.resolve(Response.json({ id: A })),
  );
  await testing.waitFor(() =>
    expect(addressField(view, billingAddressLine1)).toHaveProperty(
      "value",
      "Dlouhá 14",
    ),
  );
  expect(view.queryByRole("button", { name: messages.common.save })).toBeNull();
  view.unmount();
  await testing.act(async () => undefined);
  expect(posts).toHaveLength(2);
  client.clear();
});

const OTHER_ADDRESS = {
  type: "office",
  line1: "Krátká 2",
  line2: "Floor 3",
  city: "Plzeň",
  isPrimary: true,
} as const;

/** The page of a contact as a browser opening it anew reads it. */
const openContact = async (data: ContactData, role?: "external" | "member") => {
  serverContacts.set(A, data);
  const client = createClient();
  client.setQueryData(contactOptions(ORGANIZATION, A).queryKey, data);
  const { view } = await mountPage(RealPage, client, role);
  return {
    client,
    view,
    close: () => {
      view.unmount();
      client.clear();
    },
  };
};

type AddressEdit = {
  stored: Pick<ContactData, "addresses" | "billingAddress">;
  typed: Record<string, string>;
  saved: ContactData["billingAddress"];
};

test.each<AddressEdit>([
  {
    stored: { addresses: null, billingAddress: null },
    typed: { [billingAddressCity]: "Brno", [messages.common.country]: "CZ" },
    saved: { city: "Brno", country: "CZ" },
  },
  {
    stored: { addresses: [OTHER_ADDRESS], billingAddress: null },
    typed: { [billingAddressCity]: "Brno" },
    saved: { city: "Brno" },
  },
  {
    stored: {
      addresses: null,
      billingAddress: { line1: "Dlouhá 14", city: "Brno" },
    },
    typed: { [billingAddressLine1]: "", [billingAddressCity]: "" },
    saved: null,
  },
  {
    stored: {
      addresses: [OTHER_ADDRESS],
      billingAddress: { line1: "Dlouhá 14", city: "Brno" },
    },
    typed: { [billingAddressLine1]: "", [billingAddressCity]: "" },
    saved: null,
  },
])(
  "the page shows after a reload the billing address it saved: %j",
  async ({ stored, typed, saved }) => {
    const data = { ...contact(A, null), ...stored } satisfies ContactData;
    const edited = await openContact(data);
    for (const [label, value] of Object.entries(typed)) {
      testing.fireEvent.change(addressField(edited.view, label), {
        target: { value },
      });
    }
    testing.fireEvent.click(
      edited.view.getByRole("button", { name: messages.common.save }),
    );
    const post = await nextPost();
    expect(post.body).toEqual({ billingAddress: saved });
    const written = { ...data, billingAddress: saved };
    serverContacts.set(A, written);
    await settlePosts(edited.client);

    const shows = ({ view }: Pick<typeof edited, "view">) => {
      for (const [label, value] of Object.entries(typed)) {
        expect(addressField(view, label)).toHaveProperty("value", value);
      }
      const note = view.queryByText(messages.contacts.billing.otherAddressUsed);
      if (saved === null && data.addresses !== null) {
        expect(note?.textContent).toContain("Krátká 2, Floor 3, Plzeň");
      } else {
        expect(note === null).toBe(true);
      }
    };
    await testing.waitFor(() => shows(edited));
    edited.close();
    const reloaded = await openContact(written);
    shows(reloaded);
    reloaded.close();
  },
);

test("someone who may not change contacts reads the billing address", async () => {
  const page = await openContact(
    {
      ...contact(A, null),
      billingAddress: { line1: "Dlouhá 14", city: "Brno" },
    },
    "external",
  );
  const street = addressField(page.view, billingAddressLine1);
  expect(street).toHaveProperty("value", "Dlouhá 14");
  expect(street.closest("fieldset")).toHaveProperty("disabled", true);
  testing.fireEvent.change(street, { target: { value: "Krátká 4" } });
  expect(
    page.view.queryByRole("button", { name: messages.common.save }),
  ).toBeNull();
  page.close();
  expect(posts).toEqual([]);
});

test("a person in business has a VAT ID on the page, and a registry entry to open", async () => {
  const data = {
    ...contact(A, null),
    registrationNumber: "12345678",
    billingAddress: { country: "CZ" },
  } satisfies ContactData;
  const page = await openContact(data);
  expect(
    page.view
      .getByRole("link", { name: messages.contacts.create.aresTitle })
      .getAttribute("href"),
  ).toBe("/knowledge/company-formats/ares/12345678");

  const vatId = page.view
    .getByText(messages.common.vatId)
    .parentElement?.querySelector("button");
  if (!vatId) {
    throw new Error("The VAT ID row can be edited");
  }
  testing.fireEvent.click(vatId);
  const input = document.activeElement ?? document.body;
  testing.fireEvent.change(input, { target: { value: "CZ8001011234" } });
  testing.fireEvent.blur(input);
  expect((await nextPost()).body).toEqual({ vatId: "CZ8001011234" });

  const written = { ...data, vatId: "CZ8001011234" };
  serverContacts.set(A, written);
  await settlePosts(page.client);
  page.close();
  const reloaded = await openContact(written);
  expect(
    reloaded.view.getByRole("button", { name: "CZ8001011234" }),
  ).toBeDefined();
  reloaded.close();
});
