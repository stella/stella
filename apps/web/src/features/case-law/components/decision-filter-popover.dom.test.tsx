import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:3000/law/cases" });
const { act, cleanup, fireEvent, render, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { DecisionFilterPopover } = await import("./decision-filter-popover");
const { default: messages } = await import("@/i18n/langs/en.json");
const { panic } = await import("better-result");
const { unregisterDomEnvironment } =
  await import("@stll/property-testing/dom-environment");

afterEach(async () => {
  await act(async () => cleanup());
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

type Rail = Parameters<typeof DecisionFilterPopover>[0]["rail"];

const READY_RAIL: Rail = {
  type: "ready",
  facets: {
    courtTiers: [
      {
        tier: "other",
        courts: Array.from({ length: 12 }, (_, index) => ({
          value: `Court ${index + 1}`,
          count: 10,
        })),
      },
    ],
    year: [],
    decisionType: [],
    language: [],
    source: [],
  },
};

const popover = ({
  court,
  rail,
  selected,
}: {
  court: string | undefined;
  rail: Rail;
  selected: unknown[];
}) => (
  <IntlProvider locale="en" messages={messages}>
    <FormattingProvider locale="en-US" timeZone="UTC">
      <DecisionFilterPopover
        activeFilterCount={court === undefined ? 0 : 1}
        dateRange={{}}
        rail={rail}
        selection={{
          court,
          lang: undefined,
          sourceId: undefined,
          type: undefined,
        }}
        onDateRangeChange={() => {}}
        onSelect={(key, value) => {
          selected.push({ key, value });
        }}
      />
    </FormattingProvider>
  </IntlProvider>
);

const renderFilter = (court?: string, rail: Rail = READY_RAIL) => {
  const selected: unknown[] = [];
  const rendered = render(popover({ court, rail, selected }));
  fireEvent.click(rendered.getByRole("button", { name: /^Filters/u }));
  return {
    ...rendered,
    selected,
    rerenderWith: (next: Rail) => {
      rendered.rerender(popover({ court, rail: next, selected }));
    },
  };
};

test("the web court list retains collapsed tiers, row limits and show-all without an inner search or scroll box", () => {
  const view = renderFilter();
  const tier = view.getByRole("button", { name: "Other courts" });
  expect(tier.getAttribute("aria-expanded")).toBe("false");
  expect(view.queryByRole("radio")).toBeNull();
  expect(view.queryByRole("searchbox")).toBeNull();
  const courtSection = tier.closest("section");
  expect(courtSection).not.toBeNull();
  expect(
    courtSection?.querySelector('[data-slot="scroll-area-viewport"]'),
  ).toBeNull();
  fireEvent.click(tier);
  const list = view.getByRole("list", { name: "Other courts" });
  expect(within(list).getAllByRole("radio")).toHaveLength(8);
  fireEvent.click(view.getByRole("button", { name: "Show all" }));
  expect(within(list).getAllByRole("radio")).toHaveLength(12);
  fireEvent.click(within(list).getByRole("radio", { name: /^Court 12\b/u }));
  expect(view.selected).toEqual([{ key: "court", value: "Court 12" }]);
});

test("a selected court opens its collapsed tier and stays pinned beyond the row limit", () => {
  const view = renderFilter("Court 12");
  expect(
    view
      .getByRole("button", { name: "Other courts" })
      .getAttribute("aria-expanded"),
  ).toBe("true");
  const list = view.getByRole("list", { name: "Other courts" });
  expect(within(list).getAllByRole("radio")).toHaveLength(9);
  const selected = within(list).getByRole("radio", { name: /^Court 12\b/u });
  expect(selected.matches(":checked")).toBe(true);
  fireEvent.click(selected);
  expect(view.selected).toEqual([{ key: "court", value: undefined }]);
});

test("a rail whose counts are on their way draws its sections, shimmering, and keeps the date range", () => {
  const view = renderFilter(undefined, { type: "pending" });
  for (const name of ["Court", "Type"]) {
    const list = view.getByRole("list", { name });
    expect(list.getAttribute("aria-busy")).toBe("true");
    expect(
      list.querySelectorAll("[data-slot='skeleton']").length,
    ).toBeGreaterThan(0);
  }
  expect(view.queryByRole("radio")).toBeNull();
  expect(view.getByText("Date")).toBeTruthy();
  expect(view.queryByText(messages.caseLaw.filtersUnavailable)).toBeNull();
});

test("a rail whose counts could not be read says so and reads them again on retry", () => {
  let retries = 0;
  const onRetry = () => {
    retries += 1;
  };
  const view = renderFilter(undefined, {
    type: "unavailable",
    retrying: false,
    onRetry,
  });
  const alert = view.getByRole("alert");
  expect(alert.textContent).toContain(messages.caseLaw.filtersUnavailable);
  expect(view.queryByRole("list", { name: "Court" })).toBeNull();
  expect(view.getByText("Date")).toBeTruthy();
  const retry = view.getByRole("button", { name: messages.common.retry });
  fireEvent.click(retry);
  expect(retries).toBe(1);
  // While the retry is on its way, the button says so.
  view.rerenderWith({ type: "unavailable", retrying: true, onRetry });
  expect(
    view
      .getByRole("button", { name: messages.common.retry })
      .getAttribute("aria-busy"),
  ).toBe("true");
});

test("a filter chosen with the rail open keeps the rail's state while the new counts are read", () => {
  const view = renderFilter();
  fireEvent.click(view.getByRole("button", { name: "Other courts" }));
  const list = view.getByRole("list", { name: "Other courts" });
  fireEvent.click(view.getByRole("button", { name: "Show all" }));
  const radio = within(list).getByRole("radio", { name: /^Court 12\b/u });
  radio.focus();
  const date = view.getByText("Date").closest("section");

  // The new search's counts are on their way: the previous ones stay, dimmed.
  view.rerenderWith({
    type: "refreshing",
    facets: READY_RAIL.type === "ready" ? READY_RAIL.facets : panic("ready"),
  });
  expect(radio.isConnected).toBe(true);
  expect(radio.ownerDocument.activeElement).toBe(radio);
  expect(within(list).getAllByRole("radio")).toHaveLength(12);
  expect(view.getByText("Date").closest("section")).toBe(date);
  expect(list.closest("[aria-busy='true']")).not.toBeNull();

  // They land: the same tree, no longer busy.
  view.rerenderWith(READY_RAIL);
  expect(radio.isConnected).toBe(true);
  expect(view.getByText("Date").closest("section")).toBe(date);
  expect(list.closest("[aria-busy='true']")).toBeNull();
});
