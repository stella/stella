import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { QueryClient as Client } from "@tanstack/react-query";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import { CONTACT_TYPES } from "@stll/api-contract";
import type { OrganizationRoleName } from "@stll/auth-model";
import { cents } from "@stll/money";
import { assertProperty } from "@stll/property-testing";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { citationCheckSettings } from "@/__fixtures__/citation-check-settings";
import {
  isDisabledControl,
  pressWhenEnabled,
} from "@/__fixtures__/disabled-control";
import { personContact } from "@/__fixtures__/person-contact";
import type { ContactUpdate } from "@/lib/contacts/mutations";
import type { CountryCode } from "@/lib/jurisdictions";
import type { ContactData } from "@/routes/_protected.contacts/-components/types";

GlobalRegistrator.register({ url: "http://localhost:3000/contacts/a" });

const originalFetch = globalThis.fetch;
type PendingPost = {
  url: string;
  body: Record<string, unknown>;
  /** The version the save was made against; every save names one. */
  expectedUpdatedAt: string;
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
    const { expectedUpdatedAt, ...body } = v.parse(
      v.objectWithRest({ expectedUpdatedAt: v.string() }, v.unknown()),
      await request.json(),
    );
    posts.push({ url: request.url, body, expectedUpdatedAt, response });
    return await response.promise;
  },
  { preconnect: () => undefined },
);

const testing = await import("@testing-library/react");
const { onlineManager, QueryClientProvider, QueryObserver, useSuspenseQuery } =
  await import("@tanstack/react-query");
