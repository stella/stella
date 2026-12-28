import { panic } from "better-result";

import { DOCX_SUGGESTION_SURFACE } from "@stll/api-contract/chat-docx-suggestions";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import { resolveToolWorkspaceIds } from "@/api/handlers/chat/tools/authorized-workspace-ids";
import { PAST_CHAT_SCOPE_TYPE } from "@/api/handlers/chat/tools/past-chat-tools";
import type { ChatSkillToolContext } from "@/api/handlers/chat/tools/skill-tool-availability";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import { BUSINESS_REGISTRY_DISPATCH } from "@/api/lib/business-registries/dispatch";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { createChatToolDefectMemo } from "@/api/lib/chat/tool-defect-memo";
import { sessionMemberRole } from "@/api/lib/permission-authorization";

export const TOOL_CONTEXT_WORKSPACE_ID = toSafeId<"workspace">(
  "33333333-3333-4333-8333-333333333333",
);

const unusedScopedDb: ScopedDb = async () =>
  panic("This test only constructs tool sets.");
const unusedSafeDb: SafeDb = async () =>
  panic("This test only constructs tool sets.");
const noopAuditRecorder: AuditRecorder = async () => undefined;

/** The inputs of a chat turn's tool set, for tests that read only its names. */
export const chatSkillToolContext = (
  overrides: Partial<ChatSkillToolContext> = {},
): ChatSkillToolContext => ({
  disabledNativeToolSlugs: [],
  docxSuggestionSurface: DOCX_SUGGESTION_SURFACE.fileOverlay,
  hasActiveDocxEditClient: false,
  hasActiveDocxFileClient: false,
  memberRole: sessionMemberRole("owner"),
  organizationId: toSafeId<"organization">(
    "11111111-1111-4111-8111-111111111111",
  ),
  pastChatScope: { type: PAST_CHAT_SCOPE_TYPE.allChats },
  pinServerValidatedWorkspaceId: () => true,
  recordAuditEvent: noopAuditRecorder,
  recordReadAuditEvent: noopAuditRecorder,
  refRegistry: createChatRefRegistry(),
  registryDispatch: BUSINESS_REGISTRY_DISPATCH,
  requestWorkspaceId: null,
  resolveMemorySourceWorkspaceIds: () => [],
  safeDb: unusedSafeDb,
  scopedDb: unusedScopedDb,
  thirdPartyBoundary: { type: "raw" },
  threadId: toSafeId<"chatThread">("55555555-5555-4555-8555-555555555555"),
  toolDefectMemo: createChatToolDefectMemo(),
  toolWorkspaceIds: resolveToolWorkspaceIds({
    accessibleWorkspaceIds: [TOOL_CONTEXT_WORKSPACE_ID],
    pinnedIds: [],
  }),
  userId: toSafeId<"user">("22222222-2222-4222-8222-222222222222"),
  userEmail: "standard@example.test",
  webSearchEnabled: false,
  webSearchProviders: { urlFetcher: null, webSearchProvider: null },
  workspaceId: null,
  workspaceStatusById: new Map([[TOOL_CONTEXT_WORKSPACE_ID, "active"]]),
  ...overrides,
});
