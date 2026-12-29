import { createContext, use, useRef, useState } from "react";
import type { ReactNode } from "react";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { DirectionalIcon } from "@stll/ui/directional-icon";
import {
  type EntityAction,
  EntityActions,
  EntityActionsButton,
} from "@stll/ui/entity-actions";
import {
  CheckIcon,
  DownloadIcon,
  GitBranchIcon,
  MoveToSideIcon,
} from "@stll/ui/icons";
import { Loader } from "@stll/ui/loader";

import { ChatTurnDuration } from "@/components/chat/chat-turn-duration";
import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools-types";
import type { CreateDocumentDraft } from "@/components/chat/create-document-draft.logic";
import { useMessageExport } from "@/components/chat/message-export-menu";
import {
  SidePanelChatAnnouncer,
  SidePanelChatNote,
} from "@/components/chat/side-panel-chat-status";
import { useSidePanelChat } from "@/components/chat/use-request-chat-about";
import type { TranslationKey } from "@/i18n/types";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { keysOf } from "@/lib/arrays";
import type { ChatThreadId, ChatThreadRef } from "@/lib/chat-thread-ref";
import {
  chatThreadRoute,
  createChatThreadId,
  resolveChatContextMatterIds,
  toChatThreadId,
} from "@/lib/chat-thread-ref";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { formatContextualTimestamp } from "@/lib/relative-time";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";
import { invalidateWorkspaceActivity } from "@/lib/workspaces/queries";

type ChatMessageActionsProps = {
  canExport: boolean;
  canFork: boolean;
  /** The whole message: right-clicking anywhere in it opens its actions. */
  children: ReactNode;
  /** The chat's matter scope; the fork carries it, and an inspector tab
   *  must be told it. Defaults to the thread's own matter. */
  contextMatterIds?: readonly string[] | undefined;
  exportArtifact: CreateDocumentDraft | null;
  /** An edit undid the file changes of this message's turn, as the server
   *  marked the answer: it keeps the marker. */
  localFilesUndone?: boolean | undefined;
  message: PersistedChatMessage;
  threadRef: ChatThreadRef;
};

/**
 * Where a fork opens: in place of this chat, or beside it in the inspector.
 * Two flat items rather than one item with a choice: the menu is a list of
 * one-click actions, and each item keeps its own pending state in place.
 */
const FORK_DESTINATION_LABELS = {
  main: "chat.forkFromHere",
  inspector: "chat.forkInSidePanel",
} as const satisfies Record<string, TranslationKey>;

type ForkDestination = keyof typeof FORK_DESTINATION_LABELS;
const FORK_DESTINATIONS = keysOf(FORK_DESTINATION_LABELS);

// The side-panel fork sends the new chat to the side, so it draws the same
// glyph as "Move to side panel", mirrored under RTL with the panel.
const FORK_DESTINATION_ICONS = {
  inspector: () => <DirectionalIcon icon={MoveToSideIcon} />,
  main: () => <GitBranchIcon aria-hidden="true" />,
} as const satisfies Record<ForkDestination, () => ReactNode>;

/**
 * Copies a chat into a new private chat of the caller's own: up to one answer,
 * or the whole chat when no answer bounds it. The one place the web forks a
 * chat, for a message's "Continue from here" and a shared chat's reader.
 */
export const forkChatThread = async ({
  newThreadId,
  threadRef,
  upToMessageId,
}: {
  newThreadId: ChatThreadId;
  threadRef: ChatThreadRef;
  upToMessageId?: string | undefined;
}) => {
  const response = await api.chat
    .threads({ threadId: toSafeId<"chatThread">(threadRef.threadId) })
    .fork.post(
      {
        newThreadId,
        ...(upToMessageId === undefined
          ? {}
          : { upToMessageId: toSafeId<"chatMessage">(upToMessageId) }),
      },
      {
        query:
          threadRef.scope === "workspace"
            ? { workspaceId: toSafeId<"workspace">(threadRef.workspaceId) }
            : {},
      },
    );
  return unwrapApiResponse(response);
};

/** Where a fork opens, and the id its new chat takes. */
type ForkRequest = { destination: ForkDestination; newThreadId: ChatThreadId };

/** No matters beyond the thread's own: the fork keeps just that scope. */
const NO_EXTRA_CONTEXT_MATTERS: readonly string[] = [];

type ChatMessageActionsRow = {
  extras: ReactNode;
  /** Registers the "…" button, which the export menu anchors to. */
  setTrigger: (trigger: HTMLButtonElement | null) => void;
};

const ChatMessageActionsRowContext =
  createContext<ChatMessageActionsRow | null>(null);