const { createAppQueryClient } = await import("@/lib/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { Route: contactRoute } =
  await import("@/routes/_protected.contacts/$contactId");
const { Input } = await import("@stll/ui/input");
const { stellaToast } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { rootKeys } = await import("@/lib/auth-query-options");
const { organizationKeys } = await import("@/lib/organization/queries");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { organizationSettingsKeys } =
  await import("@/queries/organization-settings-keys.logic");
const { Route: invoiceRoute } =
  await import("@/routes/_protected.workspaces/$workspaceId/invoices/$invoiceId");
const { HourlyRateRows } =
  await import("@/routes/_protected.contacts/-components/hourly-rate-rows");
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
const { openWorkNow } = await import("@/hooks/open-work");
const { isTypedTextHeld } = await import("@/hooks/typed-text");
const { pageWorkSettled, pageWorkUnderWay } =
  await import("@/lib/account/page-work");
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

const READER = {
  activeOrganizationId: ORGANIZATION,
  email: "reader@example.test",
  id: "reader",
  image: null,
  name: "Reader",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

const SAVED = { id: A, updatedAt: "2026-01-02T00:00:00.000Z" };
const savedAnswer = () => Response.json(SAVED);
/** The API's answer to a save against a version that is no longer the last. */
const changedAnswer = () =>
  Response.json(
    { code: "version_conflict", message: "Contact changed since it was read" },
    { status: 409 },
  );

const contact = (id: typeof A, notes: string | null) =>
  personContact({
    id,
    organizationId: ORGANIZATION,
    displayName: id === A ? "Contact A" : "Contact B",
    notes,
  });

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
  role: OrganizationRoleName = "member",
  practice: CountryCode = "CZ",
) => {
  const remountDeps = contactRoute.options.remountDeps;
  if (!remountDeps) {
    throw new Error("Contact route must declare remountDeps");
  }
  client.setQueryData(rootKeys.role, role);
  client.setQueryData(organizationKeys.byOrganization(ORGANIZATION), null);
  client.setQueryData(
    organizationSettingsKeys.byCaller({
      organizationId: ORGANIZATION,
      userId: READER.id,
    }),
    {
      ...citationCheckSettings("hidden"),
      practiceJurisdictions: [{ countryCode: practice, isPrimary: true }],
    },
  );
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
          <AuthenticatedUserProvider user={READER}>
            <router.RouterProvider router={appRouter} />
          </AuthenticatedUserProvider>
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

const createClient = () => {
  const client = createAppQueryClient();
  const { mutations } = client.getDefaultOptions();
  client.setDefaultOptions({
    queries: { retry: false, staleTime: Infinity },
    mutations: { ...mutations, retry: false },
  });
  return client;
};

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
  await testing.act(async () => update.response.resolve(savedAnswer()));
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
  testing.fireEvent.click(
    initial.view.getByRole("button", { name: "Hourly rate 1.00" }),
  );
  const input = initial.view.getByRole("textbox");
  testing.fireEvent.change(input, { target: { value: "150.50" } });
  testing.fireEvent.blur(input);
  const first = await nextPost();
  expect(first.body).toEqual({ defaultHourlyRate: 15_050 });
  initial.view.unmount();

  const { view } = await mountPage(BillingRows, client);
  const button = (name: string) => view.getByRole("button", { name });
  const expectPending = () => {
    expect(button("Hourly rate 1.00").getAttribute("aria-disabled")).toBe(
      "true",
    );
    expect(button("Currency GBP").getAttribute("aria-disabled")).toBe("true");
    expect(button("Tax ID ABC").getAttribute("aria-disabled")).toBeNull();
    testing.fireEvent.click(button("Hourly rate 1.00"));
    expect(view.queryByRole("textbox") === null).toBe(true);
  };
  expectPending();
  const held = {
    requested: Promise.withResolvers<undefined>(),
    response: Promise.withResolvers<Response>(),
  };
  heldContactReads.set(A, held);
  await testing.act(async () => {
    first.response.resolve(savedAnswer());
    await held.requested.promise;
  });
  expectPending();
  heldContactReads.delete(A);
  await testing.act(async () => {
    held.response.resolve(
      Response.json({ ...original, defaultHourlyRate: cents(15_050) }),
    );
  });
  await pressWhenEnabled(() => button("Hourly rate 150.50"));
  const revert = view.getByRole("textbox");
  testing.fireEvent.change(revert, { target: { value: "1.00" } });
  testing.fireEvent.blur(revert);
  const second = await nextPost(1);
  expect(second.body).toEqual({ defaultHourlyRate: 100 });
  serverContacts.set(A, original);
  await testing.act(async () => {
    second.response.resolve(savedAnswer());
  });
  await testing.waitFor(() =>
    expect(button("Hourly rate 1.00").getAttribute("aria-disabled")).toBeNull(),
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
  await testing.act(async () => post.response.resolve(savedAnswer()));
  client.clear();
});

const HourlyRatePage = () => {
  const { data } = useSuspenseQuery(contactOptions(ORGANIZATION, A));
  return <HourlyRateRows contact={data} stands={() => true} />;
};

test("a rate and its currency read as one fact until it is pressed", async () => {
  const client = createClient();
  const data = {
    ...contact(A, null),
    type: "organization",
    currency: "EUR",
    defaultHourlyRate: cents(15_050),
  } satisfies ContactData;
  serverContacts.set(A, data);
  client.setQueryData(contactOptions(ORGANIZATION, A).queryKey, data);
  const { view } = await mountPage(HourlyRatePage, client);
  const rateLabel = messages.contacts.fields.defaultHourlyRate;
  const currency = { name: `${messages.common.currency} EUR` };
  expect(view.queryByRole("button", currency)).toBeNull();
  testing.fireEvent.click(
    view.getByRole("button", { name: `${rateLabel} €150.50 per hour` }),
  );
  expect(await view.findByRole("textbox", { name: rateLabel })).toHaveProperty(
    "value",
    "150.50",
  );
  expect(view.getByRole("button", currency)).toBeDefined();
  testing.fireEvent.click(
    view.getByRole("button", { name: messages.common.done }),
  );
  expect(view.queryByRole("button", currency)).toBeNull();
  view.unmount();
  expect(posts).toHaveLength(0);
  client.clear();
});

test("a rate that cannot be read keeps its text and says so once", async () => {
  const client = createClient();
  const toast = spyOn(stellaToast, "add");
  const data = {
    ...contact(A, null),
    type: "organization",
    currency: "EUR",
    defaultHourlyRate: cents(15_050),
  } satisfies ContactData;
  serverContacts.set(A, data);
  client.setQueryData(contactOptions(ORGANIZATION, A).queryKey, data);
  const { view } = await mountPage(HourlyRatePage, client);
  const rateLabel = messages.contacts.fields.defaultHourlyRate;
  testing.fireEvent.click(
    view.getByRole("button", { name: `${rateLabel} €150.50 per hour` }),
  );
  const field = await view.findByRole("textbox", { name: rateLabel });
  testing.fireEvent.change(field, { target: { value: "about 200" } });
  // Done takes the focus from the field as it is pressed.
  testing.fireEvent.blur(field);
  testing.fireEvent.click(
    view.getByRole("button", { name: messages.common.done }),
  );
  expect(view.getByRole("textbox", { name: rateLabel })).toHaveProperty(
    "value",
    "about 200",
  );
  expect(view.getAllByRole("alert")).toHaveLength(1);
  expect(toast).not.toHaveBeenCalled();
  // Typing takes the problem away, and Done closes the fields again.
  testing.fireEvent.change(field, { target: { value: "150.50" } });
  expect(view.queryByRole("alert")).toBeNull();
  testing.fireEvent.click(
    view.getByRole("button", { name: messages.common.done }),
  );
  expect(view.queryByRole("textbox", { name: rateLabel })).toBeNull();
  view.unmount();
  expect(posts).toHaveLength(0);
  client.clear();
});

test("a refused rate does not hold Done once its currency changes, also back again", async () => {
  const client = createClient();
  const data = {
    ...contact(A, null),
    type: "organization",
    currency: "EUR",
    defaultHourlyRate: cents(15_050),
  } satisfies ContactData;
  serverContacts.set(A, data);
  const queryKey = contactOptions(ORGANIZATION, A).queryKey;
  client.setQueryData(queryKey, data);
  const { view } = await mountPage(HourlyRatePage, client);
  const rateLabel = messages.contacts.fields.defaultHourlyRate;
  const doneIsHeld = () =>
    isDisabledControl(view.getByRole("button", { name: messages.common.done }));
  testing.fireEvent.click(
    view.getByRole("button", { name: `${rateLabel} €150.50 per hour` }),
  );
  const field = await view.findByRole("textbox", { name: rateLabel });
  testing.fireEvent.change(field, { target: { value: "about 200" } });
  testing.fireEvent.blur(field);
  expect(doneIsHeld()).toBe(true);
  const changeCurrency = async (currency: string) => {
    client.setQueryData(queryKey, { ...data, currency });
    await view.findByRole("button", {
      name: `${messages.common.currency} ${currency}`,
    });
  };
  await changeCurrency("CZK");
  expect(doneIsHeld()).toBe(false);
  await changeCurrency("EUR");
  expect(doneIsHeld()).toBe(false);
  testing.fireEvent.click(
    view.getByRole("button", { name: messages.common.done }),
  );
  expect(view.queryByRole("textbox", { name: rateLabel }) === null).toBe(true);
  view.unmount();
  expect(posts).toHaveLength(0);
  client.clear();
});

test("a stored country name reads in the reader's language", async () => {
  const client = createClient();
  const data = {
    ...contact(A, null),
    type: "organization",
    billingAddress: { line1: "Example Street 1", country: "Slovensko" },
  } satisfies ContactData;
  serverContacts.set(A, data);
  client.setQueryData(contactOptions(ORGANIZATION, A).queryKey, data);
  const { view } = await mountPage(RealPage, client);
  expect(view.getByText("Slovakia")).toBeDefined();
  expect(view.queryByText("Slovensko")).toBeNull();
  view.unmount();
  client.clear();
});

const EDIT_NOTES = `${messages.common.edit}: ${messages.common.notes}`;
/** Opens the note's field: the note itself is plain text until then. Found by
 *  label, which costs far less than a role over the whole page: a property
 *  test opens it many times. */
const openNotes = (view: ReturnType<typeof testing.render>) => {
  testing.fireEvent.click(
    view.queryByLabelText(EDIT_NOTES) ??
      view.getByText(messages.contacts.addNote),
  );
  return view.getByLabelText(messages.common.notes);
};

test("a note is plain text, and an empty one a single quiet action", async () => {
  const client = createClient();
  const { queryKey } = contactOptions(ORGANIZATION, A);
  client.setQueryData(queryKey, contact(A, null));
  const { view } = await mountPage(NotesPage, client);
  expect(view.queryByRole("textbox")).toBeNull();
  testing.fireEvent.blur(openNotes(view));
  expect(view.queryByRole("textbox")).toBeNull();
  await testing.act(async () => {
    client.setQueryData(queryKey, contact(A, "Call before filing"));
  });
  expect((await view.findByText("Call before filing")).tagName).toBe("P");
  expect(
    view.queryByRole("button", { name: messages.contacts.addNote }),
  ).toBeNull();
  expect(openNotes(view)).toHaveProperty("value", "Call before filing");
  view.unmount();
  expect(posts).toHaveLength(0);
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
    const notes = openNotes(view);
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
      retry.response.resolve(savedAnswer());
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
  testing.fireEvent.change(openNotes(view), {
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
  await testing.act(async () => post.response.resolve(savedAnswer()));
  client.clear();
});

test("taking a concurrent update retires the local draft without publishing it on leave", async () => {
  const client = createClient();
  const options = contactOptions(ORGANIZATION, A);
  client.setQueryData(options.queryKey, contact(A, "original"));
  const { view, appRouter } = await mountPage(NotesPage, client);
  testing.fireEvent.change(openNotes(view), {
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
  expect(view.queryByRole("textbox")).toBeNull();
  expect(view.getByText("another device")).toBeDefined();
  view.unmount();
  expect(posts).toHaveLength(0);
  client.clear();
});

test("contact drafts belong to the current route identity", async () => {
  const notes = fc.option(fc.stringMatching(/^[a-zA-Z0-9 ]{0,24}$/u));
  await assertProperty(
    "contact drafts belong to the current route identity",
    fc.property(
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
          testing.fireEvent.change(openNotes(view), {
            target: { value: `${aNotes ?? ""} changed` },
          });
          view.getByRole("textbox").focus();
          await testing.act(async () => {
            await appRouter.navigate({
              to: "/contacts/$contactId",
              params: { contactId: B },
            });
          });
          expect(view.queryByRole("textbox")).toBeNull();
          expect(openNotes(view)).toHaveProperty("value", bNotes ?? "");
          testing.fireEvent.blur(view.getByRole("textbox"));
          const flushed = await nextPost();
          expect(flushed.url).toEndWith(`/contacts/${A}`);
          expect(flushed.body).toEqual({ notes: `${aNotes ?? ""} changed` });
          expect(posts).toHaveLength(1);
        } finally {
          view.unmount();
          for (const post of posts) {
            post.response.resolve(savedAnswer());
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

test("section saves submit only owned metadata, one after another", async () => {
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
  await openDataBoxForm(view);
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
  testing.fireEvent.click(
    view.getByRole("button", {
      name: messages.contacts.customFields.addField,
    }),
  );
  testing.fireEvent.change(
    view.getByPlaceholderText(messages.contacts.customFields.labelPlaceholder),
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
  await testing.waitFor(() => expect(client.isMutating()).toBe(2));
  expect(posts).toHaveLength(1);
  expect(communication.body).toEqual({
    metadata: { dataBoxes: [{ id: "abc1234", isPrimary: true }] },
  });
  await testing.act(async () => communication.response.resolve(savedAnswer()));
  // The second save is made against the version the first one left.
  const custom = await nextPost(1);
  expect(custom.expectedUpdatedAt).toBe(SAVED.updatedAt);
  expect(custom.body).toEqual({
    metadata: {
      customFields: [
        { id: expect.any(String), label: "Reference", value: "42" },
      ],
    },
  });
  await settlePosts(client);
  for (const key of [
    contactsKeys.byId(ORGANIZATION, A),
    contactsKeys.lists(ORGANIZATION),
  ]) {
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  }
  client.clear();
});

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
  testing.fireEvent.click(view.getByRole("button", { name: "Remove abc1234" }));
  const communication = await nextPost();
  expect(communication.body).toEqual({ metadata: { dataBoxes: [] } });
  await testing.act(async () => communication.response.resolve(savedAnswer()));
  await testing.waitFor(() =>
    expect(
      view
        .getByRole("button", { name: "Remove abc1234" })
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
  await testing.act(async () => update.response.resolve(savedAnswer()));
  await pressWhenEnabled(() =>
    view.getByRole("button", {
      name: "Remove Reference",
    }),
  );
  const removal = await nextPost(2);
  expect(removal.body).toEqual({ metadata: { customFields: [] } });
  view.unmount();
  await testing.act(async () => removal.response.resolve(savedAnswer()));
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
    const read = contact(A, null);
    client.setQueryData(contactOptions(ORGANIZATION, A).queryKey, read);
    const captures: unknown[] = [];
    let successes = 0;
    const SaveButton = () => {
      const update = useUpdateContact({
        contactId: A,
        changeShows: "as-notice",
      });
      return (
        <button
          type="button"
          onClick={() =>
            update.mutate(
              {
                organizationId: ORGANIZATION,
                contactId: A,
                read,
                notes: "saved",
              },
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
          status === 200 ? SAVED : { message: "contact update unavailable" },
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
    const read = contact(A, null);
    const Save = () => {
      const update = useUpdateContact({
        contactId: A,
        changeShows: "as-notice",
      });
      return (
        <button
          type="button"
          onClick={() =>
            update.mutate({
              organizationId: ORGANIZATION,
              contactId: A,
              read,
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
    await testing.act(async () => post.response.resolve(savedAnswer()));
    await testing.waitFor(() => expect(mutation?.state.status).toBe("success"));
    expect(client.getQueryState(key)?.isInvalidated).toBe(refreshWorkspaces);
    client.clear();
  },
);

/** Opens the form for a data box, as the section's add menu does. */
const openDataBoxForm = async (view: ReturnType<typeof testing.render>) => {
  testing.fireEvent.click(
    view.getByRole("button", { name: messages.common.add }),
  );
  testing.fireEvent.click(
    await view.findByRole("menuitem", {
      name: messages.contacts.communication.dataBoxPlaceholder,
    }),
  );
};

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
/** Brings the record's empty fields onto the page. */
const addDetails = (view: ReturnType<typeof testing.render>) =>
  testing.fireEvent.click(
    view.getByRole("button", { name: messages.contacts.addDetails }),
  );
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
  addDetails(view);
  editBirthYear(view);
  testing.fireEvent.click(
    view.getByRole("button", {
      name: `${messages.contacts.fields.firstName} Alice`,
    }),
  );
  testing.fireEvent.change(view.getByDisplayValue("Alice"), {
    target: { value: "Edited Alice" },
  });
  // The note's field takes the focus as it opens, which would commit the row
  // before it: here every draft stays open at once.
  const focus = spyOn(
    HTMLTextAreaElement.prototype,
    "focus",
  ).mockImplementation(() => undefined);
  const notes = openNotes(view);
  focus.mockRestore();
  testing.fireEvent.change(notes, { target: { value: "Edited notes" } });
  expect(document.activeElement).toBe(view.getByDisplayValue("Edited Alice"));
};
const settlePosts = async (client: Client) => {
  // Saves of one contact go out one after another.
  await testing.waitFor(async () => {
    await testing.act(async () => {
      for (const post of posts) {
        post.response.resolve(savedAnswer());
      }
    });
    expect(client.isMutating()).toBe(0);
  });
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
      expect(
        view.getByRole("button", {
          name: `${messages.contacts.fields.firstName} Bob`,
        }),
      ).toBeDefined(),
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
  addDetails(view);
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
  addDetails(view);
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
    expect(
      view.getByRole("button", {
        name: `${messages.contacts.fields.firstName} Bob`,
      }),
    ).toBeDefined();
    expect(openNotes(view)).toHaveProperty("value", "B notes");
    addDetails(view);
    expect(view.getByRole("button", { name: /Date of birth/u })).toHaveProperty(
      "textContent",
      expect.stringContaining(messages.common.selectDate),
    );
    await testing.waitFor(() => expect(client.isMutating()).toBe(3));
    // The new focus closed the field; an untouched one saves nothing either.
    testing.fireEvent.blur(openNotes(view));
    await settlePosts(client);
    expect(posts).toHaveLength(3);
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
    if (navigation === "history") {
      await testing.act(async () => appRouter.history.back());
      await testing.waitFor(() =>
        expect(view.getByRole("heading", { name: "Contact A" })).toBeDefined(),
      );
      await testing.act(async () => appRouter.history.forward());
      await testing.waitFor(() =>
        expect(view.getByRole("heading", { name: "Contact B" })).toBeDefined(),
      );
      expect(openNotes(view)).toHaveProperty("value", "B notes");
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
  await settlePosts(client);
  expect(posts).toHaveLength(3);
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
  await openDataBoxForm(view);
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
    first.response.resolve(savedAnswer());
    await detailRead.requested.promise;
  });
  expect(client.isMutating()).toBe(1);
  await openDataBoxForm(view);
  expect(
    isDisabledControl(
      view.getByPlaceholderText(
        messages.contacts.communication.dataBoxPlaceholder,
      ),
    ),
  ).toBe(true);
  heldContactReads.delete(A);
  await testing.act(async () =>
    detailRead.response.resolve(Response.json(refreshed)),
  );
  await testing.waitFor(() =>
    expect(
      isDisabledControl(
        view.getByPlaceholderText(
          messages.contacts.communication.dataBoxPlaceholder,
        ),
      ),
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
    second.response.resolve(savedAnswer());
    listResponse.resolve([]);
  });
  await testing.waitFor(() => expect(client.isMutating()).toBe(0));
  unsubscribe();
  client.clear();
});

const DATA_BOX = messages.contacts.communication.dataBoxPlaceholder;

const CommunicationPage = () => {
  const { data } = useSuspenseQuery(contactOptions(ORGANIZATION, A));
  return <ContactCommunicationEditor contact={data} />;
};

const withDataBoxes = (...ids: string[]): ContactData => ({
  ...contact(A, null),
  metadata: {
    version: 1,
    dataBoxes: ids.map((id, index) => ({ id, isPrimary: index === 0 })),
    customFields: [],
  },
});

const mountCommunication = async (data: ContactData, practice: CountryCode) => {
  const client = createClient();
  client.setQueryData(contactOptions(ORGANIZATION, A).queryKey, data);
  serverContacts.set(A, data);
  const { view } = await mountPage(
    CommunicationPage,
    client,
    "member",
    practice,
  );
  return { client, view };
};

/** What the section's add menu names, once it is open. */
const addMenuNames = async (view: ReturnType<typeof testing.render>) => {
  testing.fireEvent.click(
    view.getByRole("button", { name: messages.common.add }),
  );
  await view.findByRole("menu");
  return view.getAllByRole("menuitem").map((item) => item.textContent);
};

test.each([
  { practice: "CZ", saved: [], offered: true },
  { practice: "DE", saved: [], offered: false },
  { practice: "DE", saved: ["abc1234"], offered: true },
] as const)(
  "a data box is offered in $practice with $saved.length saved: $offered",
  async ({ offered, practice, saved }) => {
    const { client, view } = await mountCommunication(
      withDataBoxes(...saved),
      practice,
    );
    for (const id of saved) {
      expect(view.getByText(id)).toBeDefined();
    }
    const names = await addMenuNames(view);
    expect(names).toContain(messages.common.email);
    expect(names.includes(DATA_BOX)).toBe(offered);
    view.unmount();
    client.clear();
  },
);

test("a data box outside its countries stays until its removal is saved, and an open form after it", async () => {
  const { client, view } = await mountCommunication(
    withDataBoxes("abc1234"),
    "DE",
  );
  await openDataBoxForm(view);
  testing.fireEvent.change(view.getByPlaceholderText(DATA_BOX), {
    target: { value: "def5678" },
  });
  testing.fireEvent.click(view.getByRole("button", { name: "Remove abc1234" }));
  const removal = await nextPost();
  expect(removal.body).toEqual({ metadata: { dataBoxes: [] } });
  expect(view.getByText("abc1234")).toBeDefined();

  serverContacts.set(A, withDataBoxes());
  await testing.act(async () => removal.response.resolve(savedAnswer()));
  await testing.waitFor(() =>
    expect(view.queryByText("abc1234") === null).toBe(true),
  );
  // The person is still typing another one.
  expect(view.getByPlaceholderText(DATA_BOX)).toHaveProperty(
    "value",
    "def5678",
  );
  expect(await addMenuNames(view)).not.toContain(DATA_BOX);
  view.unmount();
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

test("empty record fields wait for Add details and stay once shown", async () => {
  const client = createClient();
  warmPage(client);
  const { view } = await mountPage(RealPage, client);
  const row = (label: string) =>
    view.queryByRole("button", { name: new RegExp(`^${label}`, "u") });
  expect(row(messages.contacts.fields.firstName)).not.toBeNull();
  expect(row(messages.contacts.fields.lastName)).toBeNull();
  addDetails(view);
  expect(row(messages.contacts.fields.lastName)).not.toBeNull();
  expect(
    view.queryByRole("button", { name: messages.contacts.addDetails }),
  ).toBeNull();
  view.unmount();
  client.clear();
});

test("a rate stays on the page once cleared, however late its reader's access is known", async () => {
  const client = createClient();
  const data = {
    ...contact(A, null),
    type: "organization",
    currency: "EUR",
    defaultHourlyRate: cents(15_050),
  } satisfies ContactData;
  serverContacts.set(A, data);
  client.setQueryData(contactOptions(ORGANIZATION, A).queryKey, data);
  const { view } = await mountPage(RealPage, client);
  const rateLabel = messages.contacts.fields.defaultHourlyRate;
  expect(view.queryByText(rateLabel)).toBeNull();
  await testing.act(async () => {
    client.setQueryData(rootKeys.role, "owner");
  });
  expect(await view.findByText(rateLabel)).toBeDefined();
  await testing.act(async () => {
    client.setQueryData(contactOptions(ORGANIZATION, A).queryKey, {
      ...data,
      currency: null,
      defaultHourlyRate: null,
    });
  });
  await testing.waitFor(() =>
    expect(view.queryByText(/150\.50/u) === null).toBe(true),
  );
  expect(view.queryByText(rateLabel)).not.toBeNull();
  view.unmount();
  client.clear();
});

test("cancelled notes and inline drafts do not flush when leaving", async () => {
  const client = createClient();
  warmPage(client);
  const { view } = await mountPage(RealPage, client);
  testing.fireEvent.click(
    view.getByRole("button", {
      name: `${messages.contacts.fields.firstName} Alice`,
    }),
  );
  const row = view.getByDisplayValue("Alice");
  testing.fireEvent.change(row, { target: { value: "cancelled name" } });
  testing.fireEvent.keyDown(row, { key: "Escape" });
  const notes = openNotes(view);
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
  testing.fireEvent.click(
    view.getByRole("button", {
      name: `${messages.contacts.fields.firstName} Alice`,
    }),
  );
  const row = view.getByDisplayValue("Alice");
  testing.fireEvent.change(row, { target: { value: "saved name" } });
  testing.fireEvent.blur(row);
  const notes = openNotes(view);
  testing.fireEvent.change(notes, { target: { value: "saved notes" } });
  testing.fireEvent.blur(notes);
  await testing.waitFor(() => expect(client.isMutating()).toBe(2));
  view.unmount();
  await settlePosts(client);
  expect(posts).toHaveLength(2);
  client.clear();
});

const CustomFieldsPage = () => {
  const { data } = useSuspenseQuery(contactOptions(ORGANIZATION, A));
  return <ContactCustomFieldsEditor contact={data} />;
};

const TaxIdPage = () => {
  const { data } = useSuspenseQuery(contactOptions(ORGANIZATION, A));
  return (
    <EditableRow
      contact={data}
      field="taxId"
      label="Tax ID"
      value={data.taxId}
    />
  );
};
const openTaxId = (view: ReturnType<typeof testing.render>) => {
  testing.fireEvent.click(view.getByRole("button", { name: /^Tax ID/u }));
  return view.getByLabelText("Tax ID");
};

const FIELDS_SAVED_ON_LEAVING = [
  {
    name: "the note",
    Page: NotesPage,
    open: openNotes,
  },
  {
    name: "a detail row",
    Page: TaxIdPage,
    open: openTaxId,
  },
  {
    name: "a custom field",
    Page: CustomFieldsPage,
    open: (view: ReturnType<typeof testing.render>) =>
      view.getByLabelText(messages.contacts.customFields.value),
  },
] as const;

const isUnsaved = () => openWorkNow().some((work) => work.isUnsaved());
/** The contact with `text` as its note, tax ID and custom field's value. */
const contactHolding = (text: string | null) =>
  ({
    ...contact(A, text),
    taxId: text,
    metadata: {
      version: 1,
      customFields: [
        { id: "reference", label: "Reference", value: text ?? "old" },
      ],
    },
  }) satisfies ContactData;
const mountField = async (Page: () => ReactNode) => {
  const client = createClient();
  const data = contactHolding(null);
  serverContacts.set(A, data);
  client.setQueryData(contactOptions(ORGANIZATION, A).queryKey, data);
  return { client, ...(await mountPage(Page, client)) };
};
const answerUnavailable = async (post: PendingPost) =>
  await testing.act(async () => {
    post.response.resolve(
      Response.json({ message: "Unavailable" }, { status: 503 }),
    );
    await pageWorkSettled(AbortSignal.timeout(1000));
  });
const readAgain = async (client: Client) =>
  await testing.act(
    async () =>
      await client.refetchQueries({
        queryKey: contactOptions(ORGANIZATION, A).queryKey,
      }),
  );

for (const { name, Page, open } of FIELDS_SAVED_ON_LEAVING) {
  test(`${name} is no longer unsaved once a fresh read holds its text`, async () => {
    const { client, view } = await mountField(Page);
    const field = open(view);
    // Only a note is stored with the space at its end.
    const typed = name === "the note" ? "typed" : "typed ";
    testing.fireEvent.change(field, { target: { value: typed } });
    testing.fireEvent.blur(field);
    const unanswered = await nextPost();
    // The save arrived, its answer did not.
    serverContacts.set(A, contactHolding("typed"));
    await answerUnavailable(unanswered);
    expect([isTypedTextHeld(), isUnsaved()]).toEqual([true, true]);
    await readAgain(client);
    await testing.waitFor(() =>
      expect([isTypedTextHeld(), isUnsaved()]).toEqual([false, false]),
    );
    client.clear();
  });

  test(`${name} left without a connection is a save the page is still on`, async () => {
    const { client, view } = await mountField(Page);
    try {
      onlineManager.setOnline(false);
      const field = open(view);
      testing.fireEvent.change(field, { target: { value: "typed" } });
      testing.fireEvent.blur(field);
      await testing.waitFor(() => expect(client.isMutating()).toBe(1));
      expect([...pageWorkUnderWay()]).toEqual(["write"]);
      expect([isTypedTextHeld(), isUnsaved()]).toEqual([true, true]);
      expect(posts).toHaveLength(0);
      onlineManager.setOnline(true);
      await testing.act(async () => {
        await Promise.all([
          client.resumePausedMutations(),
          settlePosts(client),
        ]);
      });
      expect([isTypedTextHeld(), isUnsaved()]).toEqual([false, false]);
    } finally {
      onlineManager.setOnline(true);
      client.clear();
    }
  });

  test(`${name} counts as unsaved until the server has stored it`, async () => {
    const { client, view } = await mountField(Page);
    const field = open(view);
    expect([isTypedTextHeld(), isUnsaved()]).toEqual([false, false]);

    testing.fireEvent.change(field, { target: { value: "typed" } });
    expect([isTypedTextHeld(), isUnsaved()]).toEqual([true, true]);
    testing.fireEvent.blur(field);
    const refused = await nextPost();
    expect([isTypedTextHeld(), isUnsaved()]).toEqual([true, true]);
    await answerUnavailable(refused);
    await testing.waitFor(() => expect(client.isMutating()).toBe(0));
    expect(view.getByDisplayValue("typed")).toBeTruthy();
    expect([isTypedTextHeld(), isUnsaved()]).toEqual([true, true]);

    testing.fireEvent.blur(view.getByDisplayValue("typed"));
    const stored = await nextPost(1);
    stored.response.resolve(savedAnswer());
    // As soon as the page's work has ended, before the field is drawn again.
    await pageWorkSettled(AbortSignal.timeout(1000));
    expect([isTypedTextHeld(), isUnsaved()]).toEqual([false, false]);
    await testing.waitFor(() => expect(client.isMutating()).toBe(0));
    client.clear();
  });
}

test("a detail row that is refused leaves the person in the field they went on to", async () => {
  const { client, view } = await mountField(() => (
    <>
      <TaxIdPage />
      <CustomFieldsPage />
    </>
  ));
  const field = openTaxId(view);
  testing.fireEvent.change(field, { target: { value: "typed" } });
  const next = view.getByLabelText(messages.contacts.customFields.value);
  testing.act(() => next.focus());
  const refused = await nextPost();
  // What was typed shows while it is saved, and is not changed meanwhile.
  expect(view.getByDisplayValue("typed")).toBe(field);
  expect(field.hasAttribute("readonly")).toBe(true);
  testing.fireEvent.keyDown(field, { key: "Escape" });
  await answerUnavailable(refused);
  await testing.waitFor(() =>
    expect(field.hasAttribute("readonly")).toBe(false),
  );
  expect(view.getByDisplayValue("typed")).toBe(field);
  expect(document.activeElement).toBe(next);
  client.clear();
});

const DetailRowsPage = () => {
  const { data } = useSuspenseQuery(contactOptions(ORGANIZATION, A));
  return (
    <>
      <HourlyRateRows contact={data} stands={() => true} />
      <EditableRow
        contact={data}
        field="paymentTermDays"
        label="Payment term"
        value={data.paymentTermDays?.toString()}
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
const RATE_LABEL = messages.contacts.fields.defaultHourlyRate;
const billedContact = {
  ...contactHolding(null),
  currency: "EUR",
  defaultHourlyRate: cents(10_000),
} satisfies ContactData;
const mountDetailRows = async (locale: "en" | "cs" = "en") => {
  const client = createClient();
  serverContacts.set(A, billedContact);
  client.setQueryData(contactOptions(ORGANIZATION, A).queryKey, billedContact);
  const page = () => (
    <FormattingProvider locale={locale} timeZone="UTC">
      <DetailRowsPage />
    </FormattingProvider>
  );
  return { client, ...(await mountPage(page, client)) };
};
/** Opens the row by its label and types into it. */
const typeIntoRow = async (
  view: ReturnType<typeof testing.render>,
  label: string,
  value: string,
) => {
  testing.fireEvent.click(
    view.getByRole("button", { name: new RegExp(`^${label}`, "u") }),
  );
  const field = await view.findByRole("textbox", { name: label });
  testing.fireEvent.change(field, { target: { value } });
  return field;
};

const rateOf = (amount: number) => ({ defaultHourlyRate: cents(amount) });
const TYPED_ROWS = [
  { locale: "en", label: RATE_LABEL, typed: "1500", held: rateOf(150_000) },
  { locale: "en", label: RATE_LABEL, typed: "1500.5", held: rateOf(150_050) },
  { locale: "en", label: RATE_LABEL, typed: "1,500.00", held: rateOf(150_000) },
  { locale: "cs", label: RATE_LABEL, typed: "1 500", held: rateOf(150_000) },
  { locale: "cs", label: RATE_LABEL, typed: "1500,5", held: rateOf(150_050) },
  {
    locale: "en",
    label: "Payment term",
    typed: "030",
    held: { paymentTermDays: 30 },
  },
  { locale: "en", label: "Tax ID", typed: "typed ", held: { taxId: "typed" } },
] as const;

for (const { locale, label, typed, held } of TYPED_ROWS) {
  test(`${label} typed as "${typed}" (${locale}), refused, asks over a colleague's other value`, async () => {
    const { client, view } = await mountDetailRows(locale);
    const field = await typeIntoRow(view, label, typed);
    testing.fireEvent.blur(field);
    await answerUnavailable(await nextPost());
    serverContacts.set(A, {
      ...billedContact,
      ...rateOf(20_000),
      paymentTermDays: 45,
      taxId: "theirs",
    });
    await readAgain(client);
    expect((await view.findByRole("alert")).textContent).toContain(
      messages.clauses.saveConflictDescription,
    );
    expect([isTypedTextHeld(), isUnsaved()]).toEqual([true, true]);
    testing.fireEvent.blur(field);
    // Never rewritten under the cursor, and not sent without the choice.
    expect(field).toHaveProperty("value", typed.trim());
    expect(client.isMutating()).toBe(0);
    expect(posts).toHaveLength(1);
    client.clear();
  });

  test(`${label} typed as "${typed}" (${locale}) is done once a fresh read holds its value`, async () => {
    const { client, view } = await mountDetailRows(locale);
    const field = await typeIntoRow(view, label, typed);
    testing.fireEvent.blur(field);
    const unanswered = await nextPost();
    expect(unanswered.body).toEqual(held);
    // The save arrived, its answer did not.
    serverContacts.set(A, { ...billedContact, ...held });
    await answerUnavailable(unanswered);
    await readAgain(client);
    await testing.waitFor(() =>
      expect([isTypedTextHeld(), isUnsaved()]).toEqual([false, false]),
    );
    expect(view.queryAllByRole("alert").length).toBe(0);
    testing.fireEvent.blur(field);
    await testing.waitFor(() =>
      expect(view.queryAllByRole("textbox", { name: label }).length).toBe(0),
    );
    expect(client.isMutating()).toBe(0);
    expect(posts).toHaveLength(1);
    client.clear();
  });
}

test("a rate only written differently is no change and never replaces a colleague's", async () => {
  const { client, view } = await mountDetailRows();
  const field = await typeIntoRow(view, RATE_LABEL, "100");
  expect([isTypedTextHeld(), isUnsaved()]).toEqual([false, false]);
  serverContacts.set(A, {
    ...billedContact,
    ...rateOf(20_000),
    taxId: "theirs",
  });
  await readAgain(client);
  // The page hears of the change a tick after the cache holds it.
  await view.findByText("theirs");
  testing.fireEvent.blur(field);
  expect(client.isMutating()).toBe(0);
  await testing.waitFor(() =>
    expect(view.queryAllByRole("textbox", { name: RATE_LABEL }).length).toBe(0),
  );
  expect(client.isMutating()).toBe(0);
  expect(posts).toHaveLength(0);
  client.clear();
});

test("a rate that cannot be read stays as typed and unsaved, whatever a fresh read holds", async () => {
  const { client, view } = await mountDetailRows();
  const field = await typeIntoRow(view, RATE_LABEL, "1,500");
  testing.fireEvent.blur(field);
  serverContacts.set(A, { ...billedContact, ...rateOf(150_000) });
  await readAgain(client);
  await view.findByText(messages.clauses.saveConflictDescription);
  expect(field).toHaveProperty("value", "1,500");
  expect([isTypedTextHeld(), isUnsaved()]).toEqual([true, true]);
  expect(posts).toHaveLength(0);
  client.clear();
});

test("a rate kept over a colleague's no longer holds Done once it is stored", async () => {
  const { client, view } = await mountDetailRows();
  const field = await typeIntoRow(view, RATE_LABEL, "150");
  serverContacts.set(A, { ...billedContact, defaultHourlyRate: cents(20_000) });
  await readAgain(client);
  await view.findByRole("alert");
  testing.fireEvent.blur(field);
  const doneIsHeld = () =>
    isDisabledControl(view.getByRole("button", { name: messages.common.done }));
  expect(doneIsHeld()).toBe(true);
  testing.fireEvent.click(
    view.getByRole("button", { name: messages.clauses.keepMyText }),
  );
  const kept = await nextPost();
  serverContacts.set(A, { ...billedContact, defaultHourlyRate: cents(15_000) });
  await testing.act(async () => kept.response.resolve(savedAnswer()));
  await testing.waitFor(() =>
    expect(view.queryAllByRole("textbox", { name: RATE_LABEL }).length).toBe(0),
  );
  expect(doneIsHeld()).toBe(false);
  client.clear();
});

for (const { name, end } of [
  { name: "left empty", end: async () => undefined },
  {
    name: "given up",
    end: async (view: ReturnType<typeof testing.render>) => {
      testing.fireEvent.change(
        view.getByPlaceholderText(
          messages.contacts.customFields.labelPlaceholder,
        ),
        { target: { value: "Client number" } },
      );
      await pressWhenEnabled(() =>
        view.getByRole("button", { name: messages.common.cancel }),
      );
    },
  },
]) {
  test(`a new custom field ${name} asks nothing before the page is left`, async () => {
    const { client, view, appRouter } = await mountField(CustomFieldsPage);
    testing.fireEvent.click(
      view.getByRole("button", {
        name: messages.contacts.customFields.addField,
      }),
    );
    await end(view);
    await testing.act(async () => appRouter.history.push("/elsewhere"));
    expect(appRouter.state.location.pathname).toBe("/elsewhere");
    client.clear();
  });
}

test("a new custom field asks before the page is left, only while it is typed and not stored", async () => {
  const { client, view, appRouter } = await mountField(CustomFieldsPage);
  const { addField, labelPlaceholder } = messages.contacts.customFields;
  const here = `/contacts/${A}`;
  const leave = async (to: string) =>
    await testing.act(async () => appRouter.history.push(to));
  const path = () => appRouter.state.location.pathname;
  testing.fireEvent.click(view.getByRole("button", { name: addField }));
  const label = view.getByPlaceholderText(labelPlaceholder);
  testing.fireEvent.change(label, { target: { value: "Client number" } });
  await leave("/elsewhere");
  const question = await view.findByRole("alertdialog", {
    name: messages.common.leaveUnsavedTitle,
  });
  expect(path()).toBe(here);
  testing.fireEvent.click(
    testing
      .within(question)
      .getByRole("button", { name: messages.common.goBackToEditing }),
  );
  await testing.waitFor(() =>
    expect(view.queryAllByRole("alertdialog").length).toBe(0),
  );
  expect(view.getByDisplayValue("Client number")).toBe(label);
  expect(posts).toHaveLength(0);

  // One question at a sign-out, not one for the text and one for the row.
  expect(openWorkNow().filter((work) => work.isUnsaved())).toHaveLength(1);
  testing.fireEvent.click(view.getByRole("button", { name: addField }));
  const stored = await nextPost();
  stored.response.resolve(savedAnswer());
  await pageWorkSettled(AbortSignal.timeout(1000));
  await leave("/elsewhere");
  expect(view.queryAllByRole("alertdialog").length).toBe(0);
  expect(path()).toBe("/elsewhere");
  client.clear();
});

test("a new custom field counts as unsaved until it is stored or cancelled", async () => {
  const { client, view } = await mountField(CustomFieldsPage);
  const { addField, labelPlaceholder } = messages.contacts.customFields;
  const press = (name: string) =>
    testing.fireEvent.click(view.getByRole("button", { name }));
  const typeLabel = () =>
    testing.fireEvent.change(view.getByPlaceholderText(labelPlaceholder), {
      target: { value: "Client number" },
    });
  press(addField);
  expect([isTypedTextHeld(), isUnsaved()]).toEqual([false, false]);
  typeLabel();
  expect([isTypedTextHeld(), isUnsaved()]).toEqual([true, true]);
  press(messages.common.cancel);
  expect([isTypedTextHeld(), isUnsaved()]).toEqual([false, false]);

  press(addField);
  typeLabel();
  testing.fireEvent.change(view.getByPlaceholderText(messages.common.value), {
    target: { value: "42" },
  });
  press(addField);
  const refused = await nextPost();
  expect([isTypedTextHeld(), isUnsaved()]).toEqual([true, true]);
  await answerUnavailable(refused);
  await testing.waitFor(() => expect(client.isMutating()).toBe(0));
  expect(view.getByDisplayValue("Client number")).toBeTruthy();
  expect(view.getByDisplayValue("42")).toBeTruthy();
  expect([isTypedTextHeld(), isUnsaved()]).toEqual([true, true]);

  await pressWhenEnabled(() => view.getByRole("button", { name: addField }));
  const stored = await nextPost(1);
  expect(stored.body).toEqual(refused.body);
  stored.response.resolve(savedAnswer());
  await pageWorkSettled(AbortSignal.timeout(1000));
  expect([isTypedTextHeld(), isUnsaved()]).toEqual([false, false]);
  await testing.waitFor(() =>
    expect(view.queryAllByDisplayValue("Client number").length).toBe(0),
  );
  client.clear();
});

test("Enter pressed twice adds a new custom field with one save", async () => {
  const { client, view } = await mountField(CustomFieldsPage);
  const { addField, labelPlaceholder } = messages.contacts.customFields;
  testing.fireEvent.click(view.getByRole("button", { name: addField }));
  const label = view.getByPlaceholderText(labelPlaceholder);
  testing.fireEvent.change(label, { target: { value: "Client number" } });
  const form = label.closest("form");
  if (form === null) {
    throw new Error("The row that adds a field is a form");
  }
  testing.fireEvent.submit(form);
  testing.fireEvent.submit(form);
  await nextPost();
  expect(client.isMutating()).toBe(1);
  await settlePosts(client);
  expect(posts).toHaveLength(1);
  client.clear();
});

test("a stored note of spaces alone is not unsaved, and opening it saves nothing", async () => {
  const client = createClient();
  const data = contactHolding("  ");
  serverContacts.set(A, data);
  client.setQueryData(contactOptions(ORGANIZATION, A).queryKey, data);
  const { view } = await mountPage(NotesPage, client);
  testing.fireEvent.blur(openNotes(view));
  expect([isTypedTextHeld(), isUnsaved()]).toEqual([false, false]);
  expect(client.isMutating()).toBe(0);
  client.clear();
});

test("a cleared note whose answer was lost asks nothing after a fresh read", async () => {
  const client = createClient();
  const data = contactHolding("old note");
  serverContacts.set(A, data);
  client.setQueryData(contactOptions(ORGANIZATION, A).queryKey, data);
  const { view } = await mountPage(NotesPage, client);
  const field = openNotes(view);
  testing.fireEvent.change(field, { target: { value: "  " } });
  testing.fireEvent.blur(field);
  const unanswered = await nextPost();
  expect(unanswered.body).toEqual({ notes: null });
  serverContacts.set(A, contactHolding(null));
  await answerUnavailable(unanswered);
  await readAgain(client);
  await testing.waitFor(() =>
    expect([isTypedTextHeld(), isUnsaved()]).toEqual([false, false]),
  );
  client.clear();
});

test("a new custom field whose answer was lost is not added twice", async () => {
  const { client, view } = await mountField(CustomFieldsPage);
  const { addField, labelPlaceholder } = messages.contacts.customFields;
  const pressAdd = async () =>
    await pressWhenEnabled(() => view.getByRole("button", { name: addField }));
  await pressAdd();
  testing.fireEvent.change(view.getByPlaceholderText(labelPlaceholder), {
    target: { value: "Client number" },
  });
  await pressAdd();
  const unanswered = await nextPost();
  const { metadata } = v.parse(
    v.object({
      metadata: v.object({
        customFields: v.array(
          v.object({ id: v.string(), label: v.string(), value: v.string() }),
        ),
      }),
    }),
    unanswered.body,
  );
  // The save arrived, its answer did not.
  serverContacts.set(A, {
    ...contactHolding(null),
    metadata: { version: 1, ...metadata },
  });
  await answerUnavailable(unanswered);
  await readAgain(client);
  await testing.waitFor(() =>
    expect([isTypedTextHeld(), isUnsaved()]).toEqual([false, false]),
  );
  await pressAdd();
  expect((await nextPost(1)).body).toEqual(unanswered.body);
  await settlePosts(client);
  client.clear();
});

test("text left without a connection arrives once when it is back", async () => {
  const client = createClient();
  warmPage(client);
  const { view } = await mountPage(RealPage, client);
  try {
    onlineManager.setOnline(false);
    testing.fireEvent.click(
      view.getByRole("button", {
        name: `${messages.contacts.fields.firstName} Alice`,
      }),
    );
    testing.fireEvent.change(view.getByDisplayValue("Alice"), {
      target: { value: "left name" },
    });
    testing.fireEvent.change(openNotes(view), {
      target: { value: "left notes" },
    });
    view.unmount();
    await testing.waitFor(() =>
      expect(
        client
          .getMutationCache()
          .getAll()
          .map(({ state }) => state.isPaused),
      ).toEqual([true, true]),
    );
    expect(posts).toHaveLength(0);
    onlineManager.setOnline(true);
    await testing.act(async () => {
      await Promise.all([client.resumePausedMutations(), settlePosts(client)]);
    });
    expect(posts.map(({ body }) => body)).toEqual(
      expect.arrayContaining([
        { firstName: "left name" },
        { notes: "left notes" },
      ]),
    );
    expect(posts).toHaveLength(2);
  } finally {
    onlineManager.setOnline(true);
    client.clear();
  }
});

/** Alice's open contact, with a last name a colleague filled, changed under
 *  a draft and cleared again. */
const mountChangedUnderDraft = async (client: Client) => {
  warmPage(client);
  const { view, appRouter } = await mountPage(RealPage, client);
  const key = contactOptions(ORGANIZATION, A).queryKey;
  const lastNameArrives = async (lastName: string | null) =>
    await testing.act(async () => {
      client.setQueryData(
        key,
        (current) => current && { ...current, lastName },
      );
    });
  await lastNameArrives("Colleague");
  testing.fireEvent.click(
    await view.findByRole("button", {
      name: `${messages.contacts.fields.lastName} Colleague`,
    }),
  );
  testing.fireEvent.change(view.getByDisplayValue("Colleague"), {
    target: { value: "Unfinished" },
  });
  await lastNameArrives(null);
  // The page hears of the change a tick after the cache holds it.
  const conflict = await view.findByRole("alert");
  return { view, appRouter, conflict };
};

test("a field a colleague clears keeps the draft and never saves it unasked", async () => {
  const client = createClient();
  const { view, appRouter, conflict } = await mountChangedUnderDraft(client);
  const field = view.getByDisplayValue("Unfinished");
  expect(conflict.textContent).toContain(
    messages.clauses.saveConflictDescription,
  );
  // Neither leaving the field nor leaving the page chooses between the two.
  await testing.act(async () => testing.fireEvent.blur(field));
  expect(view.getByDisplayValue("Unfinished")).toBeDefined();
  await testing.act(async () => {
    appRouter.history.push(`/contacts/${B}`);
  });
  expect(
    await view.findByRole("alertdialog", {
      name: messages.common.leaveUnsavedTitle,
    }),
  ).toBeDefined();
  view.unmount();
  await testing.waitFor(() => expect(client.isMutating()).toBe(0));
  expect(posts).toHaveLength(0);
  client.clear();
});

test.each(["keepMyText", "takeTheirText"])(
  "a changed field is settled by the person's choice: %s",
  async (choice) => {
    const client = createClient();
    const { view } = await mountChangedUnderDraft(client);
    testing.fireEvent.click(
      view.getByRole("button", { name: messages.clauses[choice] }),
    );
    if (choice === "keepMyText") {
      expect((await nextPost()).body).toEqual({ lastName: "Unfinished" });
      await settlePosts(client);
    }
    await testing.waitFor(() =>
      expect(view.queryByDisplayValue("Unfinished") === null).toBe(true),
    );
    view.unmount();
    expect(posts).toHaveLength(choice === "keepMyText" ? 1 : 0);
    client.clear();
  },
);

const NEWER = "2026-01-01T09:00:00.000Z";
const NEWEST = "2026-01-01T10:00:00.000Z";

/** Alice's page with her first name changed to "Alicia" and being saved,
 *  while a colleague has saved `theirs` meanwhile. */
const saveFirstNameOver = async (
  client: Client,
  theirs: Partial<ContactData>,
) => {
  warmPage(client);
  const { view } = await mountPage(RealPage, client);
  const mine = client.getQueryData(contactOptions(ORGANIZATION, A).queryKey);
  if (!mine) {
    throw new Error("Expected the open contact");
  }
  const theirVersion = { ...mine, updatedAt: NEWER, ...theirs };
  serverContacts.set(A, theirVersion);
  testing.fireEvent.click(
    view.getByRole("button", {
      name: `${messages.contacts.fields.firstName} Alice`,
    }),
  );
  const field = view.getByDisplayValue("Alice");
  testing.fireEvent.change(field, { target: { value: "Alicia" } });
  testing.fireEvent.blur(field);
  const first = await nextPost();
  expect(first.expectedUpdatedAt).toBe(mine.updatedAt);
  const refuse = async (post: PendingPost) =>
    await testing.act(async () => post.response.resolve(changedAnswer()));
  return { view, first, refuse, theirVersion };
};

test("a change to another field meanwhile is read and the save repeated without asking", async () => {
  const client = createClient();
  const toast = spyOn(stellaToast, "add").mockReturnValue("notice");
  const { view, first, refuse, theirVersion } = await saveFirstNameOver(
    client,
    { lastName: "Colleague" },
  );
  await refuse(first);
  const second = await nextPost(1);
  expect(second.body).toEqual({ firstName: "Alicia" });
  expect(second.expectedUpdatedAt).toBe(NEWER);
  serverContacts.set(A, { ...theirVersion, firstName: "Alicia" });
  await settlePosts(client);
  for (const name of [
    `${messages.contacts.fields.firstName} Alicia`,
    `${messages.contacts.fields.lastName} Colleague`,
  ]) {
    expect(await view.findByRole("button", { name })).toBeDefined();
  }
  expect(view.queryByRole("alert")).toBeNull();
  expect(posts).toHaveLength(2);
  expect(toast).not.toHaveBeenCalled();
  view.unmount();
  client.clear();
});

test("a save that waited beside a read of its contact still settles a change made meanwhile", async () => {
  const client = createClient();
  warmPage(client);
  const { view } = await mountPage(RealPage, client);
  try {
    const key = contactOptions(ORGANIZATION, A).queryKey;
    const mine = client.getQueryData(key);
    if (!mine) {
      throw new Error("Expected the open contact");
    }
    const theirs = { ...mine, updatedAt: NEWER, lastName: "Colleague" };
    serverContacts.set(A, theirs);
    onlineManager.setOnline(false);
    testing.fireEvent.click(
      view.getByRole("button", {
        name: `${messages.contacts.fields.firstName} Alice`,
      }),
    );
    const field = view.getByDisplayValue("Alice");
    testing.fireEvent.change(field, { target: { value: "Alicia" } });
    testing.fireEvent.blur(field);
    // Both wait now; the client resumes reads only after the saves are done.
    const read = client.invalidateQueries({ queryKey: key });
    await testing.waitFor(() =>
      expect(client.getQueryState(key)?.fetchStatus).toBe("paused"),
    );
    expect(posts).toHaveLength(0);

    await testing.act(async () => onlineManager.setOnline(true));
    const first = await nextPost();
    await testing.act(async () => first.response.resolve(changedAnswer()));
    const second = await nextPost(1);
    expect(second.body).toEqual({ firstName: "Alicia" });
    expect(second.expectedUpdatedAt).toBe(NEWER);
    serverContacts.set(A, { ...theirs, firstName: "Alicia" });
    await settlePosts(client);
    await read;
    expect(
      await view.findByRole("button", {
        name: `${messages.contacts.fields.firstName} Alicia`,
      }),
    ).toBeDefined();
  } finally {
    onlineManager.setOnline(true);
    view.unmount();
    client.clear();
  }
});

test("a change to the saved field meanwhile shows both texts, and once more if it changes again", async () => {
  const client = createClient();
  const toast = spyOn(stellaToast, "add").mockReturnValue("notice");
  const { view, first, refuse, theirVersion } = await saveFirstNameOver(
    client,
    { firstName: "Alexandra" },
  );
  await refuse(first);
  expect((await view.findByRole("alert")).textContent).toContain("Alexandra");
  expect(view.getByDisplayValue("Alicia")).toBeDefined();
  expect(posts).toHaveLength(1);

  serverContacts.set(A, {
    ...theirVersion,
    firstName: "Alexa",
    updatedAt: NEWEST,
  });
  const keepMine = () =>
    testing.fireEvent.click(
      view.getByRole("button", { name: messages.clauses.keepMyText }),
    );
  keepMine();
  const second = await nextPost(1);
  expect(second.expectedUpdatedAt).toBe(NEWER);
  await refuse(second);
  await testing.waitFor(() =>
    expect(view.getByRole("alert").textContent).not.toContain("Alexandra"),
  );
  expect(view.getByDisplayValue("Alicia")).toBeDefined();
  expect(posts).toHaveLength(2);

  await testing.waitFor(() => expect(client.isMutating()).toBe(0));
  keepMine();
  const third = await nextPost(2);
  expect(third.expectedUpdatedAt).toBe(NEWEST);
  expect(third.body).toEqual({ firstName: "Alicia" });
  serverContacts.set(A, { ...theirVersion, firstName: "Alicia" });
  await settlePosts(client);
  expect(
    await view.findByRole("button", {
      name: `${messages.contacts.fields.firstName} Alicia`,
    }),
  ).toBeDefined();
  // The choice stands beside the field; nothing says it a second time.
  expect(toast).not.toHaveBeenCalled();
  view.unmount();
  client.clear();
});

test("a contact that keeps changing stops the save, says so and keeps the text", async () => {
  const client = createClient();
  const toast = spyOn(stellaToast, "add").mockReturnValue("notice");
  const { view, first, refuse } = await saveFirstNameOver(client, {});
  await refuse(first);
  await refuse(await nextPost(1));
  await refuse(await nextPost(2));
  await testing.waitFor(() => expect(client.isMutating()).toBe(0));
  expect(posts).toHaveLength(3);
  expect(await view.findByDisplayValue("Alicia")).toBeDefined();
  expect(toast).toHaveBeenCalledTimes(1);
  expect(toast.mock.calls.at(0)?.at(0)).toMatchObject({
    title: messages.contacts.changedMeanwhile,
  });
  testing.fireEvent.keyDown(view.getByDisplayValue("Alicia"), {
    key: "Escape",
  });
  view.unmount();
  expect(posts).toHaveLength(3);
  client.clear();
});

const FILLED = {
  notes: "Prefers email",
  emails: [{ address: "office@example.test", isPrimary: true, type: "work" }],
  phones: [{ number: "+420000000000", isPrimary: true, type: "office" }],
  metadata: {
    version: 1,
    dataBoxes: [{ id: "abc2345", isPrimary: true }],
    customFields: [{ id: "f1", label: "Reference", value: "R-17" }],
  },
  originatingAttorneyId: "user-1",
  originatingAttorney: { id: "user-1", name: "Ada Example", image: null },
} as const;

for (const type of CONTACT_TYPES) {
  test(`a member who may not change contacts reads a ${type} as plain facts`, async () => {
    const client = createClient();
    const data = {
      ...contact(A, null),
      ...FILLED,
      emails: [...FILLED.emails],
      phones: [...FILLED.phones],
      metadata: {
        ...FILLED.metadata,
        dataBoxes: [...FILLED.metadata.dataBoxes],
        customFields: [...FILLED.metadata.customFields],
      },
      originatingAttorneyId: toSafeId<"user">(FILLED.originatingAttorneyId),
      originatingAttorney: {
        ...FILLED.originatingAttorney,
        id: toSafeId<"user">(FILLED.originatingAttorney.id),
      },
      type,
      ...(type === "person"
        ? {
            firstName: "Alice",
            dateOfBirth: { precision: "month" as const, year: 1990, month: 4 },
            nationalityCodes: ["CZ"],
          }
        : { taxId: "CZ99000008", vatPayer: true, paymentTermDays: 14 }),
    } satisfies ContactData;
    serverContacts.set(A, data);
    client.setQueryData(contactOptions(ORGANIZATION, A).queryKey, data);
    const { view } = await mountPage(RealPage, client, "external");
    for (const fact of [
      "Prefers email",
      "office@example.test",
      "+420000000000",
      "abc2345",
      "R-17",
      "Ada Example",
      ...(type === "person"
        ? ["Alice", "April 1990", "Czechia"]
        : ["CZ99000008", messages.common.vatPayer, "14"]),
    ]) {
      expect(view.getByText(fact)).toBeDefined();
    }
    expect(view.queryAllByRole("button")).toHaveLength(0);
    expect(view.queryAllByRole("textbox")).toHaveLength(0);
    expect(view.queryAllByRole("combobox")).toHaveLength(0);
    view.unmount();
    expect(posts).toHaveLength(0);
    client.clear();
  });
}

test("a role that failed to refresh keeps the draft on the page", async () => {
  const client = createClient();
  warmPage(client);
  const { view } = await mountPage(RealPage, client);
  testing.fireEvent.click(
    view.getByRole("button", {
      name: `${messages.contacts.fields.firstName} Alice`,
    }),
  );
  testing.fireEvent.change(view.getByDisplayValue("Alice"), {
    target: { value: "Unfinished" },
  });
  // The role's read answers with an error here, as any unexpected read does.
  await testing.act(async () => {
    await client.refetchQueries({ queryKey: rootKeys.role });
  });
  expect(client.getQueryState(rootKeys.role)?.status).toBe("error");
  expect(view.getByDisplayValue("Unfinished")).toBeDefined();
  view.unmount();
  // Leaving saves the draft, as it does for any field.
  await nextPost();
  await settlePosts(client);
  client.clear();
});

test("the matters left out are counted without the ones on the page", async () => {
  const client = createClient();
  const data = {
    ...contact(A, null),
    partyCount: 3,
    partyMatters: [
      {
        id: toSafeId<"workspace">("00000000-0000-4000-8000-00000000000a"),
        name: "Lease of a flat",
        color: null,
        createdAt: "2026-01-01T00:00:00Z",
        roles: ["opposing_party"],
      },
    ],
  } satisfies ContactData;
  serverContacts.set(A, data);
  client.setQueryData(contactOptions(ORGANIZATION, A).queryKey, data);
  const { view } = await mountPage(RealPage, client);
  expect(view.getByText(/2 other matters/u)).toBeDefined();
  view.unmount();
  client.clear();
});

test("Add details hands the focus to the first field it brings", async () => {
  const client = createClient();
  warmPage(client);
  const { view } = await mountPage(RealPage, client);
  const button = view.getByRole("button", {
    name: messages.contacts.addDetails,
  });
  button.focus();
  testing.fireEvent.click(button);
  expect(document.activeElement).toBe(
    view.getByRole("button", {
      name: new RegExp(`^${messages.contacts.fields.prefix}`, "u"),
    }),
  );
  view.unmount();
  client.clear();
});

test("every remove button names what it removes", async () => {
  const client = createClient();
  const data = {
    ...contact(A, null),
    emails: [...FILLED.emails],
    phones: [...FILLED.phones],
    metadata: {
      ...FILLED.metadata,
      dataBoxes: [...FILLED.metadata.dataBoxes],
      customFields: [...FILLED.metadata.customFields],
    },
  } satisfies ContactData;
  serverContacts.set(A, data);
  client.setQueryData(contactOptions(ORGANIZATION, A).queryKey, data);
  const { view } = await mountPage(RealPage, client);
  for (const name of [
    "office@example.test",
    "+420000000000",
    "abc2345",
    "Reference",
  ]) {
    expect(view.getByRole("button", { name: `Remove ${name}` })).toBeDefined();
  }
  view.unmount();
  client.clear();
});
