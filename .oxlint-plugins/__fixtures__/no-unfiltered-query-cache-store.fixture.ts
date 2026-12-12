// expect-error-fixture
export const fixture = String.raw`
useSyncExternalStore(
  // expect-error: no-unfiltered-query-cache-store/no-unfiltered-query-cache-store
  (onStoreChange) => queryClient.getQueryCache().subscribe(onStoreChange),
  getSnapshot,
);

const subscribe = (onStoreChange: () => void) =>
  // expect-error: no-unfiltered-query-cache-store/no-unfiltered-query-cache-store
  queryClient.getQueryCache().subscribe(() => onStoreChange());

useSyncExternalStore(
  (onStoreChange) =>
    // expect-clean: no-unfiltered-query-cache-store/no-unfiltered-query-cache-store
    queryClient.getQueryCache().subscribe((event) => {
      if (event.query.queryKey[0] === "workspaces") {
        onStoreChange();
      }
    }),
  getSnapshot,
);

// expect-clean: no-unfiltered-query-cache-store/no-unfiltered-query-cache-store
queryClient.getQueryCache().subscribe(handleCacheEvent);
`;
