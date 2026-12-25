import { Result } from "better-result";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import {
  CHAT_CLOUD_RUN_TARGET,
  CHAT_PLACE_CHOICE,
} from "@stll/api-contract/chat-run-target";

import {
  createSearchSummaryChatThread,
  searchSummaryChatBodySchema,
} from "@/api/handlers/search/ai";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { readNewChatStart } from "@/api/lib/chat/new-chat-start";

type SearchSummaryChatDeps = Pick<
  Parameters<typeof createSearchSummaryChatThread>[0],
  "search" | "flushSearchRepairs"
> &
  Pick<Parameters<typeof readNewChatStart>[0], "placeDeps">;

/** Continues a search summary in a chat, which starts where any new one does. */
export const createSearchSummaryChatEndpoint = ({
  placeDeps,
  ...threadDeps
}: SearchSummaryChatDeps = {}) =>
  createSafeRootHandler(
    {
      effect: "write",
      contract: "patch",
      permissions: { chat: ["create"] },
      accountAccess: ACCOUNT_ACCESS.sandbox,
      mcp: { type: "internal", reason: "search_ui" },
      body: searchSummaryChatBodySchema,
    } satisfies HandlerConfig,
    async function* ({
      body,
      featureAccessSnapshot,
      getActiveWorkspaceIds,
      getOrgAISettings,
      safeDb,
      scopedDb,
      session,
      user,
      recordAuditEvent,
    }) {
      const activeWorkspaceIds = yield* Result.await(
        Result.tryPromise(async () => await getActiveWorkspaceIds()),
      );
      const settings = yield* Result.await(
        Result.tryPromise(async () => await getOrgAISettings()),
      );
      // The chat stores its place at once and keeps its send mode, and only
      // stella's own models run an anonymized turn.
      const runTarget =
        body.sendMode === CHAT_SEND_MODE.anonymized
          ? CHAT_CLOUD_RUN_TARGET
          : (yield* Result.await(
              readNewChatStart({
                safeDb,
                owner: {
                  organizationId: session.activeOrganizationId,
                  userId: user.id,
                },
                settings,
                featureAccessSnapshot,
                placeChoice: CHAT_PLACE_CHOICE.offered,
                ...(placeDeps === undefined ? {} : { placeDeps }),
              }),
            )).runTarget;
      const response = yield* Result.await(
        Result.tryPromise(
          async () =>
            await createSearchSummaryChatThread({
              organizationId: session.activeOrganizationId,
              runTarget,
              accessibleWorkspaceIds: activeWorkspaceIds,
              grantedScopes: session.grantedScopes,
              body,
              featureAccessSnapshot,
              safeDb,
              scopedDb,
              userId: user.id,
              recordAuditEvent,
              ...threadDeps,
            }),
        ),
      );

      return Result.ok(response);
    },
  );

export default createSearchSummaryChatEndpoint();
