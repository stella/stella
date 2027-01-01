import type { TokenUsage } from "@tanstack/ai";
import type { MessagePart, UIMessage } from "@tanstack/ai-client";
import type { ThinkingPart } from "@tanstack/ai/client";

import type {
  OrganizationAIProvider,
  ReasoningEffort,
  ReasoningProvenance,
} from "@stll/ai-catalog";
import type { AIErrorKind } from "@stll/api-contract";
import type { ActionAdmissionRefusal } from "@stll/api-contract/action-admission";
import type { ChatTurnTiming } from "@stll/api-contract/chat";
import type { ChatContextNotice } from "@stll/api-contract/chat-context-notice";
import type { ChatLocalFilesUndone } from "@stll/api-contract/chat-local-files-undo";
import type {
  ChatLocalRunNotice,
  ChatLocalRunSilence,
} from "@stll/api-contract/chat-local-run-notice";
import type { ChatLocalRunRequest } from "@stll/api-contract/chat-local-run-request";
import type {
  ChatLocalRunContext,
  ChatLocalRunHarness,
  ChatLocalRunModel,
} from "@stll/api-contract/chat-run-target";
import type { ProviderDiagnostic } from "@stll/api-contract/provider-setup";
import type { ChatTurnPauseReason } from "@stll/chat-limits";
import type { ChatTurnResumeProbe } from "@stll/chat/resume-contract";

import type {
  ChatTurnCancellationReason,
  ChatTurnInterruptionReason,
} from "@/api/handlers/chat/chat-turn-state";
import type { ChatSourceDocument } from "@/api/handlers/chat/tools/chat-source-document";
import type { SafeId } from "@/api/lib/branded-types";
import type { GeneratedDocumentActiveDraftContext } from "@/api/lib/chat/active-draft-context";
import type {
  persistedChatMessageContentV3Proof,
  PersistedJsonObject,
  PersistedToolCallPart,
  PersistedToolResultPart,
} from "@/api/lib/chat/persisted-message-content";
import type { ChatRefContext, ChatRefEncoding } from "@/api/lib/chat/ref-token";
import type { ChatMentionsData } from "@/api/lib/chat/references";

export type ChatAnonRestoration = {
  placeholder: string;
  original: string;
};

type ChatAnonRestorationsData = {
  pairs: ChatAnonRestoration[];
};

export type ChatMessageUsage = Pick<
  TokenUsage,
  "completionTokens" | "promptTokens" | "totalTokens"
> & {
  completionTokensDetails?:
    | Pick<
        NonNullable<TokenUsage["completionTokensDetails"]>,
        "reasoningTokens"
      >
    | undefined;
};

/**
 * Server-owned terminal state for one accepted assistant turn.
 *
 * Every newly generated assistant message carries exactly one branch. Older
 * persisted messages predate this field and are treated as completed only when
 * they contain user-visible content. Incoming clients can never set or replace
 * this value; chat-schema restores it from the persisted server copy.
 */
export type ChatTurnOutcome =
  | {
      type: "awaiting-user";
      interaction:
        | { type: "approval"; toolCallId: string }
        | { type: "ask-user"; toolCallId: string }
        /**
         * A client-executed tool (no server `execute`, e.g. create-document)
         * whose input is complete and whose result the chat client posts back
         * as a native interrupt resolution.
         */
        | { type: "client-tool"; toolCallId: string }
        /**
         * A blocking question a coding-agent harness on the member's computer
         * asked (`HARNESS_QUESTION_TOOL`). The call stays as the harness
         * reported it; the answer is the resume payload of the question's
         * interrupt, which the API hands to the run that asked it.
         */
        | { type: "harness-question"; toolCallId: string };
    }
  | { type: "completed" }
  | { type: "cancelled"; reason: ChatTurnCancellationReason }
  | {
      type: "failed";
      error: AIErrorKind;
      /**
       * Read by the page as well, so it carries the wire shape. Every API
       * producer builds it through the redactor (`createProviderDiagnostic`,
       * `redactedProviderDiagnostic`).
       */
      providerDiagnostic?: ProviderDiagnostic;
      refusal?: ActionAdmissionRefusal;
      /**
       * When the usage limit of the harness that ran the turn on the
       * member's computer resets (ISO 8601), for a `local_runner_limit_reached`
       * failure whose harness reported it.
       */
      limitResetsAt?: string;
      /**
       * The harness on the member's computer, for a turn that could not start
       * with its permissions.
       */
      harness?: ChatLocalRunHarness;
    }
  | {
      type: "interrupted";
      reason: ChatTurnInterruptionReason;
    }
  /**
   * The turn reached a cap of its budget (`CHAT_TURN_BUDGET`) at a step
   * boundary: every call it started has its result, and nothing runs until
   * the user sends a message (the page's Continue sends one).
   */
  | {
      type: "paused";
      reason: ChatTurnPauseReason;
      /** Tool calls the turn ran before it paused. */
      toolCalls: number;
    };

