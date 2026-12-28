import { QueryClient } from "@tanstack/react-query";
import { expect, test } from "bun:test";

import { REALTIME_EVENT_TYPE, RESOURCE_TYPE } from "@stll/api-contract";

import { chatFileDocumentsOptions } from "@/features/chat/chat-file-documents-queries";
import { captureSessionQueryOwner } from "@/lib/account/auth-query-owner";
import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";
import { sessionOptions } from "@/lib/auth-query-options";
import { toSafeId } from "@/lib/safe-id";
import { getWorkspaceRealtimeQueryActions } from "@/lib/workspace-realtime";
import { applyResourceQueryActions } from "@/testing/resource-query-actions.test-fixtures";

const ORGANIZATION_ID = "org-fixture";
const USER_ID = "user-fixture";

test.each([
  ["a document changes", RESOURCE_TYPE.ENTITY, true],
  ["a matter changes", RESOURCE_TYPE.WORKSPACE, true],
  ["an invoice changes", RESOURCE_TYPE.INVOICE, false],
] as const)(
  "where a chat's files were saved, when %s in any matter",
  async (_, resourceType, readAgain) => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(sessionOptions.queryKey, {
      ...MEMBER_SESSION,
      user: { ...MEMBER_SESSION.user, id: USER_ID },
      session: {
        ...MEMBER_SESSION.session,
        userId: USER_ID,
        activeOrganizationId: ORGANIZATION_ID,
      },
    });
    const options = chatFileDocumentsOptions({
      activeOrganizationId: ORGANIZATION_ID,
      threadRef: {
        scope: "global",
        threadId: toSafeId<"chatThread">("thread-fixture"),
      },
      userId: USER_ID,
    });
    // Built with its declaration, which an event is matched against.
    queryClient.getQueryCache().build(queryClient, {
      queryKey: options.queryKey,
      meta: options.meta,
    });
    queryClient.setQueryData(options.queryKey, {
      type: "complete",
      documents: [],
    });

    await applyResourceQueryActions(
      queryClient,
      getWorkspaceRealtimeQueryActions(
        { type: REALTIME_EVENT_TYPE.RESOURCE_SET_UPDATED, resourceType },
        {
          queryClient,
          workspaceId: "matter-fixture",
          owner: captureSessionQueryOwner(queryClient),
        },
      ),
    );

    expect(queryClient.getQueryState(options.queryKey)?.isInvalidated).toBe(
      readAgain,
    );
    queryClient.clear();
  },
);
