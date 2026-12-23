import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import { toSafeId } from "@/lib/safe-id";
import type { EntityDocumentCitation } from "@/lib/workspaces/queries/entities";

GlobalRegistrator.register();
const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { DocumentCitations } = await import("./document-citations");

afterEach(cleanup);
afterAll(unregisterDomEnvironment);

const baseOccurrence: EntityDocumentCitation = {
  ordinal: 0,
  kind: "decision",
  rawText: "ECLI:EU:C:2020:559",
  start: 0,
  end: 18,
  page: 3,
  jurisdiction: "EU",
  resolution: "resolved",
  decisionId: toSafeId<"caseLawDecision">(
    "00000000-0000-4000-8000-000000000001",
  ),
  legislationDocumentId: null,
  readerPath: "/law/eu/cases/court/case",
};

const renderCitations = (
  props: Omit<Parameters<typeof DocumentCitations>[0], "heading">,
) =>
  render(
    <IntlProvider locale="en" messages={messages}>
      <FormattingProvider locale="en" timeZone="UTC">
        <DocumentCitations
          {...props}
          heading={(children) => <div>{children}</div>}
        />
      </FormattingProvider>
    </IntlProvider>,
  );

test("renders linked, unresolved, ambiguous, and not_checked citations and loads further pages", async () => {
  const loadedCursors: string[] = [];
  renderCitations({
    citationsStatus: "indexed",
    hasMore: true,
    nextCursor: "cursor-page-2",
    citations: [
      { ...baseOccurrence, ordinal: 0 },
      { ...baseOccurrence, ordinal: 1, page: 5 },
      {
        ...baseOccurrence,
        ordinal: 2,
        resolution: "ambiguous",
        decisionId: null,
        readerPath: null,
      },
      {
        ...baseOccurrence,
        ordinal: 3,
        resolution: "unresolved",
        decisionId: null,
        readerPath: null,
      },
      {
        ...baseOccurrence,
        ordinal: 4,
        resolution: "not_checked",
        decisionId: null,
        readerPath: null,
      },
      { ...baseOccurrence, ordinal: 5, readerPath: "https://example.org" },
    ],
    onLoadMore: async (cursor) => {
      loadedCursors.push(cursor);
      return {
        items: [
          {
            ...baseOccurrence,
            ordinal: 6,
            rawText: "ECLI:EU:C:2022:97",
            page: 9,
          },
        ],
        hasMore: false,
        nextCursor: null,
      };
    },
  });

  fireEvent.click(screen.getByRole("button", { name: /Citations/u }));
  expect(
    screen.getAllByRole("link").map((link) => link.getAttribute("href")),
  ).toEqual([baseOccurrence.readerPath, baseOccurrence.readerPath]);
  expect(screen.getByText("Page 5")).toBeTruthy();
  expect(screen.getByText("Unclear which law")).toBeTruthy();
  expect(screen.getByText("Not checked yet")).toBeTruthy();
  expect(screen.getAllByText("Not found in library")).toHaveLength(2);

  fireEvent.click(screen.getByRole("button", { name: "Show more" }));
  await waitFor(() => {
    expect(screen.getByText("ECLI:EU:C:2022:97")).toBeTruthy();
  });
  expect(loadedCursors).toEqual(["cursor-page-2"]);
  expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
});

test("renders not_indexed, none_found, maximum_reached, and failed states with retry", () => {
  const { unmount } = renderCitations({
    citations: [],
    citationsStatus: "not_indexed",
    hasMore: false,
    nextCursor: null,
  });
  fireEvent.click(screen.getByRole("button", { name: /Citations/u }));
  expect(
    screen.getByText("Citations have not been checked for this document yet."),
  ).toBeTruthy();
  unmount();

  const emptyView = renderCitations({
    citations: [],
    citationsStatus: "none_found",
    hasMore: false,
    nextCursor: null,
  });
  fireEvent.click(screen.getByRole("button", { name: /Citations/u }));
  expect(
    screen.getByText("No legal citations found in this document."),
  ).toBeTruthy();
  emptyView.unmount();

  let retries = 0;
  const failedView = renderCitations({
    citations: [],
    citationsStatus: "failed",
    hasMore: false,
    nextCursor: null,
    onRetry: () => {
      retries += 1;
    },
  });
  fireEvent.click(screen.getByRole("button", { name: /Citations/u }));
  expect(
    screen.getByText("Some citations could not be checked right now."),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(retries).toBe(1);
  failedView.unmount();

  renderCitations({
    citations: [baseOccurrence],
    citationsStatus: "maximum_reached",
    hasMore: false,
    nextCursor: null,
  });
  fireEvent.click(screen.getByRole("button", { name: /Citations/u }));
  expect(
    screen.getByText(
      "Showing the first 1 citations. This document contains more citations than can be listed.",
    ),
  ).toBeTruthy();
});
