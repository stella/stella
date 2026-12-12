import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const rule = "no-unfiltered-query-cache-store";
const sourcePath = "apps/web/src/components/example.tsx";

test("flags unfiltered getQueryCache().subscribe() listeners", async () => {
  const source = [
    "useSyncExternalStore(",
    "  (onStoreChange) => queryClient.getQueryCache().subscribe(onStoreChange),",
    "  getSnapshot,",
    ");",
    "const subscribe = (onStoreChange: () => void) =>",
    "  queryClient.getQueryCache().subscribe(() => onStoreChange());",
  ].join("\n");

  const lines = await lintSingleRule(rule, source, { sourcePath });
  expect(lines).toEqual([2, 6]);
});

test("allows event-filtered listeners and named event handlers", async () => {
  const source = [
    "useSyncExternalStore(",
    "  (onStoreChange) =>",
    "    queryClient.getQueryCache().subscribe((event) => {",
    '      if (event.query.queryKey[0] === "workspaces") onStoreChange();',
    "    }),",
    "  getSnapshot,",
    ");",
    "queryClient.getQueryCache().subscribe(handleCacheEvent);",
  ].join("\n");

  const lines = await lintSingleRule(rule, source, { sourcePath });
  expect(lines).toEqual([]);
});
