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

test("flags unfiltered listeners on aliased caches and by local name", async () => {
  const source = [
    "const cache = queryClient.getQueryCache();",
    "const again = cache;",
    "cache.subscribe(() => refreshAll());",
    "again.subscribe((_event) => refreshAll());",
    "const recheck = () => refreshAll();",
    "cache.subscribe(recheck);",
    "function rescan() { refreshAll(); }",
    "queryClient?.getQueryCache().subscribe(rescan);",
  ].join("\n");

  expect(await lintSingleRule(rule, source, { sourcePath })).toEqual([
    3, 4, 6, 8,
  ]);
});

test("reads a listener named through aliases of a local function", async () => {
  const source = [
    "const cache = queryClient.getQueryCache();",
    "const rescan = () => refreshAll();",
    "const listener = rescan;",
    "cache.subscribe(listener);",
    "const onEvent = (event) => { if (concerns(event.query)) rescan(); };",
    "const filtered = onEvent;",
    "cache.subscribe(filtered);",
  ].join("\n");

  expect(await lintSingleRule(rule, source, { sourcePath })).toEqual([4]);
});

test("allows listeners that read their event and other stores", async () => {
  const source = [
    'import { onCacheEvent } from "./events";',
    "const cache = queryClient.getQueryCache();",
    "const { subscribe, store } = queryClient.getQueryCache();",
    "cache.subscribe((event) => { if (concerns(event.query)) refresh(); });",
    "cache.subscribe(({ query }) => { if (concerns(query)) refresh(); });",
    "function handle(event) { if (concerns(event.query)) refresh(); }",
    "cache.subscribe(handle);",
    "cache.subscribe(onCacheEvent);",
    "store.subscribe(() => refresh());",
    "queryClient.getMutationCache().subscribe(() => refresh());",
  ].join("\n");

  expect(await lintSingleRule(rule, source, { sourcePath })).toEqual([]);
});
