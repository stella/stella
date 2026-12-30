import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();

const { InfiniteQueryObserver, QueryClient, QueryObserver } =
  await import("@tanstack/react-query");
const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { QueryViewFeedback } = await import("./query-view-feedback");
const { queryView } = await import("@/lib/query-view.logic");
const messages = (await import("@/i18n/langs/en.json")).default;

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

const renderFeedback = (
  view: Parameters<typeof QueryViewFeedback>[0]["view"],
  props: Omit<Parameters<typeof QueryViewFeedback>[0], "view"> = {},
) =>
  render(
    <IntlProvider locale="en" messages={messages}>
      <QueryViewFeedback view={view} {...props} />
    </IntlProvider>,
  );

test("each retry describes its own failure beside other failed reads", () => {
  const view = {
    type: "error",
    error: new Error("offline"),
    retry: async () => {
      throw new Error("unexpected retry");
    },
  } as const;
  const line = messages.knowledge.library.kinds.templates.loadFailed;
  const menu = messages.folio.unsavedCopyCheckFailed;
  const compact = messages.common.somethingWentWrong;
  const feedback = render(
    <IntlProvider locale="en" messages={messages}>
      <QueryViewFeedback view={view} message={line} />
      <QueryViewFeedback view={view} layout="menu" message={menu} />
      <QueryViewFeedback view={view} layout="compact" />
    </IntlProvider>,
  );
  for (const description of [line, menu, compact]) {
    expect(
      feedback.getByRole("button", {
        name: messages.common.retry,
        description,
      }),
    ).toBeDefined();
  }
});

test("an initial failure offers retry instead of appearing empty", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const read = mock(async () => [])
    .mockRejectedValueOnce(new Error("read failed"))
    .mockResolvedValue([]);
  const observer = new QueryObserver(client, {
    queryKey: ["initial-feedback"],
    queryFn: read,
    enabled: false,
  });
  const pending = renderFeedback(queryView(observer.getCurrentResult()));
  expect(pending.getByRole("status").textContent).toBe(messages.common.loading);
  pending.unmount();

  const failed = renderFeedback(queryView(await observer.refetch()));
  expect(failed.getByRole("alert").textContent).toContain(
    messages.common.somethingWentWrong,
  );
  fireEvent.click(failed.getByRole("button", { name: messages.common.retry }));
  await waitFor(() =>
    expect(observer.getCurrentResult().status).toBe("success"),
  );
  expect(read).toHaveBeenCalledTimes(2);
  failed.unmount();
  const empty = renderFeedback(queryView(observer.getCurrentResult()));
  expect(empty.queryByRole("alert")).toBeNull();
  expect(empty.queryByRole("status")).toBeNull();
  observer.destroy();
  client.clear();
});

for (const cached of [[], ["cached-item"]]) {
  test(`a failed refresh retains ${cached.length} cached items and offers retry`, async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(["cached-feedback"], cached);
    const read = mock(async () => cached)
      .mockRejectedValueOnce(new Error("refresh failed"))
      .mockResolvedValue(cached);
    const observer = new QueryObserver(client, {
      queryKey: ["cached-feedback"],
      queryFn: read,
      enabled: false,
    });
    const view = queryView(await observer.refetch());
    expect(view.type).toBe("items");
    if (view.type !== "items") {
      throw new Error("Cached content was discarded");
    }
    expect(view.items).toBe(cached);
    const feedback = renderFeedback(view);
    expect(feedback.getByRole("alert")).toBeDefined();
    fireEvent.click(
      feedback.getByRole("button", { name: messages.common.retry }),
    );
    await waitFor(() =>
      expect(observer.getCurrentResult().status).toBe("success"),
    );
    expect(read).toHaveBeenCalledTimes(2);
    expect(observer.getCurrentResult().data).toBe(cached);
    observer.destroy();
    client.clear();
  });
}

test("a failed next batch names what failed and retries only that batch", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const readPage = mock(async (cursor: string) => ({
    items: [cursor === "" ? "first" : "second"],
    next: cursor === "" ? "page-2" : null,
  }));
  readPage.mockImplementationOnce(async () => ({
    items: ["first"],
    next: "page-2",
  }));
  readPage.mockImplementationOnce(async () => {
    throw new Error("next batch failed");
  });
  const observer = new InfiniteQueryObserver(client, {
    queryKey: ["batched-feedback"],
    queryFn: async ({ pageParam }: { pageParam: string }) =>
      await readPage(pageParam),
    initialPageParam: "",
    getNextPageParam: (page: { next: string | null }) => page.next,
    enabled: false,
  });
  await observer.refetch();
  const failed = await observer.fetchNextPage();
  expect(failed.isFetchNextPageError).toBe(true);
  const view = queryView(failed);
  expect(view.type === "items" && view.refetchError !== undefined).toBe(true);
  const feedback = renderFeedback(view, {
    message: messages.knowledge.library.kinds.templates.loadFailed,
    onRetry: observer.fetchNextPage.bind(observer),
  });
  expect(feedback.getByRole("alert").textContent).toContain(
    messages.knowledge.library.kinds.templates.loadFailed,
  );
  fireEvent.click(
    feedback.getByRole("button", { name: messages.common.retry }),
  );
  await waitFor(() =>
    expect(observer.getCurrentResult().data?.pages).toHaveLength(2),
  );
  // The first batch was read once; the retry read the second, not both.
  expect(readPage.mock.calls.map(([cursor]) => cursor)).toEqual([
    "",
    "page-2",
    "page-2",
  ]);
  observer.destroy();
  client.clear();
});
