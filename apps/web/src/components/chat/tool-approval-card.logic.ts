import { panic } from "better-result";

import {
  type ChatLocalRunApprovalAnswer,
  localRunAnswersSent,
  localRunApprovalAnswers,
  localRunApprovalOffers,
  localRunGrantScopes,
} from "@stll/api-contract/chat-local-run-approval-answers";
import type { ChatLocalRunApprovalAsk } from "@stll/api-contract/chat-local-run-request";
import { requiresPerCallChatApproval } from "@stll/api-contract/chat-secret";
import {
  SHAREPOINT_REFUSAL_CODE,
  type SharepointRefusalCode,
} from "@stll/api-contract/sharepoint";
import {
  type FOLIO_AGENT_TOOL_NAMES,
  parseSuggestChangesInput,
} from "@stll/folio-agents";
import type { FolioAgentToolInputByName } from "@stll/folio-agents/tool-contract";
import { FOLIO_DOCUMENT_OPERATION_TYPES } from "@stll/folio-core";
import { slugify } from "@stll/text-normalize";

import { describeSuggestionChange } from "@/components/ai-suggestions/review-operation-labels";
import { summarizeOperation } from "@/components/ai-suggestions/review-suggestion-builder";
import {
  isApprovalOnceChatToolName,
  isExternalMcpToolName,
  isToolApprovedByGrant,
} from "@/components/chat/chat-ui-tools";
import type {
  ApprovalToolName,
  ToolApprovalGrant,
} from "@/components/chat/chat-ui-tools";
import type { McpConnectionsResponse } from "@/lib/knowledge/queries";

const EXTERNAL_MCP_SLUG_MAX_LENGTH = 64;

const sanitizeExternalMcpSlug = (slug: string): string =>
  slugify(slug, {
    charset: "ascii",
    fallback: "tool",
    maxLength: EXTERNAL_MCP_SLUG_MAX_LENGTH,
    separator: "_",
  });

type ExternalMcpGrantConnection = Pick<
  McpConnectionsResponse["connections"][number],
  "connectorSlug" | "enabled" | "readOnlyExposedToolNames" | "writePolicy"
>;

/**
 * Whether a standing grant (`conversation` or `always`) can cover an external
 * MCP tool. Mirrors the server's `writePolicy` rules:
 * - `allow_writes`: standing grants cover every tool on the connector.
 * - `ask_before_writing` / `read_only`: standing grants cover only tools that
 *   explicitly declared `readOnlyHint: true`.
 * Fails closed when connections are not loaded yet or match ambiguously.
 */
export const canGrantExternalMcpTool = ({
  connections,
  toolName,
}: {
  connections: readonly ExternalMcpGrantConnection[] | undefined;
  toolName: ApprovalToolName;
}): boolean => {
  if (!isExternalMcpToolName(toolName)) {
    return true;
  }
  if (connections === undefined) {
    return false;
  }
  const matches = connections.filter(
    (connection) =>
      connection.enabled &&
      toolName.startsWith(
        `mcp__${sanitizeExternalMcpSlug(connection.connectorSlug)}__`,
      ),
  );
  if (matches.length !== 1) {
    return false;
  }
  const matched = matches[0];
  if (matched === undefined) {
    return false;
  }
  if (matched.writePolicy === "allow_writes") {
    return true;
  }
  return matched.readOnlyExposedToolNames.includes(toolName);
};

type HasAutomaticApprovalOptions = {
  alwaysApprovedTools: ReadonlySet<ToolApprovalGrant>;
  canAllowInConversation: boolean;
  canAlwaysAllow: boolean;
  conversationApprovedTools: ReadonlySet<ToolApprovalGrant>;
  name: ApprovalToolName;
};

export const hasAutomaticApproval = ({
  alwaysApprovedTools,
  canAllowInConversation,
  canAlwaysAllow,
  conversationApprovedTools,
  name,
}: HasAutomaticApprovalOptions) =>
  !requiresPerCallChatApproval(name) &&
  !isApprovalOnceChatToolName(name) &&
  ((canAllowInConversation &&
    isToolApprovedByGrant(conversationApprovedTools, name)) ||
    (canAlwaysAllow && isToolApprovedByGrant(alwaysApprovedTools, name)));

/** What a run's approval says of itself that decides what may answer it. */
type AskedApproval = Pick<
  ChatLocalRunApprovalAsk,
  "decisions" | "toolName" | "toolNamedBy"
>;

/**
 * What a card offers beside a denial. A run's approval offers what the run
 * takes, and to store an approval only where the run's harness names the tool
 * itself (`localRunApprovalOffers`); `asked` is `null` where stella asks.
 */
export const offeredApprovals = ({
  asked,
  canAllowInConversation,
  canAlwaysAllow,
  offeredSite,
}: {
  asked: AskedApproval | null;
  canAllowInConversation: boolean;
  canAlwaysAllow: boolean;
  offeredSite: string | null;
}) => {
  if (asked === null) {
    return {
      once: true,
      site: offeredSite,
      conversation: canAllowInConversation ? "grant" : null,
      always: canAlwaysAllow,
    } as const;
  }
  const offers = localRunApprovalOffers(asked, [
    ...(canAllowInConversation ? (["conversation"] as const) : []),
    ...(canAlwaysAllow ? (["always"] as const) : []),
  ]);
  // For a browser step the website is what the run keeps.
  return offers.conversation === "run" &&
    offeredSite !== null &&
    asked.toolNamedBy === "harness"
    ? ({ ...offers, site: offeredSite, conversation: null } as const)
    : ({ ...offers, site: null } as const);
};

