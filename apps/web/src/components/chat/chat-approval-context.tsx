import { createContext, use } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import type {
  ConnectConnectorDecision,
  ConnectConnectorOutput,
} from "@stll/api-contract/chat-connector";
import type { RequestSecretOutput } from "@stll/api-contract/chat-secret";

import type {
  ApprovalToolName,
  ToolApprovalGrant,
} from "@/components/chat/chat-ui-tools-types";
import type { ChatQuestionAnswers } from "@/features/chat/chat-question-answers";
import type { QuestionPicks } from "@/features/chat/chat-question-drafts";
import type {
  ChatBrowserGate,
  ChatSendMessageOptions,
} from "@/features/chat/chat-runtime";
import type { ChatThreadRef } from "@/features/chat/chat-thread-ref-types";

export const WaitingForDocxDocument = createContext(false);

export type NormalConnectionAction = "preserve" | "replace-with-receipt-only";

export type RequestSecretDecision =
  | {
      decision: "provide";
      value: string;
      saveForFuture: boolean;
      normalConnectionAction: NormalConnectionAction;
      targetConnection: { connectionId: string; host: string };
    }
  | {
      decision: "use-saved";
      targetConnection: { connectionId: string; host: string };
    }
  | { decision: "decline" };

/**
 * Tool-approval handlers and grant sets shared by every leaf that
 * renders a `tool-approval` part (currently `ToolApprovalCard`).
 *
 * Each chat surface (page, tab panel, file overlay) wraps its
 * subtree with a provider so the approval card can resolve the
 * full state machine without `ChatThreadMessages` and
 * `AssistantMessageParts` having to thread it through.
 *
 * Handler signatures match `useChatSession`'s exports verbatim;
 * the provider is a thin pass-through.
 */
type ChatApprovalContextValue = {
  /** These choices remain pending until the document being edited opens. */
  waitsForDocument?: ((name: ApprovalToolName) => boolean) | undefined;
  activeOrganizationId: string;
  /** The surface's thread, whose composer keeps words typed into a card that
   *  closed unsent. */
  threadRef: ChatThreadRef;
  /** Where the member's answers to the thread's questions are, as the
   *  runtime holds them (`ChatRuntimeSnapshot.questionAnswers`). */
  questionAnswers: ChatQuestionAnswers;
  buildPicks?: {
    toolCallId: string;
    picks: QuestionPicks;
  } | null;
  /**
   * The approvals the thread already waited on when the page opened it
   * (`ChatRuntime.approvalIdsAwaitedAtOpen`). A card among them never
   * answers itself, whatever grant or policy covers it: on a reopened thread
   * only the user's click resumes tool work.
   */
  approvalIdsAwaitedAtOpen: ReadonlySet<string>;
  /**
   * What the chat's browser steps are decided by (`ChatRuntime.browserGate`):
   * the chat, and each turn's permission level as it was sent. Absent on a
   * surface without a chat runtime, whose steps are decided at the default
   * level for a chat that has been on no website.
   */
  browserGate?: ChatBrowserGate | undefined;
  handleAllowInConversation: (
    id: string,
    toolName: ApprovalToolName,
  ) => unknown;
  handleAlwaysAllow: (id: string, toolName: ApprovalToolName) => unknown;
  handleApprove: (
    id: string,
    toolName: ApprovalToolName,
    options?: ChatSendMessageOptions,
  ) => unknown;
  handleDeny: (id: string) => void | PromiseLike<void>;
  /** Approves a step on the member's computer for the rest of its run. */
  handleApproveForRun: (id: string) => unknown;
  handleRequestSecret: (
    toolCallId: string,
    decision: RequestSecretDecision,
  ) => PromiseLike<RequestSecretOutput>;
  continueRequestSecret: (
    toolCallId: string,
    receipt: RequestSecretOutput,
  ) => PromiseLike<void>;
  /**
   * Reports what the user did on a connector card. The server answers
   * `connected` only for a stored, usable connection and refuses otherwise.
   */
  handleConnectConnector: (
    toolCallId: string,
    decision: ConnectConnectorDecision,
  ) => PromiseLike<ConnectConnectorOutput>;
  continueConnectConnector: (
    toolCallId: string,
    receipt: ConnectConnectorOutput,
  ) => PromiseLike<void>;
  secretAvailabilityKey: string;
  resolveSecretTarget: (
    connectorSlug: string,
    signal: AbortSignal,
  ) => Promise<SecretTargetResolution>;
  alwaysApprovedTools: ReadonlySet<ToolApprovalGrant>;
  conversationApprovedTools: ReadonlySet<ToolApprovalGrant>;
  /**
   * Whether the API still holds a stored grant covering `toolName`, read
   * fresh. A card answers itself on a grant only after this confirms it, so
   * a grant removed in another session never answers a new card.
   */
  confirmStoredApprovalGrant: (
    toolName: ApprovalToolName,
  ) => PromiseLike<boolean>;
  /**
   * Optional set of tool names that should be auto-denied (e.g.
   * tools blocked while a specific file overlay is active). Leaves
   * read this directly so the policy stays close to the gate.
   */
  blockedApprovalTools?: ReadonlySet<ApprovalToolName> | undefined;
  /**
   * Regenerates the current turn after the user has just set a preferred
   * name from the server-executed `suggest_changes` variant's "author name
   * required" modal (see `SUGGEST_CHANGES_AUTHOR_NAME_REQUIRED_CODE` on the
   * backend). Maps to `chat.reload()` (via `resendLatestMessage`) so the
   * model can re-issue the same tool call now that
   * `resolveDocxEditAuthorName` resolves. Optional: surfaces that never
   * register the `auto` DOCX-edit tool (every surface but the file
   * overlay) never need to supply it.
   */
  handleRetryAfterAuthorNameSet?: (() => void | PromiseLike<void>) | undefined;
};

export type SecretTargetResolution = {
  available: boolean;
  connector: {
    connectionId: string;
    displayName: string;
    host: string;
    responseDisposition: "normal" | "receipt-only";
  };
};

export const ChatApprovalContext =
  createContext<ChatApprovalContextValue | null>(null);

export const useChatApproval = (): ChatApprovalContextValue => {
  const value = use(ChatApprovalContext);
  if (value === null) {
    panic(
      "useChatApproval must be used inside a <ChatApprovalContext> provider",
    );
  }
  return value;
};

export const useApprovalBlockReason = (name: ApprovalToolName) => {
  const { waitsForDocument } = useChatApproval();
  const t = useTranslations();
  return waitsForDocument?.(name) === true
    ? t("docxReview.blockedOpening")
    : null;
};
