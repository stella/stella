import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import { infiniteQueryOptions } from "@tanstack/react-query";
import { expectTypeOf } from "bun:test";

import { stringCursorSeed } from "@/lib/infinite-query";
import { ensureRouteInfiniteQueryData } from "@/lib/react-query";

type Page = { items: string[]; nextCursor: string | null };

declare const queryClient: QueryClient;
declare const page: Page;

const options = infiniteQueryOptions({
  queryKey: ["rows"],
  initialPageParam: stringCursorSeed(),
  queryFn: () => page,
  getNextPageParam: ({ nextCursor }) => nextCursor ?? undefined,
});

// A route read and a cache read both keep the cursor type of the query.
type Rows = InfiniteData<Page, string | undefined>;
expectTypeOf(
  ensureRouteInfiniteQueryData(queryClient, options),
).resolves.toEqualTypeOf<Rows>();
expectTypeOf(queryClient.getQueryData(options.queryKey)).toEqualTypeOf<
  Rows | undefined
>();
