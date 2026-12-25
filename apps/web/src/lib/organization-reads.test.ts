import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { QueryKey } from "@tanstack/react-query";
import { afterEach, expect, mock, test } from "bun:test";

import { RESOURCE_TYPE, type ResourceType } from "@stll/api-contract";
import { waitFor } from "@stll/test-kit";

import { readerAnnotationsOptions } from "@/components/legal-reader/annotations/reader-annotations-query";
import { autoConnectSettingsOptions } from "@/features/auto-connect/auto-connect-queries";
import { readerAnswersOptions } from "@/features/case-law/components/case-viewer/reader-answers-query";
import {
  questionAnswersOptions,
  questionColumnsOptions,
} from "@/features/case-law/research/queries";
import { browserSiteGrantsOptions } from "@/features/chat/browser-control/browser-site-grants";
import { chatToolGrantsOptions } from "@/features/chat/chat-tool-grants";
import { groupedChatThreadsOptions } from "@/features/chat/grouped-threads-query";
import {
  chatDraftMetaOptions,
  chatThreadOptions,
  chatThreadRecapOptions,
  chatThreadSuggestedPromptsOptions,
  chatThreadTitleOptions,
  decisionChatThreadOptions,
  fileChatThreadOptions,
  templateChatThreadOptions,
} from "@/features/chat/queries";
import { ssoSettingsOptions } from "@/features/sso/sso-queries";
import { twoFactorSettingsOptions } from "@/features/two-factor/two-factor-policy-queries";
import { accountDataExportLatestOptions } from "@/lib/account/account-data-export-queries";
import { captureSessionQueryOwner } from "@/lib/account/auth-query-owner";
import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";
import { pendingDeletionTasksOptions } from "@/lib/account/queries";
import { twoFactorRequirementOptions } from "@/lib/account/two-factor-requirement";
import { sessionOptions } from "@/lib/auth-query-options";
import { toChatThreadId } from "@/lib/chat-thread-ref";
import { contactOptions, contactsOptions } from "@/lib/contacts/queries";
import {
  flowDetailOptions,
  playbooksOptions,
  playbookVersionsOptions,
  recentPlaybooksOptions,
} from "@/lib/knowledge/queries";
import { notificationsOptions } from "@/lib/notifications/notification-queries";
import { organizationAuditExportLatestOptions } from "@/lib/organization/audit-export-queries";
import { toSafeId } from "@/lib/safe-id";
import {
  caseLawSectionInfiniteOptions,
  searchPreviewOptions,
} from "@/lib/search";
import { installSessionCacheGuard } from "@/lib/session-cache-guard";
import {
  organizationAccessOptions,
  usageLaneOptions,
} from "@/lib/usage-queries";
import {
  organizationResourceQueryActions,
  WORKSPACE_REALTIME_QUERY_ACTION,
} from "@/lib/workspace-realtime";
import { applyWorkspaceRealtimeQueryActions } from "@/lib/workspace-sse";
import { workspaceMembersOptions } from "@/lib/workspaces/queries/workspace-members";
import type { ResourceQueryMeta } from "@/lib/workspaces/resource-query-options";
import { connectedAppsOptions } from "@/routes/_protected.settings/-queries/connections";
import { memoryMattersOptions } from "@/routes/_protected.settings/-queries/memory-matters";

const organizationId = MEMBER_SESSION.session.activeOrganizationId;
const userId = MEMBER_SESSION.user.id;
const caller = { organizationId, userId };
const ITEM = "00000000-0000-7000-8000-000000000061";
const threadId = toChatThreadId(ITEM);
const chat = { activeOrganizationId: organizationId };

type Read = { queryKey: QueryKey; meta?: ResourceQueryMeta };