/** What the card of a blocked tool offers beside a denial. */
export const NOTHING_OFFERED = {
  once: false,
  site: null,
  conversation: null,
  always: false,
} as const satisfies ReturnType<typeof offeredApprovals>;

/** The answers a run gets from what its card offers. */
export const answersSentTo = ({
  site,
  ...offers
}: ReturnType<
  typeof offeredApprovals
>): readonly ChatLocalRunApprovalAnswer[] =>
  site === null
    ? localRunAnswersSent(offers)
    : localRunAnswersSent({ ...offers, conversation: "run" });

/**
 * Whether a card may be answered without the member, by a website's grant, a
 * tool's grant or the browser gate: a run takes only the answers it named,
 * and only for a tool its harness names itself.
 */
export const takesStoredAnswer = (
  asked: AskedApproval | null,
  by: "gate" | "site" | "tool",
): boolean => {
  if (asked === null) {
    return true;
  }
  if (asked.toolNamedBy !== "harness") {
    return false;
  }
  switch (by) {
    case "gate":
      return asked.decisions.includes("approve");
    case "site":
      return localRunApprovalAnswers(asked).includes("approve_for_session");
    case "tool":
      return localRunGrantScopes(asked).length > 0;
    default:
      by satisfies never;
      return panic("Unknown stored answer");
  }
};

/**
 * Stable discriminator for the server-executed `suggest_changes` variant's
 * "no configured author name" outcome -- mirrors
 * `SUGGEST_CHANGES_AUTHOR_NAME_REQUIRED_CODE` in
 * `apps/api/src/handlers/chat/tools/auto-apply-suggest-changes-tools.ts`
 * (a plain string literal, no shared runtime logic to import across the
 * apps/api - apps/web boundary).
 */
const SUGGEST_CHANGES_AUTHOR_NAME_REQUIRED_CODE = "author_name_required";

export type SuggestChangesApplyOutcome =
  | {
      kind: "applied";
      appliedCount: number;
      representation: "direct" | "tracked-changes";
      skippedCount: number;
    }
  | { kind: "author-name-required"; message: string }
  /** The document's SharePoint file refused the edit; nothing was saved. */
  | { kind: "sharepoint-refused"; code: SharepointRefusalCode };

const SHAREPOINT_REFUSAL_CODES: ReadonlySet<string> = new Set(
  Object.values(SHAREPOINT_REFUSAL_CODE),
);

const isSharepointRefusalCode = (code: string): code is SharepointRefusalCode =>
  SHAREPOINT_REFUSAL_CODES.has(code);

type SuggestChangesApplyOutputLike =
  | {
      success: true;
      applied: readonly unknown[];
      representation: "direct" | "tracked-changes";
      skipped: readonly unknown[];
    }
  | { success: false; code: string; message: string };

/**
 * Turns the apply variant's completed-tool-call output into a render-ready
 * outcome for `ToolApprovalCard`'s result block. Returns `null` for a
 * failure code with no known UI treatment: the backend answers with
 * author-name-required or a SharePoint refusal, and every other failure on
 * this tool is a thrown `ChatToolError`, which never reaches this shape, so
 * `null` here is a defensive "render nothing".
 */
export const describeSuggestChangesApplyOutcome = (
  output: SuggestChangesApplyOutputLike,
): SuggestChangesApplyOutcome | null => {
  if (output.success) {
    return {
      kind: "applied",
      appliedCount: output.applied.length,
      representation: output.representation,
      skippedCount: output.skipped.length,
    };
  }

  if (output.code === SUGGEST_CHANGES_AUTHOR_NAME_REQUIRED_CODE) {
    return { kind: "author-name-required", message: output.message };
  }

  return isSharepointRefusalCode(output.code)
    ? { kind: "sharepoint-refused", code: output.code }
    : null;
};

/** One proposed DOCX edit, as the approval card words it. */
export type ProposedDocxEdit = {
  /** The kind of change, worded by the review panel's own summary. */
  summary: string;
  /** The wording the edit puts in the document, when the summary does not quote it. */
  text: string | null;
};

export type ProposedDocxInput =
  FolioAgentToolInputByName[typeof FOLIO_AGENT_TOOL_NAMES.suggestChanges];

// Every type, whatever the surface allowed: the card only words the call.
const DESCRIBABLE_OPERATIONS = {
  operationTypes: FOLIO_DOCUMENT_OPERATION_TYPES,
};

/**
 * Word the operations a `suggest_changes` call proposes, so the user approves
 * what will change rather than where folio stores it. Each operation is read
 * with folio's own parser, one at a time so a malformed one does not hide the
 * rest; one it cannot read is left out (the card's count still includes it).
 */
export const describeProposedDocxEdits = (
  input: ProposedDocxInput,
): ProposedDocxEdit[] => {
  // A version-pinned batch may omit per-block hashes. The preview only
  // decodes that proposal. The reviewer checks the live version on apply.
  const options = input.documentVersion
    ? {
        ...DESCRIBABLE_OPERATIONS,
        documentVersion: { current: input.documentVersion },
      }
    : DESCRIBABLE_OPERATIONS;
  return input.operations.flatMap((raw) => {
    const parsed = parseSuggestChangesInput(
      { ...input, operations: [raw] },
      options,
    );
    const operation = parsed.ok ? parsed.operations.at(0) : undefined;
    if (operation === undefined) {
      return [];
    }
    const change = describeSuggestionChange(operation);
    // A range replacement already quotes its new text in the summary.
    const text =
      change?.type === "text" && operation.type !== "replaceRange"
        ? change.text
        : null;
    return [{ summary: summarizeOperation(operation), text }];
  });
};
