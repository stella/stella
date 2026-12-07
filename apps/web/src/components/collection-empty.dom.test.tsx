import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();

const { createRef } = await import("react");
const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { CollectionEmpty } = await import("./collection-empty");
const { toSearchQuery } = await import("./collection-empty.logic");
const { EmptyScreen } = await import("./empty-screen");
const messages = (await import("@/i18n/langs/en.json")).default;

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

const MISS_QUERY = "zzz-nomatch-1130";
const noMatchesLine = (query: string) =>
  messages.search.noResults.replace("{query}", () => query);

// The contacts page's first-use screen, as the page passes it.
const firstUseScreen = (
  <EmptyScreen
    description={messages.contacts.emptyDescription}
    primaryAction={{ label: messages.contacts.newContact, onClick: () => {} }}
    title={messages.contacts.emptyTitle}
  />
);

const renderPage = ({
  query,
  filtersActive = false,
}: {
  query: string;
  filtersActive?: boolean;
}) => {
  const clearSearch = mock(() => {});
  const clearFilters = mock(() => {});
  const field = createRef<HTMLInputElement>();
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <input aria-label="Search" dir="ltr" ref={field} type="search" />
      <CollectionEmpty
        filters={{ active: filtersActive, onClear: clearFilters }}
        layout="page"
        noRecords={firstUseScreen}
        search={{ query: toSearchQuery(query), onClear: clearSearch, field }}
      />
    </IntlProvider>,
  );
  return { view, clearSearch, clearFilters };
};

test("a search that matches nothing names the query and offers to clear it, never the first-use copy", () => {
  const { view, clearSearch } = renderPage({ query: `  ${MISS_QUERY} ` });
  expect(view.getByRole("status").textContent).toBe(noMatchesLine(MISS_QUERY));
  expect(view.queryByText(messages.contacts.emptyTitle)).toBeNull();
  expect(view.queryByText(messages.contacts.emptyDescription)).toBeNull();
  fireEvent.click(
    view.getByRole("button", { name: messages.common.clearSearch }),
  );
  expect(clearSearch).toHaveBeenCalledTimes(1);
  // The owner hands focus back to the field for the next query.
  expect(document.activeElement === view.getByRole("searchbox")).toBe(true);
});

test("a search miss under active filters still answers the search first", () => {
  const { view } = renderPage({ query: MISS_QUERY, filtersActive: true });
  expect(view.getByRole("status").textContent).toBe(noMatchesLine(MISS_QUERY));
  expect(
    view.queryByRole("button", { name: messages.common.clearFilters }),
  ).toBeNull();
});

test("filters that hide every record say so and offer to clear them", () => {
  const { view, clearFilters } = renderPage({ query: "", filtersActive: true });
  expect(view.getByRole("status").textContent).toBe(
    messages.workspaces.views.noFilterResults,
  );
  expect(view.queryByText(messages.contacts.emptyTitle)).toBeNull();
  fireEvent.click(
    view.getByRole("button", { name: messages.common.clearFilters }),
  );
  expect(clearFilters).toHaveBeenCalledTimes(1);
});

test("an empty collection with nothing narrowing it shows its first-use screen", () => {
  const { view } = renderPage({ query: "   " });
  expect(view.getByText(messages.contacts.emptyTitle)).toBeDefined();
  expect(view.getByText(messages.contacts.emptyDescription)).toBeDefined();
  expect(view.queryByText(noMatchesLine(""))).toBeNull();
  expect(
    view.queryByRole("button", { name: messages.common.clearSearch }),
  ).toBeNull();
});

test("an empty list row says the same things inside a list", () => {
  const clearSearch = mock(() => {});
  const renderRow = (query: string) =>
    render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <ul>
          <CollectionEmpty
            filters={null}
            layout="list"
            noRecords={messages.settings.organization.dictation.empty}
            search={{
              query: toSearchQuery(query),
              onClear: clearSearch,
              field: null,
            }}
          />
        </ul>
      </IntlProvider>,
    );

  const miss = renderRow(MISS_QUERY);
  const missRow = miss.container.querySelector('[data-slot="list-empty"]');
  expect(missRow?.tagName).toBe("LI");
  expect(miss.getByRole("status").textContent).toBe(noMatchesLine(MISS_QUERY));
  expect(
    miss.queryByText(messages.settings.organization.dictation.empty),
  ).toBeNull();
  fireEvent.click(
    miss.getByRole("button", { name: messages.common.clearSearch }),
  );
  expect(clearSearch).toHaveBeenCalledTimes(1);
  cleanup();

  const none = renderRow("");
  const noneRow = none.container.querySelector('[data-slot="list-empty"]');
  expect(noneRow?.textContent).toBe(
    messages.settings.organization.dictation.empty,
  );
  expect(none.queryByRole("button")).toBeNull();
});