/** One message's actions: its right-click menu and its "…" button's list. */
const ChatMessageActions = ({
  canExport,
  canFork,
  children,
  contextMatterIds = NO_EXTRA_CONTEXT_MATTERS,
  exportArtifact,
  localFilesUndone = false,
  message,
  threadRef,
}: ChatMessageActionsProps) => {
  const t = useTranslations();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  // A fork to the side panel confirms on this action row: the menu closes
  // on click, so the row is where the eye still is.
  const sidePanelChat = useSidePanelChat();
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  const pendingForkThreadId = useRef<ChatThreadId | null>(null);
  const messageExport = useMessageExport({
    anchor: trigger,
    artifact: exportArtifact ?? undefined,
    message,
    threadRef,
  });
  const workspaceId =
    threadRef.scope === "workspace" ? threadRef.workspaceId : undefined;

  const forkUpToMessage = resourceMutation({
    mutation: "forkChatThread",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({ newThreadId }: ForkRequest) =>
      await forkChatThread({
        newThreadId,
        threadRef,
        upToMessageId: message.id,
      }),
  });
  const fork = useMutation({
    mutationFn: forkUpToMessage,
    meta: { showsAhead: [] },
    onMutate: ({ destination }) => {
      if (destination === "inspector") {
        sidePanelChat.begin();
      }
    },
    onSuccess: async ({ threadId }, { destination }) => {
      // The chat lists refresh as a chat-thread write; a copy in a matter
      // also joins that matter's activity.
      if (workspaceId !== undefined) {
        await invalidateWorkspaceActivity(queryClient, workspaceId);
      }
      if (destination === "inspector") {
        sidePanelChat.open({
          contextMatterIds: resolveChatContextMatterIds(
            threadRef,
            contextMatterIds,
          ),
          threadId: toChatThreadId(threadId),
          workspaceId,
        });
      } else {
        await navigate(chatThreadRoute({ threadId, workspaceId }));
      }
      pendingForkThreadId.current = null;
    },
    onError: (error) => {
      sidePanelChat.fail();
      getAnalytics().captureError(error, {
        fingerprintKey: "ChatMessageActionsMenu:failure",
        scope: { type: "handler", handlerId: "ChatMessageActionsMenu:failure" },
      });
      notifyUserError(error, t("errors.actionFailed"));
    },
  });

  const timestamp = message.createdAt
    ? formatContextualTimestamp({
        date: message.createdAt,
        today: (time) => t("chat.messageTimestampToday", { time }),
      })
    : null;

  const timing = message.metadata?.turnTiming;
  const heading =
    message.role === "assistant" && timing?.status === "finished" ? (
      <>
        {timestamp}
        <ChatTurnDuration timing={timing} />
      </>
    ) : (
      timestamp
    );
  // One list for the message's "…" button and its right-click menu.
  const forkActions: EntityAction[] = canFork
    ? FORK_DESTINATIONS.map((destination) => {
        const forking =
          fork.isPending && fork.variables.destination === destination;
        const Icon = FORK_DESTINATION_ICONS[destination];
        return {
          disabled: fork.isPending,
          icon: forking ? (
            <Loader label={t("chat.forkingThread")} size="sm" />
          ) : (
            <Icon />
          ),
          label: forking
            ? t("chat.forkingThread")
            : t(FORK_DESTINATION_LABELS[destination]),
          onClick: () => {
            // A retry after a lost answer reuses the new chat's id, so it
            // never makes two copies.
            if (pendingForkThreadId.current === null) {
              pendingForkThreadId.current = createChatThreadId();
            }
            fork.mutate({
              destination,
              newThreadId: pendingForkThreadId.current,
            });
          },
        };
      })
    : [];
  const exportActions: EntityAction[] = canExport
    ? [
        {
          icon: <DownloadIcon aria-hidden="true" />,
          label: t("common.export.title"),
          onClick: messageExport.save,
          disabled: messageExport.isExportPending,
        },
      ]
    : [];
  // A message still generating offers nothing, and right-click stays native.
  const actions = canFork ? [...forkActions, ...exportActions] : [];

  // The "…" button sits in the message's action row; the row's status note
  // and the export menu anchored to the button go with it.
  const row: ChatMessageActionsRow = {
    setTrigger,
    extras: (
      <>
        <SidePanelChatNote status={sidePanelChat.status} />
        <SidePanelChatAnnouncer status={sidePanelChat.status} />
        {localFilesUndone && (
          <span
            className="text-muted-foreground flex items-center gap-1.5 text-xs"
            data-local-files-undo="restored"
            role="status"
          >
            <CheckIcon aria-hidden="true" className="size-3.5" />
            {t("chat.localFilesUndo.restored")}
          </span>
        )}
        {canExport && messageExport.menu}
        {messageExport.isExportPending && messageExport.menu === false && (
          <Loader label={t("common.preparing")} size="sm" />
        )}
      </>
    ),
  };

  return (
    <ChatMessageActionsRowContext value={row}>
      <EntityActions
        actions={actions}
        heading={heading ?? undefined}
        label={t("common.actions")}
      >
        {children}
      </EntityActions>
    </ChatMessageActionsRowContext>
  );
};

type ChatMessageActionsScopeProps = Omit<
  ChatMessageActionsProps,
  "threadRef"
> & {
  /** Absent on embedded surfaces, which offer no message actions. */
  threadRef?: ChatThreadRef | undefined;
};

/**
 * Wraps a whole message (its content and its action row) in its actions
 * when the surface offers them, so right-clicking the message opens what its
 * "…" button opens. On a surface without actions the message renders as it is.
 *
 * The wrapper stays for the message's whole life, whatever `canFork` says.
 * `canFork` turns true when generation ends, and a wrapper arriving then would
 * remount everything inside: a question card would lose the answer being typed.
 */
export const ChatMessageActionsScope = ({
  children,
  threadRef,
  ...props
}: ChatMessageActionsScopeProps): ReactNode =>
  // Explicit ReactNode: returning bare `children` would infer React 19's
  // Promise member, which promise-function-async flags on a sync component.
  threadRef === undefined ? (
    children
  ) : (
    <ChatMessageActions threadRef={threadRef} {...props}>
      {children}
    </ChatMessageActions>
  );

/** The message's "…" button, inside the `ChatMessageActionsScope` around it. */
export const ChatMessageActionsButton = () => {
  const row = use(ChatMessageActionsRowContext);
  if (row === null) {
    panic(
      "ChatMessageActionsButton renders inside ChatMessageActionsScope, which owns its actions",
    );
  }
  const { extras, setTrigger } = row;
  return (
    <>
      <EntityActionsButton align="start" ref={setTrigger} side="top" />
      {extras}
    </>
  );
};
