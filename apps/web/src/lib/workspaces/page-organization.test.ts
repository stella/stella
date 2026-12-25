import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { QueryKey } from "@tanstack/react-query";
import { afterEach, expect, mock, test } from "bun:test";

import { RESOURCE_TYPE, type ResourceType } from "@stll/api-contract";
import { waitFor } from "@stll/test-kit";

import { reviewHistoryOptions } from "@/features/avt/queries";
import { captureSessionQueryOwner } from "@/lib/account/auth-query-owner";
import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";
import {
  claimPage,
  memberOfSession,
  setPageHost,
} from "@/lib/account/page-document";
import { testPageHost } from "@/lib/account/page-document.test-fixtures";
import { sessionOptions } from "@/lib/auth-query-options";
import { installSessionCacheGuard } from "@/lib/session-cache-guard";
import {
  organizationResourceQueryActions,
  WORKSPACE_REALTIME_QUERY_ACTION,
} from "@/lib/workspace-realtime";
import { applyWorkspaceRealtimeQueryActions } from "@/lib/workspace-sse";
import { workspaceOptions } from "@/lib/workspaces/queries";
import {
  CORRESPONDENCE_PAGE_SIZE,
  correspondenceByIdOptions,
  correspondenceInfiniteOptions,
} from "@/lib/workspaces/queries/correspondence";
import {
  entitiesOptions,
  entitiesWindowOptions,
  filesystemEntitiesOptions,
  kanbanGroupOptions,
} from "@/lib/workspaces/queries/entities";
import type { ResourceQueryMeta } from "@/lib/workspaces/resource-query-options";

const workspaceId = "00000000-0000-7000-8000-000000000071";
const ITEM = "00000000-0000-7000-8000-000000000072";
const rows = { workspaceId, filters: [], sorts: [] };

const OTHER_ORGANIZATION = "other-organization";
const SESSION_ELSEWHERE = {
  ...MEMBER_SESSION,
  session: {
    ...MEMBER_SESSION.session,
    activeOrganizationId: OTHER_ORGANIZATION,
  },
} satisfies typeof MEMBER_SESSION;

type Read = { queryKey: QueryKey; meta?: ResourceQueryMeta };

/** What a matter's page reads of its organization, built as the page renders. */
const READS = [
  ["the matter", () => workspaceOptions(workspaceId), [RESOURCE_TYPE.CONTACT]],
  ["the documents", () => entitiesOptions(rows), [RESOURCE_TYPE.USER]],
  [
    "a window of a table",
    () => entitiesWindowOptions({ ...rows, limit: 50 }),
    [RESOURCE_TYPE.USER],
  ],
  [
    "the folder tree",
    () => filesystemEntitiesOptions(rows),
    [RESOURCE_TYPE.USER],
  ],
  [
    "a column of the board",
    () =>
      kanbanGroupOptions({
        ...rows,
        limit: 50,
        groupByPropertyId: ITEM,
        groupValue: null,
      }),
    [RESOURCE_TYPE.USER],
  ],
  [
    "the review history",
    () => reviewHistoryOptions({ workspaceId, runId: ITEM }),
    [RESOURCE_TYPE.USER],
  ],
  [
    "the correspondence",
    () => correspondenceInfiniteOptions(workspaceId, CORRESPONDENCE_PAGE_SIZE),
    [RESOURCE_TYPE.ORGANIZATION],
  ],
  [
    "one message",
    () => correspondenceByIdOptions(workspaceId, ITEM),
    [RESOURCE_TYPE.CONTACT, RESOURCE_TYPE.ORGANIZATION],
  ],
] satisfies readonly (readonly [string, () => Read, readonly ResourceType[]])[];

const CASES = READS.flatMap(([name, build, resources]) =>
  resources.map((resource) => ({ name, build, resource })),
);

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
  setPageHost(null);
});

/** A page of the member's organization that shows one read. */
const openPage = async (build: () => Read) => {
  setPageHost(testPageHost());
  claimPage(memberOfSession(MEMBER_SESSION));
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const uninstall = installSessionCacheGuard(client, {
    isAuthFlowPage: () => false,
    reloadDocument: () => undefined,
    reloadDocumentAt: () => undefined,
  });
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  const read = mock(async () => await Promise.resolve(0));
  const render = () => {
    const { queryKey, meta } = build();
    return {
      queryKey,
      ...(meta === undefined ? {} : { meta }),
      queryFn: read,
    };
  };
  const observer = new QueryObserver(client, render());
  const unsubscribe = observer.subscribe(() => undefined);
  const settled = async () => {
    await waitFor(() => (client.isFetching() === 0 ? true : undefined), {
      description: "the page's reads",
    });
  };
  await settled();
  cleanups.push(() => {
    unsubscribe();
    uninstall();
    client.clear();
  });
  return {
    client,
    settled,
    reads: () => read.mock.calls.length,
    renderAgain: () => {
      observer.setOptions(render());
    },
    change: (organizationId: string, resource: ResourceType) => {
      const actions = organizationResourceQueryActions({
        queryClient: client,
        organizationId,
        resources: [resource],
        owner: captureSessionQueryOwner(client),
      });
      applyWorkspaceRealtimeQueryActions(
        client,
        actions.map((action) => ({
          type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
          ...action,
        })),
      );
      return actions.length;
    },
  };
};

test.each(CASES)(
  "$name is read again after a change of its organization's $resource",
  async ({ build, resource }) => {
    const page = await openPage(build);
    expect(page.reads()).toBe(1);
    const reached = page.change(
      MEMBER_SESSION.session.activeOrganizationId,
      resource,
    );
    await page.settled();
    expect({ reached, reads: page.reads() }).toEqual({ reached: 1, reads: 2 });
  },
);

test.each(CASES)(
  "$name of the page left behind stays out of the next organization's $resource",
  async ({ build, resource }) => {
    const page = await openPage(build);
    page.client.setQueryData(sessionOptions.queryKey, SESSION_ELSEWHERE);
    page.renderAgain();
    await page.settled();
    const { queryKey } = build();
    expect(page.client.getQueryState(queryKey)).toBeDefined();
    const before = page.reads();

    const reached = page.change(OTHER_ORGANIZATION, resource);
    await page.settled();
    expect({ reached, reads: page.reads() - before }).toEqual({
      reached: 0,
      reads: 0,
    });
    expect(page.client.getQueryState(queryKey)?.isInvalidated).toBe(false);
  },
);

test("a read built before the page belongs to anyone is reached by no organization", () => {
  setPageHost(testPageHost());
  const { meta } = workspaceOptions(workspaceId);
  expect(meta.resourceReads.organizationReads.organizationId).toBeNull();
});
