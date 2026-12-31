import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";
import * as v from "valibot";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { PracticeJurisdiction } from "@/lib/jurisdictions";

GlobalRegistrator.register({
  url: "http://localhost:3000/admin",
});

const ORGANIZATION = "jurisdictions-card-org";
const ORGANIZATION_SETTINGS_CALLER = {
  organizationId: ORGANIZATION,
  userId: "user",
};

const changeSchema = v.strictObject({
  add: v.array(v.picklist(["CZ", "SK", "DE"])),
  remove: v.array(v.picklist(["CZ", "SK", "DE"])),
  primary: v.optional(v.picklist(["CZ", "SK", "DE"])),
});

type PendingWrite = {
  body: v.InferOutput<typeof changeSchema>;
  response: ReturnType<typeof Promise.withResolvers<Response>>;
};

const originalFetch = globalThis.fetch;
const writes: PendingWrite[] = [];
const server: { practiceJurisdictions: PracticeJurisdiction[] } = {
  practiceJurisdictions: [],
};
let settingsReads = 0;

const settingsBody = () => ({
  documentProcessingMode: "standard",
  matterNumberPattern: "{YYYY}-{NNN}",
  matterNumberPadding: 3,
  practiceJurisdictions: server.practiceJurisdictions,
  promptCachingEnabled: true,
  managedAIResidency: "eu",
  memoryExtractionEnabled: false,
  timeMinimumUnitMinutes: 6,
  timeEditWindowDays: 30,
  timeLockedThroughMonth: null,
  timeNarrativeRequired: false,
});

// The person sits in Czechia, so the list opens with the countries of this test.
Object.defineProperty(navigator, "languages", {
  configurable: true,
  value: ["en-CZ"],
});

globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path.endsWith("/api/auth/get-session")) {
      return Response.json({
        session: { userId: "user", activeOrganizationId: ORGANIZATION },
        user: { id: "user", email: "admin@example.com", name: "Admin" },
      });
    }
    if (request.method === "GET" && path.endsWith("/organization-settings")) {
      settingsReads += 1;
      return Response.json(settingsBody());
    }
    if (
      request.method === "POST" &&
      path.endsWith("/organization-settings/practice-jurisdictions")
    ) {
      const response = Promise.withResolvers<Response>();
      writes.push({
        body: v.parse(changeSchema, await request.json()),
        response,
      });
      return await response.promise;
    }
    throw new Error(`Unexpected request: ${request.method} ${request.url}`);
  },
  { preconnect: () => undefined },
);

const testing = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { organizationSettingsOptions } =
  await import("@/queries/organization-settings");
const { OrganizationJurisdictionsCard } = await import("./jurisdictions-card");

