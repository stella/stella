import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import { CAPABILITY_REQUEST_HEADER } from "@stll/api-contract/capability-request";
import type { OrganizationDataBoxesResponse } from "@stll/api-contract/data-box";
import type { CountryCode } from "@stll/country-codes";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/admin/general" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { IntlProvider } = await import("use-intl");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { PendingTextIntlScope } = await import("@/components/pending-text");
const { roleOptions } = await import("@/lib/auth-queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { allCorrespondenceQueryRoot } =
  await import("@/lib/resource-query-roots.logic");
const { organizationSettingsOptions } =
  await import("@/queries/organization-settings");
const { landOnSetting } =
  await import("@/routes/_protected.settings/-components/settings-shell/setting-landing");
const { OrganizationDataBoxesSection } = await import("./data-boxes-card");

const USER = {
  activeOrganizationId: "data-box-admin-organization",
  id: "data-box-admin",
  email: "admin@example.test",
  image: null,
  name: "Admin",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const BOXES_PATH = "/v1/organization-settings/correspondence/data-boxes";
const CORRESPONDENCE_KEY = [...allCorrespondenceQueryRoot(), "fixture"];
const clients: InstanceType<typeof QueryClient>[] = [];

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) {
    client.clear();
  }
  globalThis.fetch = originalFetch;
});
afterAll(async () => await unregisterDomEnvironment());

const SETTINGS_PATH = "/v1/organization-settings";

type MountOptions = {
  countries?: readonly CountryCode[];
  loseReply?: boolean;
  /** The boxes stored, or a read of them that fails. */
  stored?: readonly string[] | "unreadable";
};

const mount = async ({
  countries = ["CZ"],
  loseReply = false,
  stored = ["abc1234"],
}: MountOptions = {}) => {
  let reads = 0;
  const practice = { countries };
  const boxIds = new Set(stored === "unreadable" ? [] : stored);
  const writes: { method: string; path: string; capability: string | null }[] =
    [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(
        input instanceof Request
          ? input
          : new URL(String(input), "http://localhost:3000"),
        init,
      );
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/auth/get-session")) {
        return Response.json({
          session: {
            userId: USER.id,
            activeOrganizationId: USER.activeOrganizationId,
          },
          user: { id: USER.id, email: USER.email, name: USER.name },
        });
      }
      if (pathname === SETTINGS_PATH && request.method === "GET") {
        return Response.json({
          practiceJurisdictions: practice.countries.map(
            (countryCode, index) => ({ countryCode, isPrimary: index === 0 }),
          ),
        });
      }
      if (pathname === BOXES_PATH && request.method === "POST") {
        const body: unknown = await request.json();
        if (
          typeof body !== "object" ||
          body === null ||
          !("boxId" in body) ||
          typeof body.boxId !== "string"
        ) {
          return panic("Expected a data-box ID request");
        }
        boxIds.add(body.boxId);
      } else if (
        pathname.startsWith(`${BOXES_PATH}/`) &&
        request.method === "DELETE"
      ) {
        boxIds.delete(pathname.slice(`${BOXES_PATH}/`.length));
      } else if (pathname !== BOXES_PATH || request.method !== "GET") {
        return panic("Unexpected data-box settings request", pathname);
      }
      if (request.method !== "GET") {
        writes.push({
          method: request.method,
          path: pathname,
          capability: request.headers.get(CAPABILITY_REQUEST_HEADER),
        });
        if (loseReply) {
          throw new TypeError("Failed to fetch");
        }
      } else {
        reads += 1;
        if (stored === "unreadable") {
          return Response.json({ message: "Unavailable" }, { status: 503 });
        }
      }
      return Response.json({
        boxIds: [...boxIds],
      } satisfies OrganizationDataBoxesResponse);
    },
    { preconnect: () => undefined },
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  await client.query(sessionOptions);
  client.setQueryData(roleOptions.queryKey, "owner");
  client.setQueryData(CORRESPONDENCE_KEY, { revision: 1 });
  const view = render(
    <QueryClientProvider client={client}>
      <AuthenticatedUserProvider user={USER}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <PendingTextIntlScope formattingLocale="en">
            <FormattingProvider locale="en" timeZone="UTC">
              <OrganizationDataBoxesSection />
            </FormattingProvider>
          </PendingTextIntlScope>
        </IntlProvider>
      </AuthenticatedUserProvider>
    </QueryClientProvider>,
  );
  const settled = async () =>
    await waitFor(() => {
      expect(reads).toBeGreaterThan(0);
      expect(client.isFetching()).toBe(0);
    });
  /** The saved countries as the page reads them after a save. */
  const saveCountries = async (next: readonly CountryCode[]) => {
    practice.countries = next;
    await client.invalidateQueries({
      queryKey: organizationSettingsOptions({
        organizationId: USER.activeOrganizationId,
        userId: USER.id,
      }).queryKey,
    });
  };
  return { view, client, writes, reads: () => reads, saveCountries, settled };
};

