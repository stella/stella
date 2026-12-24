import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { deferred } from "@stll/test-kit";
import { PlusIcon } from "@stll/ui/icons";

GlobalRegistrator.register();

const { createRef, useRef, useState } = await import("react");
const { cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");
const { Menu, MenuItem, MenuPopup, MenuTrigger } =
  await import("@stll/ui/menu");
const { IntlProvider } = await import("use-intl");
const { CollectionEmpty } = await import("./collection-empty");
const { toSearchQuery } = await import("./collection-empty.logic");
const { detached } = await import("@/lib/detached");
const { EmptyScreen } = await import("./empty-screen");
const { AgendaPreview, ContactsPreview, InvoicesPreview } =
  await import("./empty-screen-scenes");
const { FormattingProvider } = await import("@/i18n/formatting-context");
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
    icon={PlusIcon}
    onClick={() => {}}
    label={messages.contacts.emptyTitle}
    preview={<ContactsPreview />}
  />
);

const renderPage = ({
  query,
  filtersActive = false,
  elsewhere = null,
}: {
  query: string;
  filtersActive?: boolean;
  elsewhere?: ReactNode;
}) => {
  const clearSearch = mock(() => {});
  const clearFilters = mock(() => {});
  const field = createRef<HTMLInputElement>();
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <input aria-label="Search" dir="ltr" ref={field} type="search" />
      <CollectionEmpty
        elsewhere={elsewhere}
        filters={{ active: filtersActive, onClear: clearFilters }}
        layout="page"
        noRecords={firstUseScreen}
        search={{ query: toSearchQuery(query), onClear: clearSearch, field }}
      />
    </IntlProvider>,
  );
  return { view, clearSearch, clearFilters };
};

test("a page never used yet shows an example that answers a press, with the action that starts it", () => {
  const { view } = renderPage({ query: "" });
  // Its people are nobody's records, and the group's name says so.
  const example = within(
    view.getByRole("group", { name: messages.common.emptyScreen.example }),
  );
  const person = (name: string) => example.getByRole("button", { name });
  expect(person("Eva Svobodová").getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(person("Lukas Weber"));
  expect(person("Lukas Weber").getAttribute("aria-pressed")).toBe("true");
  expect(person("Eva Svobodová").getAttribute("aria-pressed")).toBe("false");
  expect(
    view.getByRole("button", { name: messages.contacts.emptyTitle }),
  ).toBeTruthy();
});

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

const ELSEWHERE_TEXT = "Hits from the rest of the workspace";

test("a search miss lists what the search finds elsewhere below the miss line", () => {
  const { view, clearSearch } = renderPage({
    query: MISS_QUERY,
    elsewhere: <p>{ELSEWHERE_TEXT}</p>,
  });
  expect(view.getByRole("status").textContent).toBe(noMatchesLine(MISS_QUERY));
  // The miss line leads; the hits from elsewhere follow it.
  const text = view.container.textContent;
  expect(text.indexOf(noMatchesLine(MISS_QUERY))).toBeLessThan(
    text.indexOf(ELSEWHERE_TEXT),
  );
  expect(view.queryByText(messages.contacts.emptyTitle)).toBeNull();
  fireEvent.click(
    view.getByRole("button", { name: messages.common.clearSearch }),
  );
  expect(clearSearch).toHaveBeenCalledTimes(1);
});

test("records hidden only by filters never show search hits from elsewhere", () => {
  const { view } = renderPage({
    query: "",
    filtersActive: true,
    elsewhere: <p>{ELSEWHERE_TEXT}</p>,
  });
  expect(view.queryByText(ELSEWHERE_TEXT)).toBeNull();
});

test("an inline search miss lists hits from elsewhere; inline filters alone do not", () => {
  const renderInline = (query: string, filtersActive: boolean) =>
    render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <CollectionEmpty
          elsewhere={<p>{ELSEWHERE_TEXT}</p>}
          filters={{ active: filtersActive, onClear: () => {} }}
          layout="inline"
          noRecords="Nothing yet"
          search={{
            query: toSearchQuery(query),
            onClear: () => {},
            field: null,
          }}
        />
      </IntlProvider>,
    );
  expect(
    renderInline(MISS_QUERY, false).getByText(ELSEWHERE_TEXT),
  ).toBeDefined();
  cleanup();
  expect(renderInline("", true).queryByText(ELSEWHERE_TEXT)).toBeNull();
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

test("an empty collection says what the page is for and offers one action", () => {
  const { view } = renderPage({ query: "   " });
  expect(
    view.getByRole("heading", { name: messages.contacts.emptyDescription }),
  ).toBeDefined();
  // The example's own buttons act on the example alone.
  const example = view.getByRole("group", {
    name: messages.common.emptyScreen.example,
  });
  expect(
    view
      .getAllByRole("button")
      .filter((button) => !example.contains(button))
      .map(({ textContent }) => textContent),
  ).toEqual([messages.contacts.emptyTitle]);
  expect(view.queryByText(noMatchesLine(""))).toBeNull();
  expect(
    view.queryByRole("button", { name: messages.common.clearSearch }),
  ).toBeNull();
});

const renderScene = (scene: ReactNode) =>
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        {scene}
      </FormattingProvider>
    </IntlProvider>,
  );

test("ticking off the example's week keeps the keyboard on the next answer", () => {
  const { container } = renderScene(<AgendaPreview />);
  const presses: string[] = [];
  const control = container.querySelector<HTMLElement>(
    '[data-slot="checkbox"]',
  );
  control?.focus();
  // Three tasks, then the way back to the first.
  for (let press = 0; press < 4; press += 1) {
    const { activeElement } = document;
    const focused = activeElement instanceof HTMLElement ? activeElement : null;
    presses.push(focused?.dataset["slot"] ?? "nowhere");
    expect(focused?.closest("[inert]") ?? null).toBeNull();
    fireEvent.click(focused ?? document.body);
  }
  expect(presses).toEqual(["checkbox", "checkbox", "checkbox", "button"]);
  expect(document.activeElement === control).toBe(true);
});

test("an entry left off the example invoice is left out for a screen reader too", () => {
  const { container } = renderScene(<InvoicesPreview />);
  const left = () => container.querySelectorAll("[inert]").length;
  expect(left()).toBe(1);
  for (const entry of container.querySelectorAll("label")) {
    if (entry.querySelector('[aria-checked="true"]') !== null) {
      fireEvent.click(entry);
    }
  }
  expect(left()).toBe(3);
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

const nextFrame = async () => {
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => {
      resolve();
    });
  });
};