afterEach(() => {
  testing.cleanup();
  writes.length = 0;
  server.practiceJurisdictions = [];
  settingsReads = 0;
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const CZ: PracticeJurisdiction = { countryCode: "CZ", isPrimary: true };
const SK: PracticeJurisdiction = { countryCode: "SK", isPrimary: false };

// Lets queued work (a scoped mutation continuing, a refetch) reach the
// transport before asserting what was sent.
const drain = async () =>
  await testing.act(async () => await Promise.resolve());

const mountCard = async (role: "owner" | "member" = "owner") => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  await client.query(sessionOptions);
  client.setQueryData(roleOptions.queryKey, role);
  const view = testing.render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              activeOrganizationId: ORGANIZATION,
              email: "admin@example.com",
              id: "user",
              image: null,
              name: "Admin",
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <OrganizationJurisdictionsCard />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  await testing.waitFor(() => {
    expect(
      client.getQueryState(
        organizationSettingsOptions(ORGANIZATION_SETTINGS_CALLER).queryKey,
      )?.status,
    ).toBe("success");
  });
  // The countries wait behind the row's field, which names the chosen ones.
  const field = await view.findByRole("button", {
    name: /^Countries you practise in:/u,
  });
  testing.fireEvent.click(field);
  await view.findByRole("textbox");
  const countryButton = (name: RegExp) => {
    const button = testing
      .within(view.getByRole("dialog"))
      .getByText(name)
      .closest("button");
    if (!button) {
      throw new Error("Expected a country selection button");
    }
    return button;
  };
  return { client, view, countryButton, field };
};

const displayedSelection = (view: ReturnType<typeof testing.render>) =>
  testing
    .within(view.getByRole("dialog"))
    .getAllByRole("button", { pressed: true })
    .map((row) => ({
      name: row.textContent,
      isPrimary: row.getAttribute("aria-current") === "true",
    }));

const EXPECTED_DISPLAY = [
  { name: "CzechiaMain", isPrimary: true },
  { name: "SlovakiaSK", isPrimary: false },
];

const nextWrite = async (index: number) => {
  await testing.waitFor(() => expect(writes.length).toBeGreaterThan(index));
  const write = writes.at(index);
  if (!write) {
    throw new Error("Expected a pending practice-jurisdictions write");
  }
  return write;
};

// What the route does with a change: countries it does not name stay.
const applyChange = ({ add, remove, primary }: PendingWrite["body"]) => {
  const stored = server.practiceJurisdictions;
  const codes = new Set([
    ...stored
      .map(({ countryCode }) => countryCode)
      .filter((code) => !remove.some((removed) => removed === code)),
    ...add,
    ...(primary === undefined ? [] : [primary]),
  ]);
  const storedPrimary = stored.find(({ isPrimary }) => isPrimary)?.countryCode;
  const kept =
    storedPrimary !== undefined && codes.has(storedPrimary)
      ? storedPrimary
      : [...codes].at(0);
  server.practiceJurisdictions = [...codes].map((countryCode) => ({
    countryCode,
    isPrimary: countryCode === (primary ?? kept),
  }));
};

const commit = async (write: PendingWrite) =>
  await testing.act(async () => {
    applyChange(write.body);
    write.response.resolve(Response.json({ success: true }));
  });

const fail = async (write: PendingWrite) =>
  await testing.act(async () =>
    write.response.resolve(
      Response.json(
        { error: { code: "INTERNAL", message: "write failed" } },
        { status: 500 },
      ),
    ),
  );

type SettleOrder = "oldest-first" | "newest-first";
type FirstOutcome = "commits" | "fails";

// Settles whichever writes are on the wire, oldest or newest first, until
// none remain. Only the first write may fail; later ones commit.
const settleAll = async (order: SettleOrder, firstOutcome: FirstOutcome) => {
  const settled = new Set<PendingWrite>();
  for (;;) {
    const open = writes.filter((write) => !settled.has(write));
    const write = order === "oldest-first" ? open.at(0) : open.at(-1);
    if (!write) {
      return;
    }
    settled.add(write);
    if (write === writes.at(0) && firstOutcome === "fails") {
      await fail(write);
    } else {
      await commit(write);
    }
    await drain();
  }
};

const SCHEDULES: readonly (readonly [SettleOrder, FirstOutcome])[] = [
  ["oldest-first", "commits"],
  ["oldest-first", "fails"],
  ["newest-first", "commits"],
  ["newest-first", "fails"],
];

test.each(SCHEDULES)(
  "a selection made while the previous write is pending is sent after it (%s, first write %s)",
  async (order, firstOutcome) => {
    const { client, view, countryButton } = await mountCard();

    testing.fireEvent.click(countryButton(/^Czechia/u));
    const first = await nextWrite(0);
    expect(first.body).toEqual({ add: ["CZ"], remove: [] });

    testing.fireEvent.click(countryButton(/^Slovakia/u));
    await drain();
    // The newer selection waits for the earlier write to settle, and the
    // card shows it meanwhile.
    expect(writes).toHaveLength(1);
    expect(displayedSelection(view)).toEqual(EXPECTED_DISPLAY);

    const readsBefore = settingsReads;
    await settleAll(order, firstOutcome);
    await testing.waitFor(() =>
      expect(settingsReads).toBeGreaterThan(readsBefore),
    );
    await drain();

    // A refused country was reported and stays out: the next change names
    // only its own country.
    const expected: PracticeJurisdiction[] =
      firstOutcome === "commits" ? [CZ, SK] : [{ ...SK, isPrimary: true }];
    expect(writes.map((write) => write.body)).toEqual([
      { add: ["CZ"], remove: [] },
      { add: ["SK"], remove: [] },
    ]);
    expect(server.practiceJurisdictions).toEqual(expected);
    expect(
      client.getQueryData(
        organizationSettingsOptions(ORGANIZATION_SETTINGS_CALLER).queryKey,
      )?.practiceJurisdictions,
    ).toEqual(expected);
    for (const [name, countryCode] of [
      [/^Czechia/u, "CZ"],
      [/^Slovakia/u, "SK"],
    ] as const) {
      expect(countryButton(name).getAttribute("aria-pressed")).toBe(
        String(expected.some((stored) => stored.countryCode === countryCode)),
      );
    }
    client.clear();
  },
);

test("a change from an older list keeps the countries a colleague added", async () => {
  server.practiceJurisdictions = [CZ];
  const { client, view, countryButton } = await mountCard();
  server.practiceJurisdictions = [CZ, { countryCode: "DE", isPrimary: false }];

  testing.fireEvent.click(countryButton(/^Slovakia/u));
  const added = await nextWrite(0);
  expect(added.body).toEqual({ add: ["SK"], remove: [] });
  await commit(added);
  await testing.waitFor(() =>
    expect(countryButton(/^Germany/u).getAttribute("aria-pressed")).toBe(
      "true",
    ),
  );

  const makeMain = view.getByLabelText("Make main: Slovakia");
  makeMain.focus();
  testing.fireEvent.click(makeMain);
  expect(document.activeElement === countryButton(/^Slovakia/u)).toBe(true);
  const starred = await nextWrite(1);
  expect(starred.body).toEqual({ add: [], remove: [], primary: "SK" });
  await commit(starred);
  expect(server.practiceJurisdictions).toEqual([
    { countryCode: "CZ", isPrimary: false },
    { countryCode: "DE", isPrimary: false },
    { countryCode: "SK", isPrimary: true },
  ]);
  await drain();
  client.clear();
});

test("the field names the chosen countries, the primary one first", async () => {
  server.practiceJurisdictions = [{ countryCode: "SK", isPrimary: false }, CZ];
  const { client, field } = await mountCard();
  expect(field.textContent).toBe("Czechia and Slovakia");
  expect(testing.screen.queryByLabelText("Make main: Czechia")).toBeNull();
  client.clear();
});

test("the card keeps the newest selection while the older write's refetch lands", async () => {
  const { client, view, countryButton } = await mountCard();
  testing.fireEvent.click(countryButton(/^Czechia/u));
  const first = await nextWrite(0);
  testing.fireEvent.click(countryButton(/^Slovakia/u));
  await drain();

  const readsBefore = settingsReads;
  await commit(first);
  const second = await nextWrite(1);
  // The older write's refetch returns the older value ([CZ]) while the newer
  // write is still in flight.
  await testing.waitFor(() =>
    expect(settingsReads).toBeGreaterThan(readsBefore),
  );
  await drain();
  expect(
    client.getQueryData(
      organizationSettingsOptions(ORGANIZATION_SETTINGS_CALLER).queryKey,
    )?.practiceJurisdictions,
  ).toEqual([CZ]);
  expect(displayedSelection(view)).toEqual(EXPECTED_DISPLAY);

  await commit(second);
  await drain();
  client.clear();
});

test("members without organizationSettings update permission cannot edit jurisdictions", async () => {
  const { client, countryButton } = await mountCard("member");
  const czButton = countryButton(/^Czechia/u);
  expect(czButton.getAttribute("aria-disabled")).toBe("true");
  testing.fireEvent.click(czButton);
  await drain();
  expect(writes).toHaveLength(0);
  client.clear();
});

test("the field counts more countries and reads every name aloud", async () => {
  server.practiceJurisdictions = [
    { countryCode: "SK", isPrimary: false },
    CZ,
    { countryCode: "DE", isPrimary: false },
  ];
  const { client, field } = await mountCard();
  expect(field.textContent).toBe("Czechia and Slovakia +1");
  expect(field.getAttribute("aria-label")).toContain("Germany");
  client.clear();
});
