import { Result } from "better-result";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import {
  CHAT_PLACE_CHOICE,
  newChatStartTarget,
} from "@stll/api-contract/chat-run-target";

import {
  createSearchSummaryChatThread,
  searchSummaryChatBodySchema,
} from "@/api/handlers/search/ai";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { readChatLastRunOn } from "@/api/lib/chat/last-run-on";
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
      const owner = {
        organizationId: session.activeOrganizationId,
        userId: user.id,
      };
      const lastRunOn = yield* Result.await(
        safeDb(async (tx) => await readChatLastRunOn(tx, owner)),
      );
      const start = await readNewChatStart({
        safeDb,
        owner,
        lastRunOn,
        settings,
        featureAccessSnapshot,
        placeChoice: CHAT_PLACE_CHOICE.offered,
        ...(placeDeps === undefined ? {} : { placeDeps }),
      });
      // The chat stores its place at once and keeps its send mode.
      const runTarget = newChatStartTarget({
        anonymized: body.sendMode === CHAT_SEND_MODE.anonymized,
        start: start.runTarget,
      });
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
