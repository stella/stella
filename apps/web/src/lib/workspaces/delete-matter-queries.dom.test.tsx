import {
  keepPreviousData,
  QueryClient,
  QueryObserver,
} from "@tanstack/react-query";
import { describe, expect, test } from "bun:test";
import path from "node:path";

import { waitFor } from "@stll/test-kit";

import {
  deleteMatterQueries,
  dropEndedMatterAnswers,
} from "@/lib/workspaces/delete-matter-queries";
import {
  overviewOptions,
  workspaceOptions,
  workspacesOptions,
} from "@/lib/workspaces/queries";
import { propertiesOptions } from "@/lib/workspaces/queries/properties";
import { viewsOptions } from "@/lib/workspaces/queries/views";
import { workflowOptions } from "@/lib/workspaces/queries/workspace";

const WORKSPACE_ID = "workspace-to-delete";
const ORGANIZATION_ID = "organization";
const USER_ID = "user";

describe("answers that name a matter closed to the reader", () => {
  const answer = (...ids: string[]) => ids.map((id) => ({ workspaceId: id }));

  test("a view on screen shows nothing old while it reads again", async () => {
    const queryClient = new QueryClient();
    const next = Promise.withResolvers<ReturnType<typeof answer>>();
    const queryKey = ["search", "Kestrel"];
    queryClient.setQueryData(queryKey, answer(WORKSPACE_ID, "kept"));
    const observer = new QueryObserver(queryClient, {
      queryKey,
      queryFn: async () => await next.promise,
      placeholderData: keepPreviousData,
      staleTime: Infinity,
    });
    const stop = observer.subscribe(() => undefined);

    dropEndedMatterAnswers(queryClient, WORKSPACE_ID);
    expect(observer.getCurrentResult().data).toBeUndefined();

    next.resolve(answer("kept"));
    const shown = await waitFor(() => observer.getCurrentResult().data, {
      description: "the new answer",
    });
    expect(shown).toEqual(answer("kept"));
    stop();
    queryClient.clear();
  });

  test("an answer asked for before the matter ended is not kept", async () => {
    const queryClient = new QueryClient();
    const late = Promise.withResolvers<ReturnType<typeof answer>>();
    const queryKey = ["undeclared"];
    const read = queryClient.query({
      queryKey,
      queryFn: async () => await late.promise,
    });
    dropEndedMatterAnswers(queryClient, WORKSPACE_ID);
    late.resolve(answer(WORKSPACE_ID));
    // The page waiting for it is answered; the cache forgets it.
    expect(await read).toEqual(answer(WORKSPACE_ID));
    await waitFor(() => queryClient.getQueryData(queryKey) === undefined, {
      description: "the forgotten answer",
    });
    queryClient.clear();
  });

  test("other matters and open work stay", () => {
    const queryClient = new QueryClient();
    const other = workspaceOptions("other");
    const observer = new QueryObserver(queryClient, {
      ...other,
      enabled: false,
    });
    const openWork = new QueryObserver(queryClient, {
      queryKey: ["open-work"],
      initialData: "draft",
      enabled: false,
    });
    // Attaches the declaration, then leaves the answer unwatched.
    observer.subscribe(() => undefined)();
    const stop = openWork.subscribe(() => undefined);
    const query = queryClient.getQueryCache().find({
      queryKey: other.queryKey,
      exact: true,
    });
    query?.setState({ status: "success", fetchStatus: "idle" });

    dropEndedMatterAnswers(queryClient, WORKSPACE_ID);

    expect(queryClient.getQueryState(other.queryKey)).toBeDefined();
    expect(queryClient.getQueryData(["open-work"])).toBe("draft");
    stop();
    queryClient.clear();
  });
});

describe("deleted entity query ownership", () => {
  test("removes observed matter queries and the lists that held the matter", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const detailObserver = new QueryObserver(queryClient, {
      ...workspaceOptions(WORKSPACE_ID),
      enabled: false,
    });
    const overviewObserver = new QueryObserver(queryClient, {
      ...overviewOptions({
        workspaceId: WORKSPACE_ID,
        organizationId: ORGANIZATION_ID,
      }),
      enabled: false,
    });
    const workflowObserver = new QueryObserver(queryClient, {
      ...workflowOptions({ key: { workspaceId: WORKSPACE_ID } }),
      enabled: false,
    });
    const unsubscribes = [
      detailObserver.subscribe(() => undefined),
      overviewObserver.subscribe(() => undefined),
      workflowObserver.subscribe(() => undefined),
    ];
    queryClient.setQueryData(propertiesOptions(WORKSPACE_ID).queryKey, []);
    queryClient.setQueryData(viewsOptions(WORKSPACE_ID).queryKey, []);
    const listKey = workspacesOptions(ORGANIZATION_ID).queryKey;
    queryClient.setQueryData(listKey, {
      creationCapacity: { canCreate: true, limit: 1000 },
      workspaces: [],
    });

    await deleteMatterQueries({
      activeOrganizationId: ORGANIZATION_ID,
      queryClient,
      userId: USER_ID,
      workspaceId: WORKSPACE_ID,
    });

    expect(
      queryClient
        .getQueryCache()
        .getAll()
        .filter(({ queryKey }) => queryKey.includes(WORKSPACE_ID)),
    ).toEqual([]);
    expect(queryClient.isFetching()).toBe(0);
    // Nobody is looking at the list: it is read anew instead of shown stale.
    expect(queryClient.getQueryState(listKey)).toBeUndefined();

    for (const unsubscribe of unsubscribes) {
      unsubscribe();
    }
    queryClient.clear();
  });

  test("matter delete success uses the deletion helper", async () => {
    const source = await Bun.file(
      path.resolve(
        import.meta.dir,
        "../../components/workspaces/matter-context-menu.tsx",
      ),
    ).text();
    expect(deleteSuccessWithoutHelper(source)).toEqual([]);
  });

  test("census fixture catches family invalidation after deletion", () => {
    const fixture = `
      await deleteWorkspace.mutateAsync({ workspaceId }, {
        onSuccess: () => {
          queryClient.invalidateQueries({ queryKey: workspacesKeys.all });
        },
        onError: reportError,
      });
    `;
    expect(deleteSuccessWithoutHelper(fixture)).toEqual([
      "deleteWorkspace.mutateAsync",
    ]);
  });
});

const deleteSuccessWithoutHelper = (source: string): string[] =>
  [
    ...source.matchAll(
      /\b(delete\w*)\.mutateAsync\([\s\S]*?onSuccess:\s*\([^)]*\)\s*=>\s*\{([\s\S]*?)\n\s*\},\n\s*onError:/gu,
    ),
  ].flatMap(([, mutation, success]) =>
    mutation !== undefined &&
    success !== undefined &&
    success.includes("invalidateQueries") &&
    !success.includes("deleteMatterQueries")
      ? [`${mutation}.mutateAsync`]
      : [],
  );