// A row that shows whatever the search, ahead of the ones it narrows (as a
// picker's "all" choice does), so the cleared list moves the rows under the
// menu's highlight.
const STANDING_ROW = "All rows";
const MENU_ROWS = ["Row A", "Row B", "Row C"];

// The cleared list commits only once the test releases it, as a deferred or
// transitioned search does: after the click, past any timer or frame a clear
// could wait out.
const DeferredMenu = ({ listCleared }: { listCleared: Promise<void> }) => {
  const field = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState(MISS_QUERY);
  return (
    <Menu open>
      <MenuTrigger aria-label="Open" />
      <MenuPopup
        header={
          <input aria-label="Search" dir="ltr" ref={field} type="search" />
        }
      >
        <MenuItem>{STANDING_ROW}</MenuItem>
        {query === "" ? (
          MENU_ROWS.map((row) => <MenuItem key={row}>{row}</MenuItem>)
        ) : (
          <CollectionEmpty
            filters={null}
            layout="menu"
            noRecords="No rows"
            search={{
              query: toSearchQuery(query),
              onClear: () => {
                detached(
                  (async () => {
                    await listCleared;
                    setQuery("");
                  })(),
                  "collection-empty.deferred-clear",
                );
              },
              field,
            }}
          />
        )}
      </MenuPopup>
    </Menu>
  );
};

test("a menu's Clear search keeps focus in the field while the cleared list commits later", async () => {
  const listCleared = deferred();
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <DeferredMenu listCleared={listCleared.promise} />
    </IntlProvider>,
  );
  const clear = await waitFor(() =>
    view.getByRole("menuitem", { name: messages.common.clearSearch }),
  );
  const field = view.getByRole("searchbox", { name: "Search" });
  field.focus();
  fireEvent.keyDown(field, { key: "ArrowDown" });
  const standing = view.getByRole("menuitem", { name: STANDING_ROW });
  await waitFor(() => expect(document.activeElement === standing).toBe(true));
  fireEvent.keyDown(standing, { key: "ArrowDown" });
  await waitFor(() => expect(document.activeElement === clear).toBe(true));
  fireEvent.keyDown(clear, { key: "Enter" });
  await nextFrame();
  expect(document.activeElement === field).toBe(true);

  listCleared.resolve();
  await waitFor(() => expect(view.queryByText("Row A") === null).toBe(false));
  // A row would take focus on the next frame.
  await nextFrame();
  expect(document.activeElement === field).toBe(true);
  expect(view.queryByRole("menu") === null).toBe(false);
});
