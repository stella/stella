import { panic } from "better-result";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import { resolveToolWorkspaceIds } from "@/api/handlers/chat/tools/authorized-workspace-ids";
import type { getChatTools } from "@/api/handlers/chat/tools/chat-tools";
import { PAST_CHAT_SCOPE_TYPE } from "@/api/handlers/chat/tools/past-chat-tools";
import { toSafeId } from "@/api/lib/branded-types";
import { BUSINESS_REGISTRY_DISPATCH } from "@/api/lib/business-registries/dispatch";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { createChatToolDefectMemo } from "@/api/lib/chat/tool-defect-memo";
import { sessionMemberRole } from "@/api/lib/permission-authorization";

const workspaceId = toSafeId<"workspace">(
  "33333333-3333-4333-8333-333333333333",
);

const unusedScopedDb: ScopedDb = async () =>
  panic("These tools are only built, never run");
const unusedSafeDb: SafeDb = async () =>
  panic("These tools are only built, never run");

type ChatToolsProps = Partial<Parameters<typeof getChatTools>[0]> & {
  userEmail: string;
};

/** What an owner's chat builds its tools from, for tests that never run one. */
export const chatToolsProps = (
  props: ChatToolsProps,
): Parameters<typeof getChatTools>[0] => ({
  activeSkillContext: null,
  docxSuggestionSurface: "file-overlay",
  editApplyMode: "manual",
  hasActiveDocxEditClient: false,
  hasActiveDocxFileClient: false,
  memberRole: sessionMemberRole("owner"),
  memoryEnabled: false,
  organizationId: toSafeId<"organization">(
    "11111111-1111-4111-8111-111111111111",
  ),
  orgAIConfig: null,
  managedAIResidency: "eu",
  pinServerValidatedWorkspaceId: () => true,
  refRegistry: createChatRefRegistry(),
  registryDispatch: BUSINESS_REGISTRY_DISPATCH,
  requestWorkspaceId: workspaceId,
  resolveMemorySourceWorkspaceIds: () => [],
  safeDb: unusedSafeDb,
  scopedDb: unusedScopedDb,
  thirdPartyBoundary: { type: "raw" },
  threadId: toSafeId<"chatThread">("55555555-5555-4555-8555-555555555555"),
  toolDefectMemo: createChatToolDefectMemo(),
  downloadSource: { kind: "background" as const, reason: "test" },
  toolWorkspaceIds: resolveToolWorkspaceIds({
    pinnedIds: [],
    accessibleWorkspaceIds: [workspaceId],
  }),
  userId: toSafeId<"user">("22222222-2222-4222-8222-222222222222"),
  webSearchEnabled: false,
  webSearchProviders: { webSearchProvider: null, urlFetcher: null },
  workspaceId,
  workspaceStatusById: new Map([[workspaceId, "active"]]),
  pastChatScope: { type: PAST_CHAT_SCOPE_TYPE.allChats },
  ...props,
});
