import { afterAll, describe, expect, test } from "bun:test";

Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });

// The clauses endpoint as a cursor-paged list: newest change first, the
// cursor the offset of the next page.
type Row = { id: string; title: string; updatedAt: number };
let rows: Row[] = [];
const ordered = () =>
  rows.toSorted((left, right) => right.updatedAt - left.updatedAt);

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname !== "/v1/clauses") {
      return Response.json(null);
    }
    const limit = Number(url.searchParams.get("limit"));
    const from = Number(url.searchParams.get("cursor") ?? "0");
    const all = ordered();
    const next = from + limit;
    return Response.json({
      items: all.slice(from, next),
      nextCursor: next < all.length ? String(next) : null,
    });
  },
  { preconnect: () => undefined },
);
afterAll(() => {
  globalThis.fetch = originalFetch;
});

const { InfiniteQueryObserver, QueryClient } =
  await import("@tanstack/react-query");
const { allClausesOptions, clauseListOptions } =
  await import("@/lib/knowledge/queries");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { resourceMutation } = await import("@/lib/workspace-realtime");

const ORG = MEMBER_SESSION.session.activeOrganizationId;

const seed = (count: number) => {
  rows = Array.from({ length: count }, (_, index) => ({
    id: `clause-${String(index)}`,
    title: `Clause ${String(index)}`,
    updatedAt: count - index,
  }));
};

type Shown = { id: string; title: string };

const shown = (observer: {
  getCurrentResult: () => {
    data?: { pages: readonly { items: readonly Shown[] }[] } | undefined;
  };
}): Shown[] =>
  observer.getCurrentResult().data?.pages.flatMap((page) => page.items) ?? [];

describe("the clauses page's list", () => {
  test("a write elsewhere refreshes every page read, in order, with nothing twice or missing", async () => {
    seed(120);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
    const observer = new InfiniteQueryObserver(
      queryClient,
      clauseListOptions(ORG, { categoryId: null, search: "" }),
    );
    const unsubscribe = observer.subscribe(() => undefined);
    await observer.refetch();
    await observer.fetchNextPage();
    expect(shown(observer)).toHaveLength(100);

    // A rename moves a clause from the second page to the top.
    const rename = resourceMutation({
      mutation: "updateClause",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (title: string) => {
        rows = rows.map((row) =>
          row.id === "clause-70" ? { ...row, title, updatedAt: 1000 } : row,
        );
      },
    });
    const refreshed = Promise.withResolvers<undefined>();
    const stop = observer.subscribe((result) => {
      if (result.fetchStatus === "idle" && !result.isStale) {
        refreshed.resolve(undefined);
      }
    });
    await rename("Renamed");
    await refreshed.promise;
    stop();

    const after = shown(observer);
    expect(after.map((row) => row.id)).toEqual(
      ordered()
        .slice(0, 100)
        .map((row) => row.id),
    );
    expect(new Set(after.map((row) => row.id)).size).toBe(after.length);
    expect(after[0]?.title).toBe("Renamed");
    unsubscribe();
    queryClient.clear();
  });
});

test("the whole clause library is read past one page", async () => {
  seed(450);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);

  const { items } = await queryClient.fetchQuery(allClausesOptions(ORG));

  expect(items.map((clause) => String(clause.id))).toEqual(
    ordered().map((row) => row.id),
  );
  queryClient.clear();
});
