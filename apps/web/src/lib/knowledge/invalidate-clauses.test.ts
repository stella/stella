import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, test } from "bun:test";

import { libraryClausesOptions } from "@/lib/knowledge/library-queries";
import {
  invalidateClauseBody,
  invalidateClauses,
  knowledgeKeys,
} from "@/lib/knowledge/queries";

const ORG = "org-a";
const OTHER_ORG = "org-b";

const seeded = () => {
  const queryClient = new QueryClient();
  const keys = {
    library: libraryClausesOptions(ORG).queryKey,
    list: knowledgeKeys.clauses.list(ORG, {
      categoryId: null,
      search: "",
      limit: 50,
    }),
    renamed: knowledgeKeys.clauses.detail(ORG, "clause-1"),
    other: knowledgeKeys.clauses.detail(ORG, "clause-2"),
    otherOrganization: knowledgeKeys.clauses.all(OTHER_ORG),
  };
  for (const key of Object.values(keys)) {
    queryClient.setQueryData(key, { seeded: true });
  }
  const stale = () =>
    Object.fromEntries(
      Object.entries(keys).map(([name, key]) => [
        name,
        queryClient.getQueryState(key)?.isInvalidated ?? null,
      ]),
    );
  return { queryClient, stale };
};

describe("invalidateClauses", () => {
  test("a write leaves every clause read of the organization stale, the library's included", async () => {
    const { queryClient, stale } = seeded();
    await invalidateClauses(queryClient, ORG);
    expect(stale()).toEqual({
      library: true,
      list: true,
      renamed: true,
      other: true,
      otherOrganization: false,
    });
  });

  test("a delete leaves the deleted clause's own detail as it was", async () => {
    const { queryClient, stale } = seeded();
    await invalidateClauses(queryClient, ORG, { deleted: "clause-1" });
    expect(stale()).toEqual({
      library: true,
      list: true,
      renamed: false,
      other: true,
      otherOrganization: false,
    });
  });

  test("a body save reads only the detail again; the shown list just goes stale", async () => {
    const { queryClient, stale } = seeded();
    const reads: string[] = [];
    const watch = (name: string, key: readonly unknown[]) =>
      new QueryObserver(queryClient, {
        queryKey: key,
        queryFn: async () => {
          reads.push(name);
          return { seeded: true };
        },
        staleTime: Number.POSITIVE_INFINITY,
      }).subscribe(() => undefined);
    const stops = [
      watch(
        "list",
        knowledgeKeys.clauses.list(ORG, {
          categoryId: null,
          search: "",
          limit: 50,
        }),
      ),
      watch("renamed", knowledgeKeys.clauses.detail(ORG, "clause-1")),
    ];
    await invalidateClauseBody(queryClient, ORG, "clause-1");
    expect(reads).toEqual(["renamed"]);
    expect(stale()).toMatchObject({ library: true, list: true });
    for (const stop of stops) {
      stop();
    }
  });
});
