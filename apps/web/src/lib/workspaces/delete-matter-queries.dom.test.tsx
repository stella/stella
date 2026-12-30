import {
  keepPreviousData,
  onlineManager,
  QueryClient,
  QueryObserver,
} from "@tanstack/react-query";
import type { QueryKey } from "@tanstack/react-query";
import { describe, expect, test } from "bun:test";
import path from "node:path";

import { MATTER_VISIBILITY } from "@stll/api-contract/matter-visibility";
import { RESOURCE_TYPE } from "@stll/api-contract/resource-ref";
import { waitFor } from "@stll/test-kit";

import { groupedChatThreadsOptions } from "@/features/chat/grouped-threads-query";
import { detached } from "@/lib/detached";
import { toSafeId } from "@/lib/safe-id";
import {
  searchAggregationsOptions,
  searchFacetOptions,
  searchInfiniteOptions,
} from "@/lib/search";
import {
  deleteMatterQueries,
  dropEndedMatterAnswers,
  removeMatterQueries,
  showMatterPage,
} from "@/lib/workspaces/delete-matter-queries";
import {
  overviewOptions,
  workspaceOptions,
  workspacesOptions,
  workspacesRouteOptions,
} from "@/lib/workspaces/queries";
import type { WorkspacesData } from "@/lib/workspaces/queries";
import { legalListsOptions } from "@/lib/workspaces/queries/legal-lists";
import { propertiesOptions } from "@/lib/workspaces/queries/properties";
import { timeApprovalQueueOptions } from "@/lib/workspaces/queries/time-approvals";
import { viewsOptions } from "@/lib/workspaces/queries/views";
import { workflowOptions } from "@/lib/workspaces/queries/workspace";
import { workspaceMemberPreviewsOptions } from "@/lib/workspaces/queries/workspace-member-previews";
import type { ResourceQueryMeta } from "@/lib/workspaces/resource-query-options";
import { memoriesOptions } from "@/routes/_protected.settings/-queries/memories";
import { auditLogOptions } from "@/routes/_protected.settings/organization/-queries/audit-logs";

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

  type Question = { queryKey: QueryKey; meta?: ResourceQueryMeta };

  /** A view that shows `shown` and is answered `next` when it reads again. */
  const viewOf = (
    queryClient: QueryClient,
    { queryKey, meta }: Question,
    { shown, next }: Record<"shown" | "next", ReturnType<typeof answer>>,
  ) => {
    queryClient.setQueryData(queryKey, shown);
    const reads: string[] = [];
    const observer = new QueryObserver(queryClient, {
      queryKey,
      ...(meta !== undefined && { meta }),
      queryFn: async () => {
        reads.push("read");
        return await Promise.resolve(next);
      },
      staleTime: Infinity,
    });
    const stop = observer.subscribe(() => undefined);
    return { observer, reads, stop };
  };

  const search = {
    enabled: true,
    organizationId: ORGANIZATION_ID,
    userId: USER_ID,
    query: "Kestrel",
    workspaceIds: [WORKSPACE_ID, "kept"],
    types: [],
    kinds: [],
    editedByUserIds: [],
    mimeTypes: [],
  };
  const LISTS_ACROSS_MATTERS: Record<string, Question> = {
    "search hits": searchInfiniteOptions(search),
    "search counts": searchAggregationsOptions(search),
    "search filter choices": searchFacetOptions({
      ...search,
      facet: "editor",
      search: "",
    }),
    "chat history": groupedChatThreadsOptions({
      activeOrganizationId: ORGANIZATION_ID,
      userId: USER_ID,
      workspaceId: WORKSPACE_ID,
    }),
    memories: memoriesOptions({
      activeOrganizationId: ORGANIZATION_ID,
      userId: USER_ID,
      workspaceId: WORKSPACE_ID,
    }),
    "submitted time": timeApprovalQueueOptions(ORGANIZATION_ID, USER_ID, {
      matter: WORKSPACE_ID,
    }),
    "audit log": auditLogOptions({
      viewer: { organizationId: ORGANIZATION_ID, userId: USER_ID },
      key: { workspaceId: toSafeId<"workspace">(WORKSPACE_ID) },
    }),
    "members of several matters": workspaceMemberPreviewsOptions({
      organizationId: ORGANIZATION_ID,
      userId: USER_ID,
      workspaceIds: [WORKSPACE_ID, "kept"],
    }),
  };

  test.each(Object.entries(LISTS_ACROSS_MATTERS))(
    "a list filtered by the matter reads again: %s",
    async (_name, question) => {
      for (const closed of [false, true]) {
        const queryClient = new QueryClient();
        const { observer, stop } = viewOf(queryClient, question, {
          shown: answer(WORKSPACE_ID, "kept"),
          next: answer("kept"),
        });

        if (closed) {
          await removeMatterQueries(queryClient, WORKSPACE_ID);
        } else {
          dropEndedMatterAnswers(queryClient, WORKSPACE_ID);
        }
        const shown = await waitFor(
          () =>
            observer.getCurrentResult().isFetching
              ? undefined
              : { data: observer.getCurrentResult().data },
          { description: "the read to end" },
        );

        expect(shown.data).toEqual(answer("kept"));
        stop();
        queryClient.clear();
      }
    },
  );

  const OWN: Question[] = [
    workspaceOptions(WORKSPACE_ID),
    legalListsOptions(WORKSPACE_ID),
  ];
  const ownViews = (queryClient: QueryClient) =>
    OWN.map((question) =>
      viewOf(queryClient, question, {
        shown: answer(WORKSPACE_ID),
        next: answer(),
      }),
    );
  const REFUSED = {
    data: undefined,
    error: { status: 404 },
    fetchStatus: "idle",
    status: "error",
  };

  test("the matter's own views are left to close as they are", async () => {
    const queryClient = new QueryClient();
    const leave = showMatterPage(queryClient, WORKSPACE_ID);
    const views = ownViews(queryClient);
    const outside = ownViews(queryClient);

    dropEndedMatterAnswers(queryClient, WORKSPACE_ID);

    for (const { observer } of views) {
      expect(observer.getCurrentResult().data).toEqual(answer(WORKSPACE_ID));
    }

    // The page lets go first, its views right after it.
    leave();
    for (const { stop } of views) {
      stop();
    }
    await waitFor(
      () => outside.every(({ observer }) => observer.getCurrentResult().error),
      { description: "the views outside the page to end" },
    );
    for (const { observer } of outside) {
      expect(observer.getCurrentResult()).toMatchObject(REFUSED);
    }
    for (const { reads, stop } of [...views, ...outside]) {
      expect(reads).toEqual([]);
      stop();
    }
    queryClient.clear();
  });

  test("a page that leaves a matter still open changes nothing", async () => {
    const queryClient = new QueryClient();
    const leave = showMatterPage(queryClient, WORKSPACE_ID);
    const outside = ownViews(queryClient);
    leave();
    await Promise.resolve();
    await Promise.resolve();
    for (const { observer, reads, stop } of outside) {
      expect(observer.getCurrentResult().data).toEqual(answer(WORKSPACE_ID));
      expect(reads).toEqual([]);
      stop();
    }
    queryClient.clear();
  });

  test("a read under way for a view outside the matter's page is stopped", async () => {
    const queryClient = new QueryClient();
    const late = Promise.withResolvers<ReturnType<typeof answer>>();
    const observer = new QueryObserver(queryClient, {
      ...OWN[0],
      queryKey: workspaceOptions(WORKSPACE_ID).queryKey,
      queryFn: async () => await late.promise,
    });
    const stop = observer.subscribe(() => undefined);

    dropEndedMatterAnswers(queryClient, WORKSPACE_ID);
    expect(observer.getCurrentResult()).toMatchObject(REFUSED);
    late.resolve(answer(WORKSPACE_ID));
    await late.promise;
    await Promise.resolve();

    expect(observer.getCurrentResult()).toMatchObject(REFUSED);
    stop();
    queryClient.clear();
  });

  test("a suspense view keeps its answer until it reads again", () => {
    const queryClient = new QueryClient();
    const { queryKey }: Question = workspaceOptions(WORKSPACE_ID);
    queryClient.setQueryData(queryKey, answer(WORKSPACE_ID));
    const observer = new QueryObserver(queryClient, {
      queryKey,
      queryFn: async () => await Promise.resolve(answer()),
      staleTime: Infinity,
      suspense: true,
    });
    const stop = observer.subscribe(() => undefined);

    dropEndedMatterAnswers(queryClient, WORKSPACE_ID);

    expect(observer.getCurrentResult()).toMatchObject({
      ...REFUSED,
      data: answer(WORKSPACE_ID),
    });
    expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
    stop();
    queryClient.clear();
  });

  test.each([
    { source: "still cached", cached: true },
    { source: "no longer cached", cached: false },
  ])(
    "an answer held over from the key before is let go: $source",
    async ({ cached }) => {
      const queryClient = new QueryClient();
      const next = Promise.withResolvers<ReturnType<typeof answer>>();
      const optionsOf = (term: string) => ({
        queryKey: ["search", term],
        queryFn: async () => await next.promise,
        placeholderData: keepPreviousData<ReturnType<typeof answer>>,
        staleTime: Infinity,
      });
      const observe = (term: string, ...ids: string[]) => {
        queryClient.setQueryData(["search", term], answer(...ids));
        const observer = new QueryObserver(queryClient, optionsOf(term));
        const stop = observer.subscribe(() => undefined);
        // The person types on: another key, whose answer is still under way.
        observer.setOptions(optionsOf(`${term} Lane`));
        return { observer, stop };
      };
      const ended = observe("Kestrel", WORKSPACE_ID, "kept");
      const other = observe("Heron", "kept");
      expect(ended.observer.getCurrentResult().data).toEqual(
        answer(WORKSPACE_ID, "kept"),
      );
      if (!cached) {
        queryClient.removeQueries({ queryKey: ["search", "Kestrel"] });
      }

      dropEndedMatterAnswers(queryClient, WORKSPACE_ID);

      expect(ended.observer.getCurrentResult().data).toBeUndefined();
      // The view renders again before its own answer is in.
      ended.observer.setOptions(optionsOf("Kestrel Lane"));
      expect(ended.observer.getCurrentResult().data).toBeUndefined();
      expect(other.observer.getCurrentResult()).toMatchObject({
        data: answer("kept"),
        isPlaceholderData: true,
      });

      next.resolve(answer("kept", "new"));
      const shown = await waitFor(
        () => ended.observer.getCurrentResult().data,
        { description: "the new answer" },
      );
      expect(shown).toEqual(answer("kept", "new"));
      ended.stop();
      other.stop();
      queryClient.clear();
    },
  );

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