/** What an assistant turn spent of its budget, over every request of it. */
export type ChatTurnSpend = {
  /** Prompt tokens its model calls read, summed over every call. */
  promptTokens: number;
};

/**
 * What the server found for one quotation (a Markdown blockquote) of an
 * answer, checked against the case-law decisions the answer cites by id
 * (`answer-quote-checks.ts`).
 */
export type ChatAnswerQuoteCheck =
  | {
      type: "verified";
      key: string;
      decisionId: SafeId<"caseLawDecision">;
      anchorId: string;
      paragraph: number | null;
    }
  | { type: "unverified"; key: string }
  | { type: "unchecked"; key: string };

export type SkillLawNotice = {
  signalId: SafeId<"signal">;
  provision: string;
  inForce: string | null;
  review: {
    skillId: SafeId<"agentSkill">;
    proposalId: SafeId<"agentSkillProposal">;
  } | null;
};

export type ChatMessageMetadata = {
  /** Owner-only checkpoint for a desktop run finishing on a different task. */
  pendingLawSkillIds?: SafeId<"agentSkill">[] | undefined;
  /** Server-owned. The signal identifies the observation to refresh on reload. */
  skillLawNotices?: SkillLawNotice[] | undefined;
  /** Server-owned: the answer's quotations as checked once it completed.
   * Absent when the answer quotes nothing or the check could not run.
   * Incoming client metadata deliberately does not accept this field. */
  answerQuotes?: ChatAnswerQuoteCheck[] | undefined;
  /** Server-owned active execution time; human interaction waits are excluded. */
  turnTiming?: ChatTurnTiming | null | undefined;
  /** Server-owned generated-document draft binding. Incoming client metadata
   * deliberately does not accept this field. */
  activeDraftContext?: GeneratedDocumentActiveDraftContext | undefined;
  /** Server-owned: the version of the open document a question was asked on.
   * Incoming client metadata deliberately does not accept this field. */
  askedOnVersion?:
    | {
        entityId: SafeId<"entity">;
        fieldId: SafeId<"field">;
        versionId: SafeId<"entityVersion">;
        versionNumber: number;
        /** What the version was to the document when the question was asked.
         * A message stored without it does not say. */
        shownAs?: "current" | "earlier";
      }
    | undefined;
  /** Server-owned: the number of the earlier version of the open document the
   * answer read. Incoming client metadata deliberately does not accept this
   * field. */
  answeredFromVersion?: number | undefined;
  anonRestorations?: ChatAnonRestorationsData | undefined;
  /** Server-owned: what the answer's context left out (`context-notice.ts`).
   * `null` only on the live stream, withdrawing a notice a replaced attempt
   * streamed; never stored. Incoming client metadata deliberately does not
   * accept this field. */
  contextNotice?: ChatContextNotice | null | undefined;
  /** Server-owned: files a local run left on the member's computer because
   * they could not be shared. Incoming client metadata deliberately does not
   * accept this field. */
  localRunFilesNotShared?: string[] | undefined;
  /** Server-owned: what the answer's local run asked the member, each in
   * its latest state (`chat-local-run-request.ts`). Incoming client
   * metadata deliberately does not accept this field. */
  localRunRequests?: ChatLocalRunRequest[] | undefined;
  /** Server-owned: what the answer's local run said about itself while it
   * went on (a retry, a configuration warning, a capability it went
   * without), each in its latest state (`chat-local-run-notice.ts`).
   * Incoming client metadata deliberately does not accept this field. */
  localRunNotices?: ChatLocalRunNotice[] | undefined;
  /** Server-owned: the agent of the answer's local run is silent, or, as
   * `null`, no longer (`chat-local-run-notice.ts`). Only on the live stream;
   * never stored. Incoming client metadata deliberately does not accept this
   * field. */
  localRunSilence?: ChatLocalRunSilence | undefined;
  docxEditPreferences?:
    | {
        docxEditRepresentation?: "tracked-changes" | "direct" | undefined;
        editApplyMode?: "manual" | "auto" | undefined;
      }
    | undefined;
  mentions?: ChatMentionsData | undefined;
  /** Server-owned marker for the ID representation persisted in tool parts.
   * Incoming client metadata deliberately does not accept this field. */
  refEncoding?: ChatRefEncoding | undefined;
  /** Server-owned replay context for persisted tool references. */
  refContext?: ChatRefContext | undefined;
  /** Server-owned native interrupt identity, retained with the transcript
   * after the delivery log expires. Incoming metadata cannot set this. */
  resumeSnapshot?:
    | Extract<ChatTurnResumeProbe, { type: "transcript" }>["resumeSnapshot"]
    | undefined;
  /** Server-owned provenance. Incoming client metadata validation deliberately
   *  does not accept this field. */
  serverProvenance?:
    | {
        type: "search-summary";
        version: 1;
      }
    | undefined;
  /** Server-owned grounded documents. Incoming client metadata validation
   * deliberately does not accept this field. */
  sourceDocuments?: ChatSourceDocument[] | undefined;
  /** Server-owned terminal state. Incoming client metadata validation
   * deliberately does not accept this field. */
  turnOutcome?: ChatTurnOutcome | undefined;
  /** Server-owned: what the assistant turn has spent of its budget, which a
   * later request of the same turn (an approval's answer) adds to. Incoming
   * client metadata validation deliberately does not accept this field. */
  turnSpend?: ChatTurnSpend | undefined;
  /** Model that owns an assistant turn, including its approval resumes. */
  turnModel?:
    | {
        provider: OrganizationAIProvider;
        model: string;
        reasoningEffort?: ReasoningEffort;
      }
    | undefined;
  usage?: ChatMessageUsage | undefined;
  /**
   * How full the context of the harness that ran the turn on the member's
   * computer was after its last model request, against its window, as the
   * harness reported both. Server-owned; absent on a cloud turn.
   */
  localRunContext?: ChatLocalRunContext | undefined;
  /**
   * The model a turn on the member's computer asked for and the one its
   * harness ran it on, which a reroute makes differ. Server-owned; absent on
   * a cloud turn.
   */
  localRunModel?: ChatLocalRunModel | undefined;
  /**
   * The turn's file changes on the member's computer were undone. Written by
   * the server when the computer reports the restore; incoming client
   * metadata validation deliberately does not accept this field.
   */
  localFilesUndone?: ChatLocalFilesUndone | undefined;
};

