/**
 * A search that stopped on its budget says so where its results end. "No
 * results" stands only for a search that read everything and found nothing.
 */

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/law/cases" });
const { cleanup, render } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { caseLawResultsFeedback } = await import("./-case-law-filter-notice");

afterEach(cleanup);
afterAll(async () => await unregisterDomEnvironment());

const STOPPED = messages.caseLaw.searchStopped;
const ROW = "22 Cdo 2653/2012";
const NO_RESULTS = messages.common.noResults;

type ResultsState = { answeredEmpty: boolean; searchStopped: boolean };

const feedbackFor = ({ answeredEmpty, searchStopped }: ResultsState) =>
  caseLawResultsFeedback({
    notice: {
      country: "CZE",
      onDismiss: () => undefined,
      search: { country: "cze" },
    },
    phase: "rows",
    answeredEmpty,
    searchStopped,
    unavailable: false,
    isTextSearch: true,
    noResults: {
      askScope: null,
      onSearchEveryWord: null,
      // An empty box offers no rewrite, which would need the AI gate here.
      query: "",
      reason: null,
      refine: {
        isPending: false,
        onAutoRefine: () => undefined,
        onRefine: () => undefined,
      },
    },
  });

/** The results region: rows where there are any, else the empty state. */
const renderResults = (state: ResultsState) => {
  const { belowResults, emptyState } = feedbackFor(state);
  return render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      {state.answeredEmpty ? emptyState : <p>{ROW}</p>}
      {belowResults}
    </IntlProvider>,
  );
};

test("a stopped search with no hits says only that it stopped", () => {
  const view = renderResults({ answeredEmpty: true, searchStopped: true });
  expect(view.container.textContent).toBe(STOPPED);
});

test("a stopped search with hits ends its list with the same words", () => {
  const view = renderResults({ answeredEmpty: false, searchStopped: true });
  expect(view.container.textContent).toBe(`${ROW}${STOPPED}`);
});

test("a finished search with no hits says there are none", () => {
  const view = renderResults({ answeredEmpty: true, searchStopped: false });
  expect(view.container.textContent).toContain(NO_RESULTS);
  expect(view.container.textContent).not.toContain(STOPPED);
});
