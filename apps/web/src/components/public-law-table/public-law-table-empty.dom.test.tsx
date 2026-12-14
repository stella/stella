/**
 * The results table says "no results" only for a search that answered with
 * none. A table still waiting for its search, or holding the previous
 * search's empty page while the next one is in flight, stands in skeleton:
 * "no results" there would be an answer the search never gave.
 */

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { PublicLawTableLayout } from "@/components/public-law-table/public-law-table-layout.logic";
import type { StatuteRowData } from "@/components/workspaces/table/types";
import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/law/cases" });
const { cleanup, render } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { PublicLawTable } = await import("./public-law-table");
const { routeRowsPhase } = await import("@/lib/query-view.logic");

afterEach(cleanup);
afterAll(async () => await unregisterDomEnvironment());

const LAYOUT: PublicLawTableLayout = {
  hidden: [],
  order: [],
  pinned: [],
  sizing: {},
  contentMode: "tight",
};

const NO_ROWS: StatuteRowData[] = [];
const NO_RESULTS = messages.common.noResults;

type TableState = {
  isLoading: boolean;
  isRefreshing: boolean;
  hasLaterRows?: boolean;
};

const renderTable = ({
  isLoading,
  isRefreshing,
  hasLaterRows = false,
}: TableState) =>
  render(
    <IntlProvider locale="en" messages={messages}>
      <FormattingProvider locale="en" timeZone="UTC">
        <PublicLawTable<StatuteRowData, PublicLawTableLayout>
          columns={[]}
          firstRowNumber={1}
          getRowId={(row) => row.statute.id}
          hasLaterRows={hasLaterRows}
          isLoading={isLoading}
          isRefreshing={isRefreshing}
          layout={LAYOUT}
          onLayoutChange={() => undefined}
          rowHost={{ renderRow: () => null }}
          rows={NO_ROWS}
          sorting={null}
        />
      </FormattingProvider>
    </IntlProvider>,
  );

/** The table the results page draws for one state of its row query. */
const tableFor = (query: {
  isLoading: boolean;
  isPlaceholderData: boolean;
}): TableState => {
  const phase = routeRowsPhase({
    ...query,
    keptRowCount: NO_ROWS.length,
    routeState: "loaded",
  });
  return { isLoading: phase === "skeleton", isRefreshing: phase === "stale" };
};

describe("the empty results card", () => {
  test("stands for a settled search that found nothing", () => {
    const view = renderTable(
      tableFor({ isLoading: false, isPlaceholderData: false }),
    );
    expect(view.queryByText(NO_RESULTS)).not.toBeNull();
  });

  test("never stands for a search that has not answered yet", () => {
    const view = renderTable(
      tableFor({ isLoading: true, isPlaceholderData: false }),
    );
    expect(view.queryByText(NO_RESULTS)).toBeNull();
  });

  test("never stands for the previous search's empty page while the next one is in flight", () => {
    const view = renderTable(
      tableFor({ isLoading: false, isPlaceholderData: true }),
    );
    expect(view.queryByText(NO_RESULTS)).toBeNull();
  });

  test("never stands for an empty page with rows on a later one", () => {
    const view = renderTable({
      isLoading: false,
      isRefreshing: false,
      hasLaterRows: true,
    });
    expect(view.queryByText(NO_RESULTS)).toBeNull();
  });

  test("never stands over held rows a find hid while a new search is in flight", () => {
    const view = renderTable({ isLoading: false, isRefreshing: true });
    expect(view.queryByText(NO_RESULTS)).toBeNull();
  });
});