export type ChatMessageRole = UIMessage["role"];

export type ChatCompactionSummary = {
  version: 1;
  blocked: string[];
  constraints: string[];
  criticalContext: string[];
  done: string[];
  goal: string | null;
  inProgress: string[];
  keyDecisions: {
    decision: string;
    rationale: string | null;
  }[];
  modifiedFiles: string[];
  nextSteps: string[];
  readFiles: string[];
};

type PersistedChatToolPartV3 = PersistedToolCallPart | PersistedToolResultPart;

/**
 * Non-tool parts of a TanStack message do not depend on the registered tool
 * map (`ChatClientTools`), so persisted chat types stay decoupled from
 * `chat-tools.ts` and the full MCP/handler graph.
 */
type PersistedNonToolChatPart =
  | Exclude<
      MessagePart,
      { type: "text" | "thinking" | "tool-call" | "tool-result" | "subagent" }
    >
  | (Extract<MessagePart, { type: "text" }> & {
      /** Provider artefacts a writer stored with the text, kept as stored. */
      providerMetadata?: PersistedJsonObject;
    })
  | (ThinkingPart & {
      /**
       * Server-issued replay identity; historical parts may have none. One
       * naming a provider or format this release does not list (a newer
       * release's, or one since retired) is kept as stored but unverified:
       * replay accepts only a provenance it can verify.
       */
      provenance?: ReasoningProvenance | PersistedJsonObject;
      /** Provider artefacts a writer stored with the reasoning, kept as stored. */
      providerMetadata?: PersistedJsonObject;
    });

export type ChatSubagentPart = Extract<MessagePart, { type: "subagent" }>;

/** The fields of a sub-agent run a stored part keeps: every field the SDK
 *  gives the run's handle except its messages and the client's stop hook. */
export type PersistedSubagentHandle = Omit<
  ChatSubagentPart["subagent"],
  "messages" | "stop"
>;

/**
 * One message of a sub-agent run as stored: its parts are encoded exactly as
 * a chat message's own content, so every rule a stored message follows
 * (canonical tool encoding, result retention, the part budget) holds for a
 * child's parts too.
 */
type PersistedSubagentMessage = {
  content: PersistedChatMessageContentV3;
  id: string;
  role: ChatSubagentPart["subagent"]["messages"][number]["role"];
};

export type PersistedSubagentPart = {
  subagent: PersistedSubagentHandle & {
    messages: PersistedSubagentMessage[];
  };
  type: "subagent";
};

export type PersistedChatMessageContentV3 = {
  data: (
    PersistedChatToolPartV3 | PersistedSubagentPart | PersistedNonToolChatPart
  )[];
  metadata?: ChatMessageMetadata | undefined;
  readonly [persistedChatMessageContentV3Proof]: true;
  version: 3;
};

/** Stored rows are upgraded to v3 before runtime readers start. */
export type PersistedChatMessageContent = PersistedChatMessageContentV3;
