import { queryOptions, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";

import { RESOURCE_TYPE } from "@stll/api-contract";
import type { ChatStandingPermission } from "@stll/api-contract/chat-agent-permissions";

import { chatKeys } from "@/features/chat/chat-query-contract";
import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import {
  type IdempotentRequest,
  useIdempotentSubmit,
} from "@/lib/idempotency/use-idempotent-submit";
import { toSafeId } from "@/lib/safe-id";
import {
  resourceMutation,
  type STANDING_PERMISSION_RESOURCES,
} from "@/lib/workspace-realtime";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

type Owner = { activeOrganizationId: string; userId: string };

const readPermissions = async (signal?: AbortSignal) =>
  unwrapApiResponse(
    await api.chat["agent-permissions"].get(
      signal ? { fetch: { signal } } : {},
    ),
  );

export type StandingPermission = Awaited<
  ReturnType<typeof readPermissions>
>["permissions"][number];

export const agentPermissionsOptions = ({
  activeOrganizationId,
  userId,
}: Owner) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: chatKeys.agentPermissions(activeOrganizationId, userId),
      queryFn: async ({ signal }) => await readPermissions(signal),
      staleTime: 0,
      retry: false,
    }),
    {
      resources: [
        RESOURCE_TYPE.USER,
      ] satisfies typeof STANDING_PERMISSION_RESOURCES,
      scope: {
        type: "organization",
        organizationId: activeOrganizationId,
        userId,
      },
    },
  );

const CREATE = "chat.agent-permissions.create";

/** Store only the permission the server attached to this turn. A replayed
 * receipt might predate a removal, so confirm it before answering. */
export const useStoreStandingPermission = () => {
  const client = useQueryClient();
  const submit = useIdempotentSubmit();
  return async (permission: ChatStandingPermission) => {
    const stored = await Result.tryPromise(async () => {
      const result = await submit.run({
        operation: CREATE,
        body: permission,
        send: resourceMutation({
          mutation: "storeStandingPermission",
          scope: { type: "organization" },
          queryClient: client,
          mutationFn: async (
            body: ChatStandingPermission,
            request: IdempotentRequest,
          ) =>
            await invokeAppOnlyWrite(CREATE, async () => {
              const response = await api.chat["agent-permissions"].post(
                body,
                request,
              );
              return {
                permission: unwrapApiResponse(response),
                replayed:
                  response.headers.get("Idempotency-Replayed") === "true",
              };
            }),
        }),
      });
      return (
        !result.replayed ||
        (await readPermissions()).permissions.some(
          (item) => item.id === result.permission.id,
        )
      );
    });
    return stored.isOk() && stored.value;
  };
};

export const removeStandingPermission = async (id: string) =>
  await invokeAppOnlyWrite("chat.agent-permissions.delete", async () =>
    unwrapApiResponse(
      await api.chat["agent-permissions"]({
        permissionId: toSafeId<"chatAgentPermission">(id),
      }).delete(),
    ),
  );
