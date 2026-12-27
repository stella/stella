import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const RULE = "query-invalidation-scope";
const OPTIONS = {
  sourcePath: "apps/web/src/lib/workspaces/mutations/case.ts",
  cwd: "scratch",
} as const;
const IMPORTS = `import { entitiesKeys, isEntityCollectionQueryKey } from "@/lib/workspaces/queries/entities.logic";`;

const lint = async (body: string) =>
  await lintSingleRule(RULE, `${IMPORTS}\n${body}`, OPTIONS);

test("rejects broad all-key invalidation in mutation callbacks", async () => {
  expect(
    await lint(
      "useMutation({ onSuccess: () => queryClient.invalidateQueries({ queryKey: entitiesKeys.all(workspaceId) }) });",
    ),
  ).toEqual([2]);
});

test("accepts narrow mutation invalidation", async () => {
  expect(
    await lint(
      "useMutation({ onSettled: () => queryClient.invalidateQueries({ queryKey: entitiesKeys.detail(workspaceId, entityId) }) });",
    ),
  ).toEqual([]);
});

test("rejects entity-root invalidation extracted into a helper", async () => {
  expect(
    await lint(`export const invalidateEntityQueries = () => queryClient.invalidateQueries({
  queryKey: entitiesKeys.all(workspaceId),
});`),
  ).toEqual([2]);
});

test("accepts a whole-matter refresh only in the function that owns it", async () => {
  const refresh = (name: string) => `const ${name} = async () =>
  await queryClient.invalidateQueries({ queryKey: entitiesKeys.all(workspaceId) });`;
  const source = `${IMPORTS}
export ${refresh("invalidateEveryEntity")}
export ${refresh("invalidateOthers")}
const nested = () => { ${refresh("invalidateEveryEntity")} };`;
  expect(
    await lintSingleRule(RULE, source, {
      ...OPTIONS,
      sourcePath: "apps/web/src/lib/workspaces/queries/entity-refresh.logic.ts",
    }),
  ).toEqual([5, 7]);
  // The same name in another module owns nothing.
  expect(await lintSingleRule(RULE, source, OPTIONS)).toEqual([3, 5, 7]);
});

test("accepts collection predicates and independently targeted detail invalidation", async () => {
  expect(
    await lint(`queryClient.invalidateQueries({ queryKey: entitiesKeys.all(workspaceId), predicate: ({ queryKey }) => isEntityCollectionQueryKey(queryKey) });
queryClient.invalidateQueries({ queryKey: entitiesKeys.all(workspaceId), predicate: ({ queryKey: key }) => isEntityCollectionQueryKey(key) });
queryClient.invalidateQueries({ queryKey: entitiesKeys.detail(workspaceId, entityId) });
queryClient.invalidateQueries({ queryKey: inboxKeys.all(workspaceId) });
queryClient.invalidateQueries({ queryKey: entityViewKeys.all(workspaceId) });`),
  ).toEqual([]);
});

test("rejects predicates that do not constrain the invalidated query", async () => {
  expect(
    await lint(`queryClient.invalidateQueries({ queryKey: entitiesKeys.all(workspaceId), predicate: () => true });
queryClient.invalidateQueries({ queryKey: entitiesKeys.all(workspaceId), predicate: ({ queryKey }) => isEntityCollectionQueryKey(otherKey) });
queryClient.invalidateQueries({ queryKey: entitiesKeys.all(workspaceId), predicate: ({ queryKey }) => isEntityCollectionQueryKey(queryKey), ...options });
queryClient.invalidateQueries({ queryKey: entitiesKeys['all'](workspaceId) });`),
  ).toEqual([2, 3, 4, 5]);
});

test("follows aliases of the owned key factory and predicate", async () => {
  expect(
    await lint(`const keys = entitiesKeys;
const isCollection = isEntityCollectionQueryKey;
queryClient.invalidateQueries({ queryKey: keys.all(workspaceId) });
queryClient.invalidateQueries({ queryKey: keys.all(workspaceId), predicate: ({ queryKey }) => isCollection(queryKey) });`),
  ).toEqual([4]);
});

test("rejects a same-named predicate that is not the owned one", async () => {
  expect(
    await lint(`const check = (isEntityCollectionQueryKey) =>
  queryClient.invalidateQueries({ queryKey: entitiesKeys.all(workspaceId), predicate: ({ queryKey }) => isEntityCollectionQueryKey(queryKey) });`),
  ).toEqual([3]);
});

test("ignores same-named key factories from other modules", async () => {
  expect(
    await lintSingleRule(
      RULE,
      `import { entitiesKeys } from "@/lib/other-keys";
queryClient.invalidateQueries({ queryKey: entitiesKeys.all(workspaceId) });`,
      OPTIONS,
    ),
  ).toEqual([]);
});

