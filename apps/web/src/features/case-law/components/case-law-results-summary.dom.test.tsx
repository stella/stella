import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { SEARCH_TOTAL_TYPE } from "@stll/api-contract/search";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/law/cases" });
const { cleanup, render } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { CaseLawResultsSummary } =
  await import("@/features/case-law/components/case-law-results-summary");

afterEach(cleanup);
afterAll(async () => await unregisterDomEnvironment());

const renderHeading = (
  props: Partial<Parameters<typeof CaseLawResultsSummary>[0]>,
) =>
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <CaseLawResultsSummary
          exactCount={0}
          order={{ type: "search", sort: "relevance" }}
          isRefreshing={false}
          relaxedHitCount={0}
          total={{ type: SEARCH_TOTAL_TYPE.EXACT, count: 0 }}
          totalPending={false}
          {...props}
        />
      </FormattingProvider>
    </IntlProvider>,
  );

test("reports exact and appended partial matches separately", () => {
  const view = renderHeading({ relaxedHitCount: 3 });
  expect(
    view.getByText("0 exact matches · 3 partial matches on this page"),
  ).toBeTruthy();
});

test("keeps an estimated exact-match total approximate beside partial matches", () => {
  const view = renderHeading({
    relaxedHitCount: 3,
    total: { type: SEARCH_TOTAL_TYPE.ESTIMATE, count: 120 },
  });
  expect(
    view.getByText("about 120 exact matches · 3 partial matches on this page"),
  ).toBeTruthy();
});

test("keeps the ordinary result total when no partial matches were appended", () => {
  const view = renderHeading({});
  expect(view.getByText("0 results")).toBeTruthy();
});

test.each([
  [1, "1 partial match on this page"],
  [3, "3 partial matches on this page"],
] as const)(
  "reports %i partial matches when the exact total is uncounted",
  (count, text) => {
    const view = renderHeading({
      relaxedHitCount: count,
      total: { type: SEARCH_TOTAL_TYPE.NOT_COUNTED },
    });
    expect(view.getByText(text)).toBeTruthy();
  },
);

test.each([0, undefined])(
  "says nothing where no total was counted (%s partial matches)",
  (relaxedHitCount) => {
    const view = renderHeading({
      relaxedHitCount,
      total: { type: SEARCH_TOTAL_TYPE.NOT_COUNTED },
    });
    // No element either: the toolbar's slot gives its place up when empty.
    expect(view.container.childNodes).toHaveLength(0);
  },
);

test("keeps the displayed count busy while replacement results are pending", () => {
  const view = renderHeading({ isRefreshing: true, relaxedHitCount: 3 });
  const text = view.getByText(
    "0 exact matches · 3 partial matches on this page",
  );
  expect(text.parentElement?.getAttribute("aria-busy")).toBe("true");
});

test.each([
  ["newest", messages.caseLaw.newestDecisions],
  ["oldest", messages.caseLaw.oldestDecisions],
] as const)(
  "heads the %s-first listing with the order it is read in",
  (sort, heading) => {
    const view = renderHeading({ order: { type: "browse", sort } });
    expect(view.getByRole("heading").textContent).toBe(heading);
  },
);

test("keeps the court choice for an identifier shared by several decisions", () => {
  const view = renderHeading({
    exactCount: 2,
    order: { type: "identity" },
  });
  expect(
    view.getByText("2 decisions share this case number. Pick the court."),
  ).toBeTruthy();
});

test("holds the count's place while it is on its way, and draws it once known", () => {
  const pending = renderHeading({
    total: { type: SEARCH_TOTAL_TYPE.NOT_COUNTED },
    totalPending: true,
  });
  const line = pending.container.querySelector("p[aria-busy='true']");
  expect(line?.querySelector("[data-slot='skeleton']")).not.toBeNull();
  cleanup();

  const counted = renderHeading({
    total: { type: SEARCH_TOTAL_TYPE.ESTIMATE, count: 1200 },
    totalPending: false,
  });
  expect(counted.container.querySelector("[data-slot='skeleton']")).toBeNull();
});
