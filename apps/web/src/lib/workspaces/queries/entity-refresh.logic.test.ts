import {
  hashKey,
  QueryClient,
  type QueryKey,
  QueryObserver,
} from "@tanstack/react-query";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import nodePath from "node:path";

import { rejectionOf } from "@stll/property-testing/rejection";

import { workspacesKeys } from "@/lib/workspaces/queries.logic";
import { entitiesKeys } from "@/lib/workspaces/queries/entities.logic";
import { entityReadKey } from "@/lib/workspaces/queries/entity-keys.logic";
import { invalidateChangedEntities } from "@/lib/workspaces/queries/entity-refresh.logic";
import { propertyFacetsOptions } from "@/lib/workspaces/queries/property-facets";
import { similarDocumentsKey } from "@/lib/workspaces/queries/similar-documents";

const WORKSPACE = "00000000-0000-4000-8000-0000000000a1";
const OTHER_WORKSPACE = "00000000-0000-4000-8000-0000000000a2";
const CHANGED = "00000000-0000-4000-8000-0000000000e1";
const UNRELATED = "00000000-0000-4000-8000-0000000000e2";

const collectionKeys: QueryKey[] = [
  entitiesKeys.window({ workspaceId: WORKSPACE, filters: [], sorts: [] }),
  entitiesKeys.sample({ workspaceId: WORKSPACE, filters: [], sorts: [] }),
  entitiesKeys.folders(WORKSPACE),
  entitiesKeys.files(WORKSPACE),
  entitiesKeys.summariesCount(WORKSPACE),
  propertyFacetsOptions({
    workspaceId: WORKSPACE,
    propertyId: "00000000-0000-4000-8000-0000000000f1",
    filters: [],
  }).queryKey,
  workspacesKeys.activityAll(WORKSPACE),
  // Lists other documents by name, so any of them may be the changed one.
  similarDocumentsKey(WORKSPACE, CHANGED),
  similarDocumentsKey(WORKSPACE, UNRELATED),
];
const changedKeys: QueryKey[] = [
  entitiesKeys.detail(WORKSPACE, CHANGED),
  entitiesKeys.versions(WORKSPACE, CHANGED),
  entityReadKey(WORKSPACE, CHANGED, "docx-suggestions"),
];
const unrelatedKeys: QueryKey[] = [
  entitiesKeys.detail(WORKSPACE, UNRELATED),
  entitiesKeys.versions(WORKSPACE, UNRELATED),
  entityReadKey(WORKSPACE, UNRELATED, "docx-suggestions"),
  entitiesKeys.detail(OTHER_WORKSPACE, CHANGED),
  entitiesKeys.folders(OTHER_WORKSPACE),
  similarDocumentsKey(OTHER_WORKSPACE, CHANGED),
];

/** Mounts a reader per key and counts the reads each one starts. */
const mountReaders = (keys: readonly QueryKey[]) => {
  const queryClient = new QueryClient();
  const reads: QueryKey[] = [];
  const stops: (() => void)[] = [];
  for (const queryKey of keys) {
    queryClient.setQueryData(queryKey, { seeded: true });
    const observer = new QueryObserver(queryClient, {
      queryKey,
      queryFn: async () => {
        reads.push(queryKey);
        return { seeded: true };
      },
      staleTime: Number.POSITIVE_INFINITY,
    });
    stops.push(observer.subscribe(() => undefined));
  }
  return {
    queryClient,
    readKeys: () => reads.map(hashKey).toSorted(),
    close: () => {
      for (const stop of stops) {
        stop();
      }
      queryClient.clear();
    },
  };
};

const hashes = (keys: readonly QueryKey[]) => keys.map(hashKey).toSorted();

test("a changed entity refetches its own readers and every collection, once each", async () => {
  const readers = mountReaders([
    ...collectionKeys,
    ...changedKeys,
    ...unrelatedKeys,
  ]);
  await invalidateChangedEntities({
    queryClient: readers.queryClient,
    workspaceId: WORKSPACE,
    entityIds: [CHANGED, CHANGED],
  });
  expect(readers.readKeys()).toEqual(
    hashes([...collectionKeys, ...changedKeys]),
  );
  readers.close();
});

test("a created entity refetches the collections and leaves open documents alone", async () => {
  const readers = mountReaders([
    ...collectionKeys,
    ...changedKeys,
    ...unrelatedKeys,
  ]);
  await invalidateChangedEntities({
    queryClient: readers.queryClient,
    workspaceId: WORKSPACE,
    entityIds: [],
  });
  expect(readers.readKeys()).toEqual(hashes(collectionKeys));
  readers.close();
});

test("a failed refetch reaches the caller that asks for it", async () => {
  const queryClient = new QueryClient();
  const observer = new QueryObserver(queryClient, {
    queryKey: entitiesKeys.detail(WORKSPACE, CHANGED),
    queryFn: async () => await Promise.reject(new TypeError("offline")),
    initialData: {},
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const stop = observer.subscribe(() => undefined);
  const refresh = async (throwOnError: boolean) =>
    await invalidateChangedEntities({
      queryClient,
      workspaceId: WORKSPACE,
      entityIds: [CHANGED],
      options: { throwOnError },
    });
  await refresh(false);
  expect(await rejectionOf(refresh(true))).toMatchObject({
    message: "offline",
  });
  stop();
  queryClient.clear();
});

// `entityReadKey` makes every read filed under one entity say whether it shows
// other entities. A key spelled out from the entity's own key would skip that.
test("every read under an entity's key is classified where the keys are owned", () => {
  const source = nodePath.resolve(import.meta.dir, "../../..");
  const owner = "lib/workspaces/queries/entity-keys.logic.ts";
  const extendsEntityKey =
    /\.\.\.\s*(?:entitiesKeys\s*\.\s*detail|entityDetailKey)\s*\(|\.\.\.\s*(?:entitiesKeys\s*\.\s*all|entitiesRootKey)\s*\([^()]*\)\s*,\s*\w*entityId\b/iu;
  const extending = [
    ...new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: source }),
  ].filter(
    (file) =>
      !/\.test\.tsx?$/u.test(file) &&
      extendsEntityKey.test(readFileSync(nodePath.join(source, file), "utf-8")),
  );
  expect(extending).toEqual([owner]);
});
