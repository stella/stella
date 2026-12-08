import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, jest, test } from "bun:test";

import { MAX_ORGANIZATION_DICTATION_TERMS } from "@stll/api-contract/dictation-vocabulary";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

import type { WebApiRoutes } from "@/lib/api-contract";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/organization",
  width: 1280,
});

const previousFetch = globalThis.fetch;
const testing = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { DictationVocabularyCard } = await import("./dictation-vocabulary-card");

type VocabularyPage =
  WebApiRoutes["organization-settings"]["dictation-vocabulary"]["get"]["response"][200];

const user = {
  activeOrganizationId: "00000000-0000-7000-8000-00000000ffff",
  id: "00000000-0000-7000-8000-00000000fffe",
  email: "reader@example.test",
  image: null,
  name: "Reader",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

const word = (id: string, term: string): VocabularyPage["items"][number] => ({
  id: toSafeId<"dictationVocabularyTerm">(id),
  term,
  createdAt: "2026-10-01T09:00:00.000Z",
});

const WORDS = [
  word("00000000-0000-7000-8000-0000000000d1", "Kroupa"),
  word("00000000-0000-7000-8000-0000000000d2", "Vinohrady"),
];

/** The `search` each list read carried; null for none. */
const sentSearches: (string | null)[] = [];
const unexpected: string[] = [];
const clients: InstanceType<typeof QueryClient>[] = [];

const serve = () => {
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (
        url.pathname.endsWith("/organization-settings/dictation-vocabulary") &&
        request.method === "GET"
      ) {
        const search = url.searchParams.get("search");
        sentSearches.push(search);
        const items = WORDS.filter(
          ({ term }) =>
            search === null ||
            term.toLowerCase().includes(search.toLowerCase()),
        );
        const page: VocabularyPage = {
          items,
          nextCursor: null,
          total: WORDS.length,
          matching: items.length,
          max: MAX_ORGANIZATION_DICTATION_TERMS,
        };
        return Response.json(page);
      }
      unexpected.push(`${request.method} ${url.pathname}`);
      return Response.json(
        { message: `Unexpected dictation test request: ${url.pathname}` },
        { status: 500 },
      );
    },
    { preconnect: previousFetch.preconnect },
  );
};

afterEach(() => {
  testing.cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  globalThis.fetch = previousFetch;
  sentSearches.length = 0;
  unexpected.length = 0;
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

const openCard = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  clients.push(client);
  client.setQueryData(roleOptions.queryKey, "owner");
  return testing.render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AuthenticatedUserProvider user={user}>
          <DictationVocabularyCard />
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
};

type Ui = ReturnType<typeof openCard>;

const searchBox = (ui: Ui) =>
  ui.getByRole("searchbox", {
    name: messages.settings.organization.dictation.searchPlaceholder,
  });

const inputValue = (element: Element) =>
  element instanceof HTMLInputElement ? element.value : null;

const shownWords = (ui: Ui) =>
  WORDS.filter(({ term }) => ui.queryByText(term) !== null).map(
    ({ term }) => term,
  );

const missLine = (query: string) =>
  messages.search.noResults.replace("{query}", () => query);

const type = async (ui: Ui, value: string) => {
  await testing.act(async () => {
    testing.fireEvent.change(searchBox(ui), { target: { value } });
  });
};

/** Runs `steps` on a fake clock, then lets every pending debounce run out. */
const onFakeClock = async (steps: () => Promise<void>) => {
  jest.useFakeTimers();
  try {
    await steps();
    await testing.act(async () => {
      jest.advanceTimersByTime(1000);
      await Promise.resolve();
    });
  } finally {
    restoreRealTimers();
  }
};

test("Clear search drops the search still waiting out its debounce", async () => {
  serve();
  const ui = openCard();
  await testing.waitFor(() =>
    expect(shownWords(ui)).toEqual(["Kroupa", "Vinohrady"]),
  );

  await onFakeClock(async () => {
    await type(ui, "arbitration");
  });
  await testing.waitFor(() =>
    expect(ui.queryByText(missLine("arbitration")) === null).toBe(false),
  );

  // A new query is typed, and Clear search is pressed before it settles.
  await onFakeClock(async () => {
    await type(ui, "Kroupa");
    const emptyState = ui.container.querySelector("[data-collection-empty]");
    const clear = testing
      .within(emptyState instanceof HTMLElement ? emptyState : ui.container)
      .getByRole("button", { name: messages.common.clearSearch });
    await testing.act(async () => {
      testing.fireEvent.click(clear);
    });
  });

  await testing.waitFor(() =>
    expect(shownWords(ui)).toEqual(["Kroupa", "Vinohrady"]),
  );
  expect(inputValue(searchBox(ui))).toBe("");
  expect(document.activeElement === searchBox(ui)).toBe(true);
  // The typed "Kroupa" never reached the server.
  expect(sentSearches.slice(0, 2)).toEqual([null, "arbitration"]);
  expect(sentSearches.includes("Kroupa")).toBe(false);
  expect(unexpected).toEqual([]);
});