/** What a person reads, and the change after which it is read again. */
const READS = [
  [
    "the SSO settings",
    ssoSettingsOptions(organizationId),
    [RESOURCE_TYPE.ORGANIZATION],
  ],
  [
    "the auto-connect settings",
    autoConnectSettingsOptions(organizationId),
    [RESOURCE_TYPE.ORGANIZATION],
  ],
  [
    "the two-factor policy",
    twoFactorSettingsOptions(organizationId),
    [RESOURCE_TYPE.ORGANIZATION],
  ],
  [
    "whether an account must set up two-factor",
    twoFactorRequirementOptions(caller),
    [RESOURCE_TYPE.USER, RESOURCE_TYPE.ORGANIZATION],
  ],
  ["the plan's usage", usageLaneOptions(caller), [RESOURCE_TYPE.ORGANIZATION]],
  [
    "the organization's access",
    organizationAccessOptions({ organizationId }),
    [RESOURCE_TYPE.ORGANIZATION],
  ],
  [
    "a personal data export",
    accountDataExportLatestOptions(userId),
    [RESOURCE_TYPE.USER],
  ],
  [
    "the audit log archive",
    organizationAuditExportLatestOptions(organizationId, userId),
    [RESOURCE_TYPE.ORGANIZATION],
  ],
  [
    "the open tasks of an account",
    pendingDeletionTasksOptions(userId),
    [RESOURCE_TYPE.ENTITY, RESOURCE_TYPE.WORKSPACE, RESOURCE_TYPE.USER],
  ],
  [
    "the connected apps",
    connectedAppsOptions(userId),
    [RESOURCE_TYPE.USER, RESOURCE_TYPE.ORGANIZATION],
  ],
  [
    "the matters of the memory settings",
    memoryMattersOptions(caller),
    [RESOURCE_TYPE.WORKSPACE, RESOURCE_TYPE.CONTACT],
  ],
  [
    "the notifications",
    notificationsOptions(caller),
    [RESOURCE_TYPE.WORKSPACE],
  ],
  [
    "the playbooks",
    playbooksOptions(organizationId),
    [RESOURCE_TYPE.PLAYBOOK, RESOURCE_TYPE.USER],
  ],
  [
    "the recent playbooks",
    recentPlaybooksOptions(organizationId, userId),
    [RESOURCE_TYPE.PLAYBOOK],
  ],
  [
    "a playbook's versions",
    playbookVersionsOptions(organizationId, ITEM),
    [RESOURCE_TYPE.PLAYBOOK, RESOURCE_TYPE.PLAYBOOK_VERSION],
  ],
  [
    "a workflow",
    flowDetailOptions(organizationId, ITEM),
    [RESOURCE_TYPE.FLOW_DEFINITION],
  ],
  [
    "the marks on a decision",
    readerAnnotationsOptions({
      activeOrganizationId: organizationId,
      targetId: ITEM,
      targetType: "decision",
      userId,
    }),
    [
      RESOURCE_TYPE.CASE_LAW_DECISION,
      RESOURCE_TYPE.USER,
      RESOURCE_TYPE.ORGANIZATION,
    ],
  ],
  [
    "the answers on a decision",
    readerAnswersOptions({ decisionId: ITEM, organizationId, userId }),
    [RESOURCE_TYPE.CASE_LAW_DECISION],
  ],
  [
    "the question columns",
    questionColumnsOptions({ activeOrganizationId: organizationId }),
    [RESOURCE_TYPE.CASE_LAW_DECISION],
  ],
  [
    "the question answers",
    questionAnswersOptions({
      activeOrganizationId: organizationId,
      decisionIds: [ITEM],
    }),
    [RESOURCE_TYPE.CASE_LAW_DECISION],
  ],
  [
    "the decisions a search finds",
    caseLawSectionInfiniteOptions({ ...caller, enabled: true, query: "lease" }),
    [RESOURCE_TYPE.ORGANIZATION],
  ],
  [
    "the preview of a search hit",
    searchPreviewOptions({
      ...caller,
      query: "lease",
      resultId: ITEM,
      type: "document",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }),
    [
      RESOURCE_TYPE.ENTITY,
      RESOURCE_TYPE.WORKSPACE,
      RESOURCE_TYPE.CONTACT,
      RESOURCE_TYPE.CHAT_MESSAGE,
    ],
  ],
  [
    "a chat outside a matter",
    chatThreadOptions({
      ...chat,
      key: { scope: "global", threadId },
      context: {},
    }),
    [
      RESOURCE_TYPE.CHAT_THREAD,
      RESOURCE_TYPE.CHAT_MESSAGE,
      RESOURCE_TYPE.USER,
      RESOURCE_TYPE.ORGANIZATION,
    ],
  ],
  [
    "a chat in a matter",
    chatThreadOptions({
      ...chat,
      key: { scope: "workspace", threadId, workspaceId: ITEM },
      context: {},
    }),
    [RESOURCE_TYPE.CHAT_THREAD, RESOURCE_TYPE.USER, RESOURCE_TYPE.ORGANIZATION],
  ],
  [
    "a new chat's settings",
    chatDraftMetaOptions({ ...chat, threadRef: { scope: "global", threadId } }),
    [RESOURCE_TYPE.CHAT_THREAD, RESOURCE_TYPE.ORGANIZATION],
  ],
  [
    "the chat of a template",
    templateChatThreadOptions({ ...chat, key: { templateId: ITEM, userId } }),
    [RESOURCE_TYPE.CHAT_THREAD],
  ],
  [
    "the chat about a decision",
    decisionChatThreadOptions({
      ...chat,
      key: { decisionId: toSafeId<"caseLawDecision">(ITEM), userId },
    }),
    [RESOURCE_TYPE.CHAT_THREAD],
  ],
  [
    "the title of a chat in a matter",
    chatThreadTitleOptions({
      ...chat,
      key: { threadId, workspaceId: ITEM },
      persistedThread: undefined,
    }),
    [RESOURCE_TYPE.CHAT_THREAD],
  ],
  [
    "the chat about a document",
    fileChatThreadOptions({
      ...chat,
      key: { entityId: ITEM, fieldId: ITEM, userId, workspaceId: ITEM },
      hasDocxEditSurface: false,
    }),
    [RESOURCE_TYPE.CHAT_THREAD, RESOURCE_TYPE.ORGANIZATION],
  ],
  [
    "the list of chats",
    groupedChatThreadsOptions({ ...chat, userId }),
    [RESOURCE_TYPE.CHAT_THREAD, RESOURCE_TYPE.WORKSPACE],
  ],
  [
    "the tools a chat may use without asking",
    chatToolGrantsOptions({ ...chat, threadId, userId }),
    [RESOURCE_TYPE.CHAT_THREAD, RESOURCE_TYPE.MCP_CONNECTOR],
  ],
  [
    "the address book",
    contactsOptions(organizationId),
    [RESOURCE_TYPE.CONTACT, RESOURCE_TYPE.WORKSPACE],
  ],
  [
    "a contact",
    contactOptions(organizationId, ITEM),
    [RESOURCE_TYPE.CONTACT, RESOURCE_TYPE.WORKSPACE],
  ],
  [
    "a matter's members",
    workspaceMembersOptions({ workspaceId: ITEM, organizationId }),
    [RESOURCE_TYPE.WORKSPACE, RESOURCE_TYPE.USER],
  ],
  [
    "the websites a chat may use",
    browserSiteGrantsOptions({ ...chat, userId }),
    [RESOURCE_TYPE.USER],
  ],
] satisfies readonly (readonly [string, Read, readonly ResourceType[]])[];

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