describe("answers a suspense view shows", () => {
  type Matter = WorkspacesData["workspaces"][number];
  const matter = (id: string, name: string): Matter => ({
    client: null,
    clientId: null,
    color: null,
    createdAt: "2026-09-01T09:00:00.000Z",
    entityCount: 0,
    id: toSafeId<"workspace">(id),
    lastActivityAt: "2026-10-01T09:00:00.000Z",
    leadUserId: null,
    members: [],
    name,
    nextDeadline: null,
    openTaskCount: 0,
    reference: "M-2026-001",
    status: "active",
    visibility: MATTER_VISIBILITY.allMembers,
  });
  const listOf = (...workspaces: Matter[]): WorkspacesData => ({
    creationCapacity: { canCreate: true, limit: 1000 },
    workspaces,
  });
  const ENDED = matter(WORKSPACE_ID, "Lease renewal Vinohrady");
  const KEPT = matter("kept", "Shareholder dispute Brno");
  const BOTH = listOf(ENDED, KEPT);
  const REST = listOf(KEPT);
  const ACTIVE = workspacesRouteOptions(ORGANIZATION_ID);
  const ARCHIVED = workspacesRouteOptions(ORGANIZATION_ID, "archived");

  type Question = { queryKey: QueryKey; meta?: ResourceQueryMeta };

  /** Reads are answered by hand, in the order they were asked. */
  const suspenseView = (
    { meta, queryKey }: Question = ACTIVE,
    data: unknown = BOTH,
  ) => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(queryKey, data);
    const reads: ReturnType<typeof Promise.withResolvers<unknown>>[] = [];
    const observer = new QueryObserver<unknown>(queryClient, {
      queryKey,
      ...(meta !== undefined && { meta }),
      queryFn: async () => {
        const read = Promise.withResolvers<unknown>();
        reads.push(read);
        return await read.promise;
      },
      staleTime: Infinity,
      suspense: true,
    });
    const shown: unknown[] = [];
    const stop = observer.subscribe((result) => {
      shown.push(result.data);
    });
    return {
      observer,
      queryClient,
      reads,
      shown,
      cached: () => queryClient.getQueryData(queryKey),
      startReading: async () => {
        detached(
          queryClient.invalidateQueries({ queryKey }),
          "matter-list-test.read",
        );
        await waitFor(() => reads.at(0), { description: "the first read" });
      },
      settled: async () =>
        await waitFor(
          () => (queryClient.isFetching() === 0 ? true : undefined),
          { description: "the reads to end" },
        ),
      close: () => {
        stop();
        queryClient.clear();
      },
    };
  };

  test.each([
    { list: "active", question: ACTIVE, fails: false },
    { list: "active", question: ACTIVE, fails: true },
    { list: "archived", question: ARCHIVED, fails: false },
  ])(
    "the $list matter list loses the matter at once and is read again, failing: $fails",
    async ({ fails, question }) => {
      const view = suspenseView(question);

      dropEndedMatterAnswers(view.queryClient, WORKSPACE_ID);
      expect(view.cached()).toEqual(REST);
      expect(view.observer.getCurrentResult().data).toEqual(REST);

      await waitFor(() => view.reads.at(0), { description: "the read" });
      if (fails) {
        view.reads.at(0)?.reject(new TypeError("The connection closed"));
      } else {
        view.reads.at(0)?.resolve(REST);
      }
      await view.settled();
      expect(view.observer.getCurrentResult()).toMatchObject({
        data: REST,
        status: fails ? "error" : "success",
      });
      expect(view.reads).toHaveLength(1);
      expect(view.shown).not.toContain(undefined);
      view.close();
    },
  );

  test("a matter list being read loses the matter at once, and again if the answer names it", async () => {
    const view = suspenseView();
    await view.startReading();

    dropEndedMatterAnswers(view.queryClient, WORKSPACE_ID);
    expect(view.cached()).toEqual(REST);
    expect(view.observer.getCurrentResult().data).toEqual(REST);

    view.reads.at(0)?.resolve(BOTH);
    await waitFor(() => view.reads.at(1), { description: "the second read" });
    expect(view.cached()).toEqual(REST);
    view.reads.at(1)?.resolve(REST);
    await view.settled();
    expect(view.cached()).toEqual(REST);
    expect(view.shown).not.toContain(undefined);
    view.close();
  });

  test.each([{ waiting: false }, { waiting: true }])(
    "a matter list loses the matter at once while offline, a read waiting: $waiting",
    async ({ waiting }) => {
      const wasOnline = onlineManager.isOnline();
      onlineManager.setOnline(false);
      const view = suspenseView();
      try {
        if (waiting) {
          await view.queryClient.invalidateQueries({
            queryKey: ACTIVE.queryKey,
          });
          expect(view.observer.getCurrentResult().fetchStatus).toBe("paused");
          expect(view.cached()).toEqual(BOTH);
        }

        dropEndedMatterAnswers(view.queryClient, WORKSPACE_ID);

        expect(view.cached()).toEqual(REST);
        expect(view.observer.getCurrentResult()).toMatchObject({
          data: REST,
          fetchStatus: "paused",
        });
        expect(view.reads).toHaveLength(0);
      } finally {
        view.close();
        onlineManager.setOnline(wasOnline);
      }
    },
  );

  test("a matter list that names the matter elsewhere is emptied", () => {
    const view = suspenseView(
      ACTIVE,
      listOf(ENDED, matter("kept", `Follows ${WORKSPACE_ID}`)),
    );
    dropEndedMatterAnswers(view.queryClient, WORKSPACE_ID);
    expect(view.cached()).toBeUndefined();
    view.close();
  });

  const organizationReads = {
    resourceReads: {
      resources: [RESOURCE_TYPE.WORKSPACE],
      scope: { type: "organization", organizationId: ORGANIZATION_ID },
    },
  } satisfies ResourceQueryMeta;
  test.each<[string, unknown]>([
    [
      "chat thread",
      {
        messages: [
          { id: "m1", parts: [{ type: "tool", workspaceId: WORKSPACE_ID }] },
          {
            id: "m2",
            parts: [{ type: "text", text: "The lease ends in May." }],
          },
        ],
      },
    ],
    [
      "list read in pages",
      {
        pages: [
          { items: [KEPT], nextCursor: `after:${WORKSPACE_ID}` },
          { items: [ENDED], nextCursor: null },
        ],
        pageParams: [null, "2"],
      },
    ],
  ])("a %s that names the matter is emptied", (name, data) => {
    const view = suspenseView(
      { queryKey: [name], meta: organizationReads },
      data,
    );
    dropEndedMatterAnswers(view.queryClient, WORKSPACE_ID);
    expect(view.cached()).toBeUndefined();
    expect(view.observer.getCurrentResult().data).toBeUndefined();
    view.close();
  });

  test.each([{ reading: false }, { reading: true }])(
    "after a delete the matter list comes from a read started since, one under way: $reading",
    async ({ reading }) => {
      const view = suspenseView();
      if (reading) {
        await view.startReading();
      }
      const before = view.reads.length;

      let deleted = false;
      const deleting = (async () => {
        await deleteMatterQueries({
          activeOrganizationId: ORGANIZATION_ID,
          queryClient: view.queryClient,
          userId: USER_ID,
          workspaceId: WORKSPACE_ID,
        });
        deleted = true;
      })();
      await waitFor(() => view.reads.at(before), {
        description: "a read since the delete",
      });
      expect(view.cached()).toEqual(REST);

      // Answered without the matter, so only its age tells it apart.
      const old = listOf(matter("old", "Tenancy Olomouc"));
      for (const read of view.reads.slice(0, before)) {
        read.resolve(old);
      }
      await waitFor(
        () => {
          for (const read of view.reads.slice(before)) {
            read.resolve(REST);
          }
          return deleted ? true : undefined;
        },
        { description: "the delete to settle" },
      );
      await deleting;
      await view.settled();

      expect(view.cached()).toEqual(REST);
      expect(view.shown).not.toContainEqual(old);
      expect(view.shown).not.toContain(undefined);
      view.close();
    },
  );
});

describe("deleted entity query ownership", () => {
  test("ends observed matter queries and removes the others and the lists that held the matter", async () => {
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

    const left = queryClient
      .getQueryCache()
      .getAll()
      .filter(({ queryKey }) => queryKey.includes(WORKSPACE_ID));
    expect(left).toHaveLength(unsubscribes.length);
    for (const { state } of left) {
      expect(state).toMatchObject({ data: undefined, status: "error" });
    }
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
        "../../components/workspaces/matter-deletion-dialog.tsx",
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