test("recognizes the key factory through every module that hands it out", async () => {
  expect(
    await lintSingleRule(
      RULE,
      `import { entitiesKeys } from "@/lib/workspaces/queries/entities";
import { entitiesRootKey as root } from "@/lib/workspaces/queries/entity-keys.logic";
queryClient.invalidateQueries({ queryKey: entitiesKeys.all(workspaceId) });
queryClient.invalidateQueries({ queryKey: root(workspaceId) });`,
      OPTIONS,
    ),
  ).toEqual([3, 4]);
});

test("follows a root key through aliases, branches, copies and other refreshes", async () => {
  expect(
    await lint(`const queryKey = entitiesKeys.all(workspaceId);
const filters = { queryKey };
queryClient.invalidateQueries({ queryKey });
queryClient.invalidateQueries(filters);
queryClient.invalidateQueries({ queryKey: one ? entitiesKeys.detail(workspaceId, one) : queryKey });
queryClient.invalidateQueries({ queryKey: [...entitiesKeys.all(workspaceId)] });
queryClient.refetchQueries({ queryKey });
queryClient.resetQueries({ queryKey });`),
  ).toEqual([4, 5, 6, 7, 8, 9]);
});

test("accepts keys built on the root that name a narrower query", async () => {
  expect(
    await lint(`queryClient.invalidateQueries({ queryKey: [...entitiesKeys.all(workspaceId), "files"] });
queryClient.setQueryData(entitiesKeys.all(workspaceId), next);
const { queryKey } = optionsFor(entitiesKeys.all(workspaceId));
queryClient.invalidateQueries({ queryKey });`),
  ).toEqual([]);
});

const lintSelfRefresh = async (queryKey: string, refresh: string) =>
  await lintSingleRule(
    "no-self-refresh",
    `const root = answersKeys.all(id);
useQuery({
  queryKey: ${queryKey},
  queryFn: paidRead(async ({ client }) => {
    const refreshed = await attempt(async () => {
      ${refresh}
    });
    return refreshed;
  }),
});`,
    { ...OPTIONS, plugin: RULE },
  );

test("rejects a query function whose refresh covers its own query", async () => {
  const refreshRoot = "await client.invalidateQueries({ queryKey: root });";
  const cases = [
    ['[...answersKeys.all(id), "poll"]', refreshRoot],
    ['[...root, "poll"]', refreshRoot],
    ["answersKeys.all(id)", refreshRoot],
    [
      '["answers", id, "poll"]',
      'client.refetchQueries({ queryKey: ["answers"] });',
    ],
    ['["answers", id]', "await client.invalidateQueries();"],
    ['["answers", id]', "await client.invalidateQueries({});"],
    [
      '["answers", id]',
      'await client.refetchQueries({ fetchStatus: "fetching" });',
    ],
    ['["answers", id]', 'await client.refetchQueries({ type: "active" });'],
    [
      '["answers", id]',
      'await client.invalidateQueries({ queryKey: ["answers", id], exact: true });',
    ],
  ] as const;
  const reported = await Promise.all(
    cases.map(
      async ([queryKey, refresh]) => await lintSelfRefresh(queryKey, refresh),
    ),
  );
  expect(reported).toEqual(cases.map(() => [6]));
});

test("accepts a refresh that leaves its own query alone", async () => {
  const cases = [
    [
      '["answers-poll", id]',
      "await client.invalidateQueries({ queryKey: root });",
    ],
    [
      '["answers", id]',
      'await client.invalidateQueries({ queryKey: ["answers", id, "list"] });',
    ],
    [
      '[...root, "poll"]',
      "await client.invalidateQueries({ queryKey: root, predicate: isAnswerList });",
    ],
    ['[...root, "poll"]', "await client.resetQueries({ queryKey: root });"],
    [
      '[...root, "poll"]',
      "await client.invalidateQueries({ queryKey: root, exact: true });",
    ],
    [
      '[...root, "poll"]',
      'await client.invalidateQueries({ queryKey: root, refetchType: "none" });',
    ],
    ['["answers", id]', "await client.invalidateQueries(filtersFor(id));"],
    [
      '["answers", id]',
      'await client.refetchQueries({ fetchStatus: "idle" });',
    ],
    [
      '[...root, "poll"]',
      'await client.refetchQueries({ queryKey: root, fetchStatus: "paused" });',
    ],
    [
      '["answers", id]',
      'const id = other; await client.invalidateQueries({ queryKey: ["answers", id] });',
    ],
    ['["a b", id]', 'await client.invalidateQueries({ queryKey: ["ab"] });'],
  ] as const;
  const reported = await Promise.all(
    cases.map(
      async ([queryKey, refresh]) => await lintSelfRefresh(queryKey, refresh),
    ),
  );
  expect(reported).toEqual(cases.map(() => []));
});
