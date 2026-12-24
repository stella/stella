import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import { toSafeId } from "@/lib/safe-id";
import type { EntityDocumentCitation } from "@/lib/workspaces/queries/entities";

GlobalRegistrator.register();
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { APIError } = await import("@/lib/errors/api");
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
  eli: null,
  readerPath: "/law/eu/cases/court/case",
};

type CitationsProps = Omit<Parameters<typeof DocumentCitations>[0], "heading">;

const citationsView = (props: CitationsProps) => (
  <IntlProvider locale="en" messages={messages}>
    <FormattingProvider locale="en" timeZone="UTC">
      <DocumentCitations
        {...props}
        heading={(children) => <div>{children}</div>}
      />
    </FormattingProvider>
  </IntlProvider>
);

const renderCitations = (props: CitationsProps) => render(citationsView(props));

/** One citation shown and more to load, as the text `name` was read. */
const previewOf = (name: string) => ({
  citationsStatus: "indexed" as const,
  citations: [{ ...baseOccurrence, rawText: `${name} first` }],
  hasMore: true,
  nextCursor: `${name} cursor`,
});

const lastPageOf = (name: string) => ({
  items: [{ ...baseOccurrence, ordinal: 1, rawText: `${name} second` }],
  hasMore: false,
  nextCursor: null,
});

const openCitations = () =>
  fireEvent.click(screen.getByRole("button", { name: /Citations/u }));
const showMore = () =>
  fireEvent.click(screen.getByRole("button", { name: "Show more" }));
const LOAD_FAILED = "Could not load more citations.";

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

test("loaded pages stay with the preview they continue and go with it", async () => {
  const loadedCursors: string[] = [];
  const onLoadMore = async (cursor: string) => {
    loadedCursors.push(cursor);
    return lastPageOf(cursor.replace(" cursor", ""));
  };
  const view = renderCitations({ ...previewOf("old text"), onLoadMore });
  openCitations();
  showMore();
  await screen.findByText("old text second");

  // The same extraction, read again.
  view.rerender(citationsView({ ...previewOf("old text"), onLoadMore }));
  expect(screen.getByText("old text second")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();

  view.rerender(citationsView({ ...previewOf("new text"), onLoadMore }));
  expect(screen.getByText("new text first")).toBeTruthy();
  expect(screen.queryByText("old text second")).toBeNull();
  showMore();
  await screen.findByText("new text second");
  expect(loadedCursors).toEqual(["old text cursor", "new text cursor"]);
});

test("an answer for an earlier preview changes nothing", async () => {
  const answers = new Map<string, () => void>();
  const onLoadMore = async (cursor: string) => {
    await new Promise<void>((resolve) => {
      answers.set(cursor, resolve);
    });
    return lastPageOf(cursor.replace(" cursor", ""));
  };
  const view = renderCitations({ ...previewOf("old text"), onLoadMore });
  openCitations();
  showMore();
  view.rerender(citationsView({ ...previewOf("new text"), onLoadMore }));
  showMore();

  await act(async () => {
    answers.get("old text cursor")?.();
  });
  expect(screen.queryByText("old text second")).toBeNull();
  await act(async () => {
    answers.get("new text cursor")?.();
  });
  expect(screen.getByText("new text second")).toBeTruthy();
  expect(screen.queryByText("old text second")).toBeNull();
});

test("a refused cursor reads the document again and continues from its answer", async () => {
  const loadedCursors: string[] = [];
  const onLoadMore = async (cursor: string) => {
    loadedCursors.push(cursor);
    if (cursor === "old text cursor") {
      throw new APIError({
        status: 400,
        code: "invalid_cursor",
        message: "Invalid cursor",
      });
    }
    return lastPageOf("new text");
  };
  const reads = { count: 0, isAnswered: false };
  const onRetry = async () => {
    reads.count += 1;
    if (reads.isAnswered) {
      view.rerender(
        citationsView({ ...previewOf("new text"), onLoadMore, onRetry }),
      );
    }
  };
  const view = renderCitations({
    ...previewOf("old text"),
    onLoadMore,
    onRetry,
  });
  openCitations();
  showMore();
  // Nothing newer came back, so what is shown stays and can be tried again.
  await screen.findByText(LOAD_FAILED);
  expect(reads.count).toBe(1);

  reads.isAnswered = true;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByText("new text first");
  expect(screen.queryByText(LOAD_FAILED)).toBeNull();
  showMore();
  await screen.findByText("new text second");
  expect(loadedCursors).toEqual([
    "old text cursor",
    "old text cursor",
    "new text cursor",
  ]);
});

test("a refused cursor can be tried again when the document cannot be read", async () => {
  const reads = { count: 0 };
  renderCitations({
    ...previewOf("text"),
    onLoadMore: async () => {
      throw new APIError({
        status: 400,
        code: "invalid_cursor",
        message: "Invalid cursor",
      });
    },
    onRetry: async () => {
      reads.count += 1;
      throw new APIError({ status: 503, message: "Unavailable" });
    },
  });
  openCitations();
  showMore();
  await screen.findByText(LOAD_FAILED);
  expect(reads.count).toBe(1);
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(reads.count).toBe(2));
});

test("another failure keeps the loaded pages and repeats the same cursor", async () => {
  const loadedCursors: string[] = [];
  const reads = { count: 0 };
  renderCitations({
    ...previewOf("text"),
    onLoadMore: async (cursor) => {
      loadedCursors.push(cursor);
      if (cursor === "text cursor") {
        return { ...lastPageOf("text"), hasMore: true, nextCursor: "third" };
      }
      if (loadedCursors.length === 2) {
        throw new APIError({ status: 503, message: "Unavailable" });
      }
      return {
        items: [{ ...baseOccurrence, ordinal: 2, rawText: "text third" }],
        hasMore: false,
        nextCursor: null,
      };
    },
    onRetry: async () => {
      reads.count += 1;
    },
  });
  openCitations();
  showMore();
  await screen.findByText("text second");
  showMore();
  await screen.findByText(LOAD_FAILED);
  expect(screen.getByText("text second")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByText("text third");
  expect(loadedCursors).toEqual(["text cursor", "third", "third"]);
  expect(reads.count).toBe(0);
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
    citationsRetry: "pending",
    hasMore: false,
    nextCursor: null,
    onRetry: async () => {
      retries += 1;
    },
  });
  fireEvent.click(screen.getByRole("button", { name: /Citations/u }));
  expect(
    screen.getByText("Some citations could not be checked right now."),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(retries).toBe(1);
  // Reading again changes nothing when no other lookup is going to run.
  failedView.rerender(
    citationsView({
      citations: [],
      citationsStatus: "failed",
      citationsRetry: "none",
      hasMore: false,
      nextCursor: null,
      onRetry: async () => undefined,
    }),
  );
  expect(
    screen.getByText("Some citations could not be checked right now."),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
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
      "This list may be incomplete: the document has more text or citations than stella can check.",
    ),
  ).toBeTruthy();
});
