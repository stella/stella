import { queryOptions } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { Result } from "better-result";

import { RESOURCE_TYPE } from "@stll/api-contract";
import type { ChatToolGrantScope } from "@stll/api-contract/chat-tool-grants";

import type {
  ApprovalToolName,
  ToolApprovalGrant,
} from "@/components/chat/chat-ui-tools";
import {
  getExternalMcpConnectorApprovalGrant,
  isToolApprovalGrant,
} from "@/components/chat/chat-ui-tools";
import { chatKeys } from "@/features/chat/chat-query-contract";
import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { STALE_TIME } from "@/lib/consts";
import { unwrapApiResponse } from "@/lib/errors/api";
import { toSafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

type ChatToolGrantsKey = {
  activeOrganizationId: string;
  threadId: string;
  userId: string;
};

/**
 * The stored approvals the API applies in this conversation. The API skips
 * the prompt for calls these cover; the client reads them only to answer
 * cards that were already asking when a grant was added.
 */
export const chatToolGrantsOptions = ({
  activeOrganizationId,
  threadId,
  userId,
}: ChatToolGrantsKey) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: chatKeys.toolGrants(activeOrganizationId, userId, threadId),
      queryFn: async ({ signal }) => {
        const response = await api.chat["tool-grants"].get({
          query: { threadId: toSafeId<"chatThread">(threadId) },
          fetch: { signal },
        });
        return unwrapApiResponse(response);
      },
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      resources: [RESOURCE_TYPE.CHAT_THREAD],
      scope: { type: "organization", organizationId: activeOrganizationId },
    },
  );

export type ChatToolGrantsResponse = Awaited<
  ReturnType<NonNullable<ReturnType<typeof chatToolGrantsOptions>["queryFn"]>>
>;

/** The approvals the user gave for every chat, as Settings lists them. */
export const standingToolGrantsOptions = ({
  activeOrganizationId,
  userId,
}: Omit<ChatToolGrantsKey, "threadId">) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: chatKeys.standingToolGrants(activeOrganizationId, userId),
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api.chat["tool-grants"].get({ query: {}, fetch: { signal } }),
        ),
      staleTime: 0,
      retry: false,
    }),
    {
      // Disconnecting a service takes its permission along.
      resources: [RESOURCE_TYPE.USER, RESOURCE_TYPE.MCP_CONNECTOR],
      scope: {
        type: "organization",
        organizationId: activeOrganizationId,
        userId,
      },
    },
  );

export type StandingToolGrant = ChatToolGrantsResponse["grants"][number];

export const removeStandingToolGrant = async (id: string) =>
  await invokeAppOnlyWrite("chat.tool-grants.delete", async () =>
    unwrapApiResponse(
      await api.chat["tool-grants"]({
        grantId: toSafeId<"chatToolGrant">(id),
      }).delete(),
    ),
  );

/** Whether the API holds a grant covering `toolName` in this conversation now. */
const readChatToolGrantCoverage = async ({
  threadId,
  toolName,
}: {
  threadId: string;
  toolName: ApprovalToolName;
}) =>
  unwrapApiResponse(
    await api.chat["tool-grants"].coverage.get({
      query: { threadId: toSafeId<"chatThread">(threadId), toolName },
    }),
  );

/**
 * Whether a stored grant still covers a tool. The API resolves the exact tool
 * or connector; the cached grants only decide whether to ask, and are read
 * again when it says no.
 */
export const confirmStoredChatToolGrant = async ({
  activeOrganizationId,
  queryClient,
  threadId,
  toolName,
  userId,
}: ChatToolGrantsKey & {
  queryClient: QueryClient;
  toolName: ApprovalToolName;
}): Promise<boolean> => {
  const coverage = await Result.tryPromise(
    async () => await readChatToolGrantCoverage({ threadId, toolName }),
  );
  if (Result.isError(coverage) || !coverage.value.covered) {
    await queryClient.invalidateQueries({
      queryKey: chatKeys.toolGrants(activeOrganizationId, userId, threadId),
    });
    return false;
  }
  return true;
};

export const storeChatToolGrant = async ({
  scope,
  threadId,
  toolName,
}: {
  scope: ChatToolGrantScope;
  threadId: string;
  toolName: ApprovalToolName;
}) =>
  unwrapApiResponse(
    await api.chat["tool-grants"].post({
      scope,
      threadId: toSafeId<"chatThread">(threadId),
      toolName,
    }),
  );

/**
 * Splits stored grants by scope into the approval-card grant sets. Until the
 * grants load (`undefined`), no call is pre-approved.
 */
export const projectChatToolGrants = (
  grants: ChatToolGrantsResponse["grants"] | undefined,
): Record<ChatToolGrantScope, ReadonlySet<ToolApprovalGrant>> => {
  const projected = {
    always: new Set<ToolApprovalGrant>(),
    conversation: new Set<ToolApprovalGrant>(),
  };
  if (grants === undefined) {
    return projected;
  }
  for (const grant of grants) {
    const approvalGrant = toApprovalGrant(grant);
    if (approvalGrant !== null) {
      projected[grant.scope].add(approvalGrant);
    }
  }
  return projected;
};

const toApprovalGrant = (
  grant: ChatToolGrantsResponse["grants"][number],
): ToolApprovalGrant | null => {
  if (grant.toolName !== null) {
    return isToolApprovalGrant(grant.toolName) ? grant.toolName : null;
  }
  return grant.mcpConnectorToolNamespace === null
    ? null
    : getExternalMcpConnectorApprovalGrant(grant.mcpConnectorToolNamespace);
};
