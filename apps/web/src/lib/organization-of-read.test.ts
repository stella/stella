import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, mock, test } from "bun:test";
import { setImmediate as nextMacrotask } from "node:timers/promises";

import { RESOURCE_TYPE } from "@stll/api-contract";

import {
  captureSessionQueryOwner,
  organizationOfRead,
} from "@/lib/account/auth-query-owner";
import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";
import { sessionOptions } from "@/lib/auth-query-options";
import { installSessionCacheGuard } from "@/lib/session-cache-guard";
import {
  organizationResourceQueryActions,
  WORKSPACE_REALTIME_QUERY_ACTION,
} from "@/lib/workspace-realtime";
import { applyWorkspaceRealtimeQueryActions } from "@/lib/workspace-sse";
import { workspaceMembersOptions } from "@/lib/workspaces/queries/workspace-members";

const FIRST = "organization-first";
const SECOND = "organization-second";
const { meta, queryKey } = workspaceMembersOptions(
  "00000000-0000-7000-8000-000000000062",
);

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

/** A tab, with or without the guard that empties the cache on a switch. */
const openTab = ({ guarded }: { guarded: boolean }) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  if (guarded) {
    cleanups.push(
      installSessionCacheGuard(client, {
        isAuthFlowPage: () => false,
        reloadDocument: () => undefined,
        reloadDocumentAt: () => undefined,
      }),
    );
  }
  cleanups.push(() => client.clear());
  return {
    client,
    enter: (organizationId: string) => {
      client.setQueryData(sessionOptions.queryKey, {
        ...MEMBER_SESSION,
        session: {
          ...MEMBER_SESSION.session,
          activeOrganizationId: organizationId,
        },
      });
      return captureSessionQueryOwner(client);
    },
    /** A matter's members on screen, answered once already. */
    openMatter: () => {
      const read = mock(async () => await Promise.resolve("read again"));
      const observer = new QueryObserver(client, {
        queryKey,
        meta,
        initialData: "as first read",
        queryFn: read,
      });
      cleanups.push(observer.subscribe(() => undefined));
      return {
        reads: () => read.mock.calls.length,
        shown: () => observer.getCurrentResult().data,
        organization: () => organizationOfRead(observer.getCurrentQuery()),
      };
    },
    /** An event of an organization, as heard by whoever `owner` is. */
    hear: async (
      organizationId: string,
      owner = captureSessionQueryOwner(client),
    ) => {
      applyWorkspaceRealtimeQueryActions(
        client,
        organizationResourceQueryActions({
          queryClient: client,
          organizationId,
          resources: [RESOURCE_TYPE.USER],
          owner,
        }).map((action) => ({
          type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
          ...action,
        })),
      );
      await nextMacrotask();
    },
  };
};

describe("a matter's read and the events of organizations", () => {
  test("only the organization it was read in reaches it", async () => {
    const tab = openTab({ guarded: true });
    tab.enter(FIRST);
    const matter = tab.openMatter();
    await tab.hear(SECOND);
    expect(matter.reads()).toBe(0);
    await tab.hear(FIRST);
    expect(matter.reads()).toBe(1);
  });

  test.each([{ guarded: true }, { guarded: false }])(
    "after a switch of organization the old read stays as it was (cache emptied: $guarded)",
    async ({ guarded }) => {
      const tab = openTab({ guarded });
      const before = tab.enter(FIRST);
      const matter = tab.openMatter();
      const after = tab.enter(SECOND);
      await tab.hear(SECOND, after);
      await tab.hear(FIRST, after);
      await tab.hear(FIRST, before);
      expect(matter.reads()).toBe(0);
      expect(matter.shown()).not.toBe("read again");
      expect(matter.organization()).toBe(FIRST);
    },
  );

  test("the same matter opened after the switch belongs to the new organization", async () => {
    const tab = openTab({ guarded: true });
    tab.enter(FIRST);
    tab.openMatter();
    tab.enter(SECOND);
    await nextMacrotask();
    const reopened = tab.openMatter();
    expect(reopened.organization()).toBe(SECOND);
    await tab.hear(SECOND);
    expect(reopened.reads()).toBe(1);
  });

  test("one opened through a link waits until the organization is known", async () => {
    const tab = openTab({ guarded: true });
    const matter = tab.openMatter();
    expect(matter.organization()).toBeUndefined();
    await tab.hear(FIRST);
    expect(matter.reads()).toBe(0);
    tab.enter(FIRST);
    expect(matter.organization()).toBe(FIRST);
    await tab.hear(SECOND);
    expect(matter.reads()).toBe(0);
    await tab.hear(FIRST);
    expect(matter.reads()).toBe(1);
  });
});