const openRead = ({ queryKey, meta }: Read) => {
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
  const observer = new QueryObserver(client, {
    queryKey,
    ...(meta === undefined ? {} : { meta }),
    initialData: 0,
    queryFn: read,
  });
  const unsubscribe = observer.subscribe(() => undefined);
  cleanups.push(() => {
    unsubscribe();
    uninstall();
    client.clear();
  });
  return {
    reads: () => read.mock.calls.length,
    change: (resource: ResourceType) => {
      applyWorkspaceRealtimeQueryActions(
        client,
        organizationResourceQueryActions({
          queryClient: client,
          organizationId,
          resources: [resource],
          owner: captureSessionQueryOwner(client),
        }).map((action) => ({
          type: WORKSPACE_REALTIME_QUERY_ACTION.INVALIDATE,
          ...action,
        })),
      );
    },
  };
};

test.each(
  READS.flatMap(([name, options, resources]) =>
    resources.map((resource) => ({ name, options, resource })),
  ),
)(
  "$name is read again after a change of its $resource",
  async ({ options, resource }) => {
    const other = openRead(options);
    const opened = openRead(options);
    other.change(RESOURCE_TYPE.TIME_ENTRY);
    opened.change(resource);
    await waitFor(() => (opened.reads() === 0 ? undefined : opened.reads()), {
      description: "the read after the change",
    });
    expect(opened.reads()).toBe(1);
    expect(other.reads()).toBe(0);
  },
);

const written = {
  ...chat,
  enabled: true,
  lastMessageId: "message-1",
  threadRef: { scope: "global", threadId },
} as const;

test.each([
  { name: "a chat's recap", options: chatThreadRecapOptions(written) },
  {
    name: "a chat's suggested prompts",
    options: chatThreadSuggestedPromptsOptions(written),
  },
])("$name waits for the next message", async ({ options }) => {
  const kept = openRead(options);
  const read = openRead(
    chatThreadOptions({ ...chat, key: written.threadRef, context: {} }),
  );
  kept.change(RESOURCE_TYPE.CHAT_THREAD);
  read.change(RESOURCE_TYPE.CHAT_THREAD);
  await waitFor(() => (read.reads() === 0 ? undefined : read.reads()), {
    description: "the read after the change",
  });
  expect(kept.reads()).toBe(0);
});