test("data-box settings validate IDs and declare writes while refreshing correspondence", async () => {
  const { view, client, writes, reads } = await mount();
  await openDataBoxes(view);
  expect(await view.findByText("abc1234")).toBeDefined();
  const input = view.getByLabelText(
    messages.contacts.communication.dataBoxPlaceholder,
  );
  const add = view.getByRole("button", { name: messages.common.add });
  fireEvent.change(input, { target: { value: "inv!lid" } });
  fireEvent.click(add);
  const error = view.getByText(
    messages.settings.organization.dataBoxes.invalid,
  );
  expect(input.getAttribute("aria-describedby")).toBe(error.id);
  expect(writes).toEqual([]);
  // A local validation refusal must allow an immediate corrected submission.
  expect(input.closest("fieldset")?.disabled).toBe(false);
  fireEvent.change(input, { target: { value: "NEWBOX1" } });
  fireEvent.click(add);
  expect(await view.findByText("newbox1")).toBeDefined();
  // The save itself reads once; the live event for it is not delivered here.
  expect(reads()).toBe(2);
  expect(writes).toEqual([
    {
      method: "POST",
      path: BOXES_PATH,
      capability: "organization-settings.correspondence.data-boxes.create",
    },
  ]);
  await waitFor(() =>
    expect(client.getQueryState(CORRESPONDENCE_KEY)?.isInvalidated).toBe(true),
  );
  client.setQueryData(CORRESPONDENCE_KEY, { revision: 2 });
  fireEvent.click(
    view.getByRole("button", {
      name: messages.settings.organization.dataBoxes.remove.replace(
        "{address}",
        "newbox1",
      ),
    }),
  );
  await waitFor(() => expect(view.queryByText("newbox1") === null).toBe(true));
  expect(writes.at(1)).toEqual({
    method: "DELETE",
    path: `${BOXES_PATH}/newbox1`,
    capability: "organization-settings.correspondence.data-boxes.delete",
  });
  await waitFor(() =>
    expect(client.getQueryState(CORRESPONDENCE_KEY)?.isInvalidated).toBe(true),
  );
});

test("a data box added without an answer shows after one read, with its correspondence", async () => {
  const { view, client, writes, reads } = await mount({ loseReply: true });
  await openDataBoxes(view);
  await view.findByText("abc1234");
  fireEvent.change(
    view.getByLabelText(messages.contacts.communication.dataBoxPlaceholder),
    { target: { value: "newbox1" } },
  );
  fireEvent.click(view.getByRole("button", { name: messages.common.add }));
  expect(await view.findByText("newbox1")).toBeDefined();
  await waitFor(() => expect(client.isMutating()).toBe(0));
  expect(writes).toHaveLength(1);
  expect(reads()).toBe(2);
  expect(client.getQueryState(CORRESPONDENCE_KEY)?.isInvalidated).toBe(true);
});

const section = { name: messages.settings.organization.dataBoxes.title };
const openDataBoxes = async (
  view: Awaited<ReturnType<typeof mount>>["view"],
  count = 1,
) => {
  const name = count === 0 ? section.name : `${section.name} ${count}`;
  const button = await view.findByRole("button", { name });
  expect(button.getAttribute("aria-expanded")).toBe("false");
  const stop = landOnSetting({
    content: view.container,
    titles: [section.name],
  });
  try {
    expect(document.activeElement === button).toBe(true);
  } finally {
    stop();
  }
  fireEvent.click(button);
  await waitFor(() =>
    expect(button.getAttribute("aria-expanded")).toBe("true"),
  );
  expect(
    view.getByText(messages.settings.organization.dataBoxes.description),
  ).toBeDefined();
};

test("the section follows the saved countries: Czechia brings it, leaving Czechia takes it away", async () => {
  const { view, settled, saveCountries } = await mount({
    countries: ["DE"],
    stored: [],
  });
  await settled();
  expect(view.container.textContent).toBe("");
  await saveCountries(["DE", "CZ"]);
  await openDataBoxes(view, 0);
  expect(
    view.getByLabelText(messages.contacts.communication.dataBoxPlaceholder),
  ).toBeDefined();
  await saveCountries(["DE"]);
  await waitFor(() => expect(view.container.textContent).toBe(""));
});

test("an organization that has chosen no country and has no box gets no section", async () => {
  const { view, settled } = await mount({ countries: [], stored: [] });
  await settled();
  expect(view.container.textContent).toBe("");
});

test("saved boxes stay in sight outside Czechia", async () => {
  const { view } = await mount({ countries: ["DE"] });
  await openDataBoxes(view);
  expect(await view.findByText("abc1234")).toBeDefined();
});

test.each([[["CZ"]], [["DE"]], [[]]] as const)(
  "boxes that cannot be read are reported, never taken for none (%p)",
  async (countries) => {
    const { view } = await mount({ countries, stored: "unreadable" });
    expect(await view.findByRole("button", section)).toBeDefined();
    expect(
      await view.findByRole("button", { name: messages.common.retry }),
    ).toBeDefined();
  },
);
