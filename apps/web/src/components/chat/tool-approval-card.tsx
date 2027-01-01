import { useId, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import {
  BROWSER_CONTROL_ACTION,
  BROWSER_CONTROL_TOOL_NAME,
  BROWSER_FIND_TYPE,
  parseBrowserControlCommand,
} from "@stll/api-contract/browser-control";
import type { BrowserControlCommand } from "@stll/api-contract/browser-control";
import { browserSiteGrantHost } from "@stll/api-contract/browser-site-grants";
import {
  BROWSER_STEP_ASK_REASON,
  BROWSER_STEP_GATE,
  type BrowserStepAskReason,
  type BrowserStepDecision,
} from "@stll/api-contract/browser-step-gate";
import { WEB_SEARCH_TOOL_BY_HARNESS } from "@stll/api-contract/chat-agent-permission-subject";
import { isDeclinedChatToolCall } from "@stll/api-contract/chat-declined-call";
import type { ChatLocalRunApprovalAnswer } from "@stll/api-contract/chat-local-run-approval-answers";
import {
  CHAT_LOCAL_RUN_GRANTING_ANSWERS,
  type ChatLocalRunApprovalChange,
  type ChatLocalRunApprovalGrant,
  type ChatLocalRunApprovalScope,
  type ChatLocalRunApprovalValue,
  isLocalRunCommandShortened,
  localRunApprovalListing,
  localRunApprovalPathsView,
} from "@stll/api-contract/chat-local-run-approval-paths";
import type { ChatLocalRunApprovalAsk } from "@stll/api-contract/chat-local-run-request";
import {
  localRunApprovalSubtitle,
  localRunProposedPlan,
  localRunToolView,
} from "@stll/api-contract/chat-local-run-steps";
import {
  CHAT_LOCAL_RUN_TOOL_NAMES,
  isChatLocalRunToolName,
  parseChatLocalRunToolCall,
} from "@stll/api-contract/chat-local-run-tool";
import { requiresPerCallChatApproval } from "@stll/api-contract/chat-secret";
import {
  formatReadableInputValue,
  getApprovalInputRows,
  getCompleteConnectorInputRows,
  humanizeIdentifier,
} from "@stll/api-contract/chat-tool-input-rows";
import type { ChatWaitingCallInput } from "@stll/api-contract/chat-waiting-call-input";
import {
  DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE,
  type DesktopRunnerApprovalMode,
} from "@stll/api-contract/desktop-runner";
import { rememberInputSchema } from "@stll/api-contract/memory-remember";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import { DecisionBar } from "@stll/ui/decision-bar";
import { DetailsGrid, DetailsItem } from "@stll/ui/details-grid";
import { useMountEffect } from "@stll/ui/effects";
import {
  BrainIcon,
  BrowserControlIcon,
  CheckIcon,
  GlobeIcon,
  PencilIcon,
  XIcon,
} from "@stll/ui/icons";
import { Loader } from "@stll/ui/loader";
import { MatterIcon } from "@stll/ui/matter-icon";
import { ScrollArea } from "@stll/ui/scroll-area";
import { StatusMark } from "@stll/ui/status-mark";
import { TruncatedText } from "@stll/ui/truncated-text";
import { containedEventHandler } from "@stll/ui/use-contained-handler";
import { cn } from "@stll/ui/utils";

import { MessageResponse } from "@/components/ai-elements/message";
import { AuthorNameRequiredDialog } from "@/components/chat/author-name-required-dialog";
import {
  useApprovalBlockReason,
  useChatApproval,
} from "@/components/chat/chat-approval-context";
import { memoryAttributionOptions } from "@/components/chat/chat-memory-attribution";
import {
  getApprovalToolName,
  getChatToolIcon,
  getChatToolTitleKey,
  isApprovalOnceChatToolName,
  isExternalInputChatToolName,
  isExternalMcpToolName,
  isNonPersistentGrantChatToolName,
  isRegistryWriteSummaryToolName,
  isSuggestChangesApplyOutput,
  LOCAL_RUN_TITLE_KEYS,
} from "@/components/chat/chat-ui-tools";
import type {
  ApprovalToolName,
  ApprovalToolPart,
  ChatToolIcon,
  ChatUITools,
  PendingApprovalToolPart,
  SuggestChangesApplyOutput,
} from "@/components/chat/chat-ui-tools";
import {
  type LocalBrowserQuestion,
  localBrowserQuestion,
} from "@/components/chat/local-browser-site";
import { useLocalRunSubtitleText } from "@/components/chat/local-run-subtitle";
import { findMcpConnectorIconHref } from "@/components/chat/mcp-connector-icon";
import {
  answersSentTo,
  canGrantExternalMcpTool,
  describeProposedDocxEdits,
  describeSuggestChangesApplyOutcome,
  hasAutomaticApproval,
  NOTHING_OFFERED,
  offeredApprovals,
  type ProposedDocxInput,
  takesStoredAnswer,
} from "@/components/chat/tool-approval-card.logic";
import {
  buildRegistryWriteSummaryRows,
  findCachedReaderAnnotationRows,
  findReaderAnnotationMark,
  getReaderAnnotationEditTargetId,
} from "@/components/chat/tool-approval-summary";
import type { ReaderAnnotationMark } from "@/components/chat/tool-approval-summary";
import {
  getToolOutputError,
  TOOL_FAILURE_TREATMENT,
  ToolCallRawError,
  toolFailureLabelKey,
} from "@/components/chat/tool-call-card";
import type {
  ToolCallAction,
  ToolFailureLabelKey,
} from "@/components/chat/tool-call-card";
import { WebSearchApproval } from "@/components/chat/web-search-approval";
import { readerAnnotationKeys } from "@/components/legal-reader/annotations/reader-annotations-query";
import { useProxiedIconSrc } from "@/components/proxied-icon";
import {
  currentBrowserStepDecision,
  useBrowserStepDecision,
} from "@/features/chat/browser-control/browser-approval-state";
import {
  type BrowserApprovalDetail,
  getBrowserApprovalDetails,
} from "@/features/chat/browser-control/browser-approval-summary";
import { useBrowserSiteGrants } from "@/features/chat/browser-control/browser-site-grants";
import type { ChatBrowserGate } from "@/features/chat/chat-runtime";
import { DesktopFeatureUpdateNotice } from "@/features/chat/desktop-feature-update";
import { recordShownCallInput } from "@/features/chat/shown-call-inputs";
import { waitingCallInputOptions } from "@/features/chat/waiting-call-input";
import { awaitsReader } from "@/hooks/chat-question-focus";
import type { TranslationKey } from "@/i18n/types";
import { SIGNED_OUT_QUERY_OWNER } from "@/lib/account/auth-query-owner";
import { MEMORY_KIND_KEYS } from "@/lib/account/memory-kind-keys";
import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";
import type { DocxEditRepresentation } from "@/lib/chat-edit-mode";
import { DOCX_EDIT_REPRESENTATION } from "@/lib/chat-edit-mode";
import { detached } from "@/lib/detached";
import { sharepointRefusalMessage } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import {
  mcpConnectionsOptions,
  mcpConnectorsOptions,
} from "@/lib/knowledge/queries";
import { queryView } from "@/lib/query-view.logic";
import { subscribeQueryCacheKey } from "@/lib/react-query";
import { toSafeId } from "@/lib/safe-id";
import { useQueryViewError } from "@/lib/use-query-view";
import { workspacesNavigationOptions } from "@/lib/workspaces/queries";

type UpdateEntityFieldsInput = ChatUITools["update-entity-fields"]["input"];
type CreateWorkspaceDocumentInput =
  ChatUITools["create_matter_document"]["input"];

const getApprovalId = (part: ApprovalToolPart): string | null => {
  const { state } = part;
  switch (state) {
    case "awaiting-input":
    case "input-complete":
    case "input-streaming":
      return null;
    case "approval-requested":
    case "approval-responded":
    case "complete":
    case "error":
      return part.approval.id;
    default:
      state satisfies never;
      return panic("Unhandled approval tool state");
  }
};

const getApprovalPartInput = (part: ApprovalToolPart): unknown => part.input;

// -- Update summary (rich rendering) --

type UpdateSummaryProps = {
  input: UpdateEntityFieldsInput;
};

const UpdateSummary = ({ input }: UpdateSummaryProps) => {
  const t = useTranslations();
  const newVal = input.value;

  // The tool input carries per-turn chat refs (prop_N/ent_N), not stable
  // property/entity ids, so the property can no longer be resolved from the
  // React Query cache for name/option colors; the refs are shown as-is.
  const propName = input.propertyRef;

  let displayNew: string | null = null;
  if (Array.isArray(newVal)) {
    displayNew = newVal.join(", ");
  } else if (typeof newVal === "string") {
    displayNew = newVal;
  } else if (newVal !== null) {
    displayNew = JSON.stringify(newVal);
  }

  return (
    <div className="border-border-subtle flex flex-col gap-1.5 border-t px-3 py-2">
      <code className="text-muted-foreground text-xs break-all">
        {input.entityRef}
      </code>
      {/* Property change */}
      <div className="flex items-center gap-1.5 text-xs">
        <span className="text-muted-foreground">{propName}:</span>
        <span className="font-medium">{displayNew ?? t("common.empty")}</span>
      </div>
    </div>
  );
};

// -- Active DOCX edit summary --

type SuggestChangesSummaryProps = {
  input: ProposedDocxInput;
  /** The active file the batch targets, when the surface knows it. */
  activeFileName?: string | undefined;
};

const SuggestChangesSummary = ({
  activeFileName,
  input,
}: SuggestChangesSummaryProps) => {
  const t = useTranslations("chat.tool");
  const edits = describeProposedDocxEdits(input);
  const previewEdits = edits.slice(0, 3);
  // Only describable operations can be "more"; the count line above still
  // reports every operation the model sent.
  const hiddenCount = edits.length - previewEdits.length;

  return (
    <div className="border-border-subtle flex flex-col gap-1.5 border-t px-3 py-2 text-xs">
      {activeFileName && (
        <TruncatedText
          className="text-foreground-strong-muted font-medium"
          render={<div />}
        >
          {activeFileName}
        </TruncatedText>
      )}
      <div className="text-muted-foreground">
        {t("docxEditSummary", { count: input.operations.length })}
      </div>
      {previewEdits.map((edit, index) => (
        <div
          className="flex min-w-0 flex-col"
          // oxlint-disable-next-line react/no-array-index-key -- previewEdits is a read-only summary of an immutable AI tool-call input; never edited/reordered by the user.
          key={index}
        >
          <TruncatedText className="text-foreground-strong-muted">
            {edit.summary}
          </TruncatedText>
          {edit.text !== null && (
            <TruncatedText className="text-muted-foreground">
              {edit.text}
            </TruncatedText>
          )}
        </div>
      ))}
      {hiddenCount > 0 && (
        <div className="text-muted-foreground">
          {t("docxEditMore", { count: hiddenCount })}
        </div>
      )}
    </div>
  );
};

// -- Create workspace document summary --

type CreateWorkspaceDocumentSummaryProps = {
  input: CreateWorkspaceDocumentInput;
};

/**
 * Approval preview for `create_matter_document`: the model-supplied
 * title/filename and a truncated preview of the Markdown body, so the user
 * can see what will be written before approving a document write — rather
 * than the bare label the generic `ToolApprovalCard` falls back to.
 */
const CreateWorkspaceDocumentSummary = ({
  input,
}: CreateWorkspaceDocumentSummaryProps) => {
  const t = useTranslations();
  const trimmedTitle = input.title.trim();
  const fileName = `${trimmedTitle.length > 0 ? trimmedTitle : input.title}.docx`;
  const markdownPreview = formatReadableInputValue({
    emptyLabel: t("common.empty"),
    value: input.markdown,
  });

  return (
    <div className="border-border-subtle flex flex-col gap-1.5 border-t px-3 py-2 text-xs">
      <TruncatedText
        className="text-foreground-strong-muted font-medium"
        render={<div />}
      >
        {fileName}
      </TruncatedText>
      <TruncatedText
        className="text-muted-foreground whitespace-pre-wrap"
        lines={4}
        render={<div />}
      >
        {markdownPreview}
      </TruncatedText>
    </div>
  );
};

// -- Automatic apply result (server-executed `suggest_changes`) --

type ChatToolTranslationKey = Parameters<
  ReturnType<typeof useTranslations<"chat.tool">>
>[0];

const REPRESENTATION_LABEL_KEY = {
  [DOCX_EDIT_REPRESENTATION.trackedChanges]:
    "suggestChangesRepresentationTrackedChanges",
  [DOCX_EDIT_REPRESENTATION.direct]: "suggestChangesRepresentationDirect",
} as const satisfies Record<DocxEditRepresentation, ChatToolTranslationKey>;

type SuggestChangesApplyResultProps = {
  output: SuggestChangesApplyOutput;
};

/**
 * Completed-call result for the server-executed `suggest_changes` variant
 * (the `auto` DOCX-edit mode): a concise "Applied N edits (M skipped)" line
 * on success, or -- when the tool returned the structured
 * `author_name_required` outcome instead of writing anything -- a message
 * plus a button that opens `AuthorNameRequiredDialog` and retries the turn
 * once a name is saved. The representation is read from the output, never
 * from the mutable composer preference, so a historical card stays right.
 */
const SuggestChangesApplyResult = ({
  output,
}: SuggestChangesApplyResultProps) => {
  const chat = useTranslations("chat");
  const t = useTranslations("chat.tool");
  const { handleRetryAfterAuthorNameSet } = useChatApproval();
  const [nameDialogOpen, setNameDialogOpen] = useState(false);

  const outcome = describeSuggestChangesApplyOutcome(output);
  if (outcome === null) {
    return null;
  }

  if (outcome.kind === "sharepoint-refused") {
    return (
      <div className="border-border-subtle text-muted-foreground border-t px-3 py-2 text-xs">
        {t("suggestChangesSharepointRefused")}{" "}
        {sharepointRefusalMessage(outcome.code)}
      </div>
    );
  }

  if (outcome.kind === "applied") {
    return (
      <div className="border-border-subtle text-muted-foreground border-t px-3 py-2 text-xs">
        {outcome.skippedCount > 0
          ? t("suggestChangesAppliedWithSkipped", {
              applied: outcome.appliedCount,
              skipped: outcome.skippedCount,
            })
          : t("suggestChangesApplied", {
              applied: outcome.appliedCount,
            })}{" "}
        · {t(REPRESENTATION_LABEL_KEY[outcome.representation])}
      </div>
    );
  }

  return (
    <div className="border-border-subtle flex flex-col items-start gap-2 border-t px-3 py-2 text-xs">
      <p className="text-muted-foreground">{chat("enterAuthorName")}</p>
      <Button
        onClick={() => setNameDialogOpen(true)}
        size="xs"
        variant="outline"
      >
        {t("suggestChangesSetNameAction")}
      </Button>
      <AuthorNameRequiredDialog
        onNameSaved={() => {
          setNameDialogOpen(false);
          detached(
            Promise.resolve(handleRetryAfterAuthorNameSet?.()),
            "tool-approval-card.retry-after-author-name",
          );
        }}
        onOpenChange={setNameDialogOpen}
        open={nameDialogOpen}
      />
    </div>
  );
};

// -- Main card --

type ToolApprovalCardProps = {
  action?: ToolCallAction | undefined;
  /** Threaded through for the `suggest_changes` approval summary; see
   *  `ChatThreadMessagesProps.activeFileName`. */
  activeFileName?: string | undefined;
  /**
   * Whether the conversation still waits on this card. False once a later
   * user message superseded the turn (the server cancels the approval when it
   * accepts that message) or when the card belongs to an earlier turn; the
   * request then shows without controls and is never answered automatically.
   * Independent of `isTurnActive`: a card is awaited while its request
   * streams in and while its answer is being submitted, and neither once the
   * turn ended.
   */
  isAwaitingUser: boolean;
  /** Whether the turn this card belongs to is still running. */
  isTurnActive: boolean;
  part: ApprovalToolPart;
  /** What a run on the member's computer asked; `null` when stella asks. */
  asked: ChatLocalRunApprovalAsk | null;
};

// Connector reads only decorate the card with an icon; the approval stays
// usable without them.
const useMcpApprovalIconHref = ({
  activeOrganizationId,
  name,
}: {
  activeOrganizationId: string;
  name: ApprovalToolName;
}): string | undefined => {
  const connectorSlug = getExternalMcpConnectorSlug(name);
  const mcpConnectorsQuery = useQuery({
    ...mcpConnectorsOptions(activeOrganizationId),
    enabled: connectorSlug !== null,
  });
  const connectorsView = queryView(mcpConnectorsQuery);
  const availableConnectors =
    connectorsView.type === "items" ? connectorsView.items.connectors : [];
  return connectorSlug === null
    ? undefined
    : findMcpConnectorIconHref({
        connectorSlug,
        connectors: availableConnectors,
      });
};

/**
 * An approval-gated call whose input is still streaming. The request itself
 * arrives only once the input is complete; until then the card frame shows
 * what is being prepared, so the question the user is about to get is never
 * hidden behind the folded process steps.
 */
export const PendingToolApprovalCard = ({
  part,
}: {
  part: PendingApprovalToolPart;
}) => {
  const { activeOrganizationId } = useChatApproval();
  const t = useTranslations();
  const name = part.name;
  const mcpIconHref = useMcpApprovalIconHref({ activeOrganizationId, name });
  return (
    <div className="bg-muted-subtle my-1 rounded-lg border border-transparent text-sm">
      <div className="flex items-center gap-2 px-3 py-2">
        <ToolApprovalLeadingIcon iconHref={mcpIconHref} toolName={name} />
        <span className="font-medium">
          {getExternalMcpProviderName(name) ?? t(getChatToolTitleKey(name))}
        </span>
        <Loader
          className="ms-auto size-3.5 shrink-0"
          label={t("common.preparing")}
          size="sm"
        />
      </div>
    </div>
  );
};

/**
 * What a browser card asks the member, and why: the shared gate's question
 * for a step of a chat on stella's models, decided here, or the question the
 * desktop's gate put for a step on the member's computer. A website approval
 * the API no longer confirms (`unconfirmed`) asks as a website not allowed.
 * Null when the card asks nothing of the browser gate.
 */
const browserCardQuestion = ({
  decision,
  local,
  unconfirmed,
}: {
  decision: BrowserStepDecision | null;
  local: LocalBrowserQuestion | null;
  unconfirmed: boolean;
}): LocalBrowserQuestion | null => {
  if (decision === null) {
    return local;
  }
  switch (decision.type) {
    case BROWSER_STEP_GATE.ask:
      return { reason: decision.reason, site: decision.site };
    case BROWSER_STEP_GATE.run:
      return unconfirmed && decision.by === "site-grant"
        ? {
            reason: BROWSER_STEP_ASK_REASON.siteNotAllowed,
            site: decision.origin,
          }
        : null;
    case BROWSER_STEP_GATE.refuse:
    case BROWSER_STEP_GATE.needsMember:
      return null;
    default:
      decision satisfies never;
      return panic("Unhandled browser step decision");
  }
};

const unsubscribed = () => () => undefined;

/**
 * The permission level a browser card's step is decided at. A card that
 * waits hears when the level changes, so one that asked before the
 * organization's ceiling was read is decided again once it is.
 */
const useBrowserCardLevel = ({
  browserGate,
  toolCallId,
  waits,
}: {
  browserGate: ChatBrowserGate | undefined;
  toolCallId: string;
  waits: boolean;
}): DesktopRunnerApprovalMode => {
  const readLevel = () =>
    browserGate?.levelFor(toolCallId) ?? DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE;
  return useSyncExternalStore(
    waits && browserGate !== undefined ? browserGate.subscribe : unsubscribed,
    readLevel,
    readLevel,
  );
};

/**
 * How a browser command card is answered, by the shared browser gate
 * (`decideBrowserStep`): the permission level the card's turn was sent with,
 * what the extension last reported for the controlled tab, the websites the
 * chat has been on, and the member's website approvals. A step the level
 * runs, or a page opened on a website the chat has been on, answers itself;
 * one the level refuses (Plan) or hands
 * to the member (a sign-in) also goes through, so the executor answers the
 * model with why it did not run. A browser step on the member's computer
 * comes with the desktop's question (`local`); always allowing its website
 * there approves the step for the rest of the run, whose later steps on the
 * website then follow at once.
 *
 * The member's stored website approvals are the one source of truth for both:
 * a step asked about for nothing but the website (`siteNotAllowed`: a run
 * on the member's computer took its approvals when it started) is answered
 * by an approval the API holds now, read fresh, as always allowing it there
 * would. A step held back for any other reason is never answered so. Like a stored tool grant, an approval the API did not confirm
 * (`unconfirmed`) answers nothing, and the card offers to allow the website.
 */
const useBrowserCardApproval = ({
  browserCommand,
  level,
  local,
  threadId,
  unconfirmed,
}: {
  browserCommand: BrowserControlCommand | null;
  level: DesktopRunnerApprovalMode;
  local: LocalBrowserQuestion | null;
  threadId: string | null;
  unconfirmed: boolean;
}) => {
  const { handleApprove, handleApproveForRun } = useChatApproval();
  const sites = useBrowserSiteGrants(browserCommand !== null || local !== null);
  const decision = useBrowserStepDecision({
    command: browserCommand,
    grantedOrigins: sites.grantedOrigins,
    level,
    threadId,
  });
  const question = browserCardQuestion({ decision, local, unconfirmed });
  // The website a stored approval may answer the card for: one the gate
  // here already answered by it, or one a run on the member's computer asks
  // about only because it took its approvals before the member allowed it.
  const grantedSite =
    decision?.type === BROWSER_STEP_GATE.run && decision.by === "site-grant"
      ? decision.origin
      : null;
  const askedSite =
    local !== null &&
    local.reason === BROWSER_STEP_ASK_REASON.siteNotAllowed &&
    local.site !== null &&
    sites.grantedOrigins.has(local.site)
      ? local.site
      : null;
  const siteGrantOrigin = unconfirmed ? null : (grantedSite ?? askedSite);
  const site = question?.site ?? null;
  // The site the card offers to always allow: one the asking run does not
  // allow (it asks for nothing but the website), or one the member does not
  // allow yet, whatever else holds this step back.
  const askedSiteOf = question === null ? null : question.site;
  const offerable =
    askedSiteOf === null ||
    (question?.reason !== BROWSER_STEP_ASK_REASON.siteNotAllowed &&
      sites.grantedOrigins.has(askedSiteOf))
      ? null
      : askedSiteOf;
  return {
    /** Answers the card when the user always allows its website. */
    approveSite: (approvalId: string, toolName: ApprovalToolName) => {
      detached(
        Promise.resolve(
          local === null
            ? handleApprove(approvalId, toolName)
            : handleApproveForRun(approvalId),
        ),
        "tool-approval-card.approve-site",
      );
    },
    /**
     * Whether the API allows the site now, read with a request of its own.
     * A card on stella's models decides again once that read is back, on
     * what the extension reported at that moment: a re-paired controller, a
     * failed command or a moved tab in the meantime makes it ask.
     */
    confirmSiteGrant: async (): Promise<boolean> => {
      if (siteGrantOrigin === null) {
        return false;
      }
      const fresh = await sites.readFresh();
      if (fresh === null) {
        return false;
      }
      if (browserCommand === null) {
        return local !== null && fresh.has(siteGrantOrigin);
      }
      const now = currentBrowserStepDecision({
        command: browserCommand,
        grantedOrigins: fresh,
        level,
        threadId,
      });
      return (
        now.type === BROWSER_STEP_GATE.run &&
        now.by === "site-grant" &&
        now.origin === siteGrantOrigin
      );
    },
    /**
     * Whether the card answers itself without a website approval: the level
     * runs the step, the page opens on a website the chat has been on, or
     * the step does not run at all and the executor says why.
     */
    answersByLevel:
      decision !== null &&
      (decision.type === BROWSER_STEP_GATE.refuse ||
        decision.type === BROWSER_STEP_GATE.needsMember ||
        (decision.type === BROWSER_STEP_GATE.run &&
          decision.by !== "site-grant")),
    /** The site the card offers to always allow. */
    offeredSite: offerable !== null && sites.canGrant ? offerable : null,
    /** Why the card asks; null when it asks nothing of the browser gate or the desktop did not say. */
    reason: question?.reason ?? null,
    site,
    siteGrantOrigin,
    sites,
  };
};

/** The line a card that asks shows for each reason. */
const BROWSER_ASK_REASON_KEY = {
  [BROWSER_STEP_ASK_REASON.siteNotAllowed]:
    "chat.approval.browser.askReason.siteNotAllowed",
  [BROWSER_STEP_ASK_REASON.noSite]: "chat.approval.browser.askReason.noSite",
  [BROWSER_STEP_ASK_REASON.pageUnconfirmed]:
    "chat.approval.browser.askReason.pageUnconfirmed",
  [BROWSER_STEP_ASK_REASON.embeddedFrame]:
    "chat.approval.browser.askReason.embeddedFrame",
  [BROWSER_STEP_ASK_REASON.possibleSecret]:
    "chat.approval.browser.askReason.possibleSecret",
} as const satisfies Record<BrowserStepAskReason, TranslationKey>;

/** Why a browser card asks, in one line; nothing for a card the gate asks nothing of. */
const BrowserAskReasonLine = ({
  reason,
}: {
  reason: BrowserStepAskReason | null;
}) => {
  const t = useTranslations();
  return reason === null ? null : (
    <p className="border-border-subtle text-muted-foreground border-t px-3 py-2 text-xs">
      {t(BROWSER_ASK_REASON_KEY[reason])}
    </p>
  );
};

/**
 * Under a browser step on the member's computer: a desktop from before
 * website approvals asks about every step, even on a website the member
 * always allows, so the card offers its update.
 */
const LocalBrowserUpdateNotice = ({
  activeOrganizationId,
  toolName,
}: {
  activeOrganizationId: string;
  toolName: string;
}) =>
  toolName === CHAT_LOCAL_RUN_TOOL_NAMES.browser ? (
    <DesktopFeatureUpdateNotice
      activeOrganizationId={activeOrganizationId}
      feature="browserSiteApprovals"
    />
  ) : null;

/**
 * Allows this call and stores a website approval for `site`. The call is
 * allowed either way; a failed save only means the next call asks again.
 */
const AlwaysAllowSiteButton = ({
  allow,
  approve,
  site,
}: {
  allow: ReturnType<typeof useBrowserSiteGrants>["allow"];
  /** Answers the card. */
  approve: () => void;
  site: string;
}) => {
  const t = useTranslations();
  const allowSite = async () => {
    const stored = await allow(site);
    if (stored.isErr()) {
      notifyUserError(stored.error, t("chat.approval.browser.allowSiteFailed"));
    }
  };
  return (
    <Button
      onClick={() => {
        approve();
        detached(allowSite(), "tool-approval-card.allow-browser-site");
      }}
      size="xs"
      title={browserSiteGrantHost(site)}
      variant="outline"
    >
      {t("chat.approval.browser.alwaysAllowSite")}
    </Button>
  );
};

type CardLabelOptions = {
  askedId: string;
  part: ApprovalToolPart;
  scope: ChatLocalRunApprovalScope | null;
  titleId: string;
};

/** What names the card: its title and what it asks. A coding agent's step
 *  without a line of its own is named by its title alone. */
const useCardLabel = ({ askedId, part, scope, titleId }: CardLabelOptions) => {
  const localRunSubtitleText = useLocalRunSubtitleText();
  const name = getApprovalToolName(part);
  const input = getApprovalPartInput(part);
  const isTitleOnly =
    isChatLocalRunToolName(name) &&
    localRunProposedPlan({ name, input }) === null &&
    !localRunSubtitleText(localRunApprovalSubtitle({ name, input, scope }));
  return isTitleOnly ? titleId : `${titleId} ${askedId}`;
};

/** The card's box. While it waits on the member (`awaits`, the approval's
 * id), the chat keeps its answers in view for a reader who follows. */
const ApprovalCardFrame = ({
  asksForDecision,
  awaits,
  children,
  labelledBy,
}: {
  asksForDecision: boolean;
  awaits: string | null;
  children: ReactNode;
  labelledBy: string;
}) => (
  <div
    {...awaitsReader(
      awaits === null ? null : { id: awaits, labelledBy },
      cn(
        "my-1 rounded-lg border text-sm",
        asksForDecision
          ? "border-border bg-muted-subtle"
          : "bg-muted-subtle border-transparent",
      ),
    )}
  >
    {children}
  </div>
);

const AutomaticApprovalResponse = ({ respond }: { respond: () => void }) => {
  useMountEffect(() => {
    respond();
  });

  return null;
};

/**
 * The card's title. A step a coding agent asks about on the member's computer
 * is named by its kind, as its row names it.
 */
const approvalTitleKey = (name: ApprovalToolName, part: ApprovalToolPart) => {
  const titleKind =
    localRunToolView({
      name,
      input: getApprovalPartInput(part),
      output: part.output,
    })?.titleKind ?? null;
  return titleKind === null
    ? getChatToolTitleKey(name)
    : LOCAL_RUN_TITLE_KEYS[titleKind];
};

/**
 * The mark of a call that did not complete, drawn as every card draws it
 * (`TOOL_FAILURE_TREATMENT`): one its turn cut off or never started is
 * stopped, without the failure tint; any other failed.
 */
const ToolFailureMark = ({
  failureLabelKey,
}: {
  failureLabelKey: ToolFailureLabelKey | undefined;
}) => {
  const t = useTranslations();
  const label = failureLabelKey === undefined ? undefined : t(failureLabelKey);
  return failureLabelKey !== undefined &&
    TOOL_FAILURE_TREATMENT[failureLabelKey] === "stopped" ? (
    <StatusMark className="ms-auto" label={label} status="pending" />
  ) : (
    <XIcon
      aria-label={label}
      aria-hidden={label === undefined}
      className="text-destructive ms-auto size-3.5 shrink-0"
      role="img"
    />
  );
};

/**
 * How far the card is with answering `approvalId` without the member. It does
 * so once: an answer that did not go out leaves the approval to the member.
 */
const useAutomaticAnswer = (approvalId: string | null) => {
  const [automatic, setAutomatic] = useState<{
    approvalId: string;
    step: "confirming" | "answered";
  } | null>(null);
  return {
    automaticStep:
      automatic !== null && automatic.approvalId === approvalId
        ? automatic.step
        : null,
    setAutomatic,
  };
};

/** Why the harness asks, in its own words. */
const ApprovalReason = ({ asked }: Pick<ToolApprovalCardProps, "asked">) => {
  const reason = asked?.reason ?? null;
  return reason === null ? null : (
    <p
      className="border-border-subtle border-t px-3 py-2 text-xs wrap-break-word whitespace-pre-wrap"
      dir="auto"
    >
      {reason}
    </p>
  );
};

/**
 * A card the thread already waited on when the page opened is the user's to
 * answer: answering it on its own would resume tool work on a reopened thread
 * with no one asking.
 */
const awaitedAtOpen = (
  approvalId: string | null,
  approvalIdsAwaitedAtOpen: ReadonlySet<string>,
) => approvalId !== null && approvalIdsAwaitedAtOpen.has(approvalId);

const hasStoredAnswer = (
  asked: Parameters<typeof takesStoredAnswer>[0],
  tool: boolean,
  browser: ReturnType<typeof useBrowserCardApproval>,
) =>
  (tool && takesStoredAnswer(asked, "tool")) ||
  (browser.answersByLevel && takesStoredAnswer(asked, "gate")) ||
  (browser.siteGrantOrigin !== null && takesStoredAnswer(asked, "site"));

export const ToolApprovalCard = ({
  action,
  activeFileName,
  isAwaitingUser,
  isTurnActive,
  part,
  asked,
}: ToolApprovalCardProps) => {
  const scope = asked?.scope ?? null;
  const {
    activeOrganizationId,
    approvalIdsAwaitedAtOpen,
    browserGate,
    alwaysApprovedTools,
    conversationApprovedTools,
    confirmStoredApprovalGrant,
    blockedApprovalTools,
    waitsForDocument,
    handleApprove: onApprove,
    handleDeny: onDeny,
    questionAnswers,
  } = useChatApproval();
  const t = useTranslations();
  const titleId = useId();
  const askedId = useId();
  const labelledBy = useCardLabel({ askedId, part, scope, titleId });
  const name = getApprovalToolName(part);
  const approvalId =
    part.state === "approval-requested" ? getApprovalId(part) : null;
  const { automaticStep, setAutomatic } = useAutomaticAnswer(approvalId);
  // Sending the decision temporarily replaces its controls. Keep the receipt
  // on the card so it survives the controls mounting again on failure.
  const [unconfirmedSearch, setUnconfirmedSearch] = useState<string | null>(
    null,
  );
  // The runtime says where the answer is; it has none for one that failed.
  const responded =
    approvalId !== null &&
    (questionAnswers.has(approvalId) || automaticStep === "confirming");
  // The approval a stored grant could not be confirmed for: that card asks.
  const [unconfirmedGrantApprovalId, setUnconfirmedGrantApprovalId] = useState<
    string | null
  >(null);
  const canGrantExternalMcp = useCanGrantExternalMcpTool({
    activeOrganizationId,
    name,
  });

  const {
    canAllowInConversation,
    canAlwaysAllow,
    externalInput,
    externalMcpProviderName,
    isApprovalRequested,
    isApproved,
    isBlocked,
    isFailed,
    isProcessing,
    isDenied,
    label,
    showsExternalInput,
  } = getToolApprovalState({
    blockedApprovalTools,
    canGrantExternalMcp,
    defaultLabel: t(approvalTitleKey(name, part)),
    name,
    part,
    isTurnActive,
    responded,
  });
  const mcpIconHref = useMcpApprovalIconHref({ activeOrganizationId, name });
  // A tool the member's own computer runs is asked about by that run.
  const waitingInput = useWaitingCallInput({
    approvalId,
    asked,
    providerName: externalMcpProviderName,
    toolCallId: part.id,
  });
  const rawErrorDetails = isFailed
    ? getToolOutputError(part.output)
    : undefined;
  const failureLabelKey = isFailed
    ? toolFailureLabelKey({ name, output: part.output, state: part.state })
    : undefined;

  const browserCommand =
    name === BROWSER_CONTROL_TOOL_NAME
      ? parseBrowserControlCommand(getApprovalPartInput(part))
      : null;
  const browserLevel = useBrowserCardLevel({
    browserGate,
    toolCallId: part.id,
    waits: browserCommand !== null && approvalId !== null,
  });
  const browserApproval = useBrowserCardApproval({
    browserCommand,
    level: browserLevel,
    local: localBrowserQuestion(name, getApprovalPartInput(part)),
    threadId: browserGate?.threadId ?? null,
    unconfirmed: approvalId === unconfirmedGrantApprovalId,
  });
  const offered = isBlocked
    ? NOTHING_OFFERED
    : offeredApprovals({
        asked,
        canAllowInConversation,
        canAlwaysAllow,
        offeredSite: browserApproval.offeredSite,
      });
  // A stored grant or website approval answers a card only once the API
  // confirms it still holds; a browser step the level decides needs none.
  const isGrantAutoApproval =
    approvalId !== unconfirmedGrantApprovalId &&
    hasAutomaticApproval({
      alwaysApprovedTools,
      canAllowInConversation,
      canAlwaysAllow,
      conversationApprovedTools,
      name,
    });
  const confirmAutoApproval =
    browserApproval.siteGrantOrigin === null
      ? async () => await confirmStoredApprovalGrant(name)
      : async () => await browserApproval.confirmSiteGrant();
  // Like the member's own click, it waits until the card shows what is sent.
  const shouldAutoApprove =
    waitingInput.type === "shown" &&
    !waitsForDocument?.(name) &&
    !isBlocked &&
    automaticStep !== "answered" &&
    !awaitedAtOpen(approvalId, approvalIdsAwaitedAtOpen) &&
    !requiresPerCallChatApproval(name) &&
    hasStoredAnswer(asked, isGrantAutoApproval, browserApproval);
  const automaticResponse =
    approvalId === null
      ? null
      : {
          key: `${approvalId}:${isBlocked ? "deny" : "approve"}`,
          respond: () => {
            const answered = { approvalId, step: "answered" } as const;
            if (isBlocked) {
              setAutomatic(answered);
              onDeny(approvalId);
            } else if (browserApproval.answersByLevel) {
              setAutomatic(answered);
              onApprove(approvalId, name);
            } else if (shouldAutoApprove) {
              setAutomatic({ approvalId, step: "confirming" });
              const answerIfConfirmed = async () => {
                const confirmed = await confirmAutoApproval();
                setAutomatic((current) =>
                  current?.approvalId === approvalId ? answered : current,
                );
                if (!confirmed) {
                  setUnconfirmedGrantApprovalId(approvalId);
                } else if (browserApproval.siteGrantOrigin === null) {
                  await onApprove(approvalId, name);
                } else {
                  browserApproval.approveSite(approvalId, name);
                }
              };
              detached(
                answerIfConfirmed(),
                "tool-approval-card.confirm-stored-grant",
              );
            }
          },
          // A card the user already answered is not answered again.
          shouldRespond:
            isAwaitingUser &&
            !responded &&
            automaticStep === null &&
            (isBlocked || shouldAutoApprove),
        };
  // Answered cards stop asking, even while the answer waits for the rest of
  // a batch; a browser step the level decides never asks at all.
  const asksForDecision =
    isAwaitingUser &&
    isApprovalRequested &&
    !responded &&
    !isProcessing &&
    !(shouldAutoApprove && browserApproval.answersByLevel);
  // A blocked tool is denied on its own, or by the member if that failed.
  const isAwaitingDecision =
    asksForDecision && (!isBlocked || automaticStep === "answered");

  const search = webSearchCard({
    approvalId,
    waiting: isAwaitingDecision && !isBlocked,
    asked,
    askedId,
    titleId,
    name,
    unconfirmedSearch,
    onUnconfirmed: setUnconfirmedSearch,
    offered,
  });
  if (search) {
    return search;
  }

  return (
    <ApprovalCardFrame
      asksForDecision={asksForDecision}
      awaits={
        isAwaitingDecision && !automaticResponse?.shouldRespond
          ? approvalId
          : null
      }
      labelledBy={labelledBy}
    >
      {automaticResponse?.shouldRespond && (
        <AutomaticApprovalResponse
          key={automaticResponse.key}
          respond={automaticResponse.respond}
        />
      )}
      {/* Header: icon + label + status */}
      <div className="flex items-center gap-2 px-3 py-2">
        <ToolApprovalLeadingIcon iconHref={mcpIconHref} toolName={name} />
        <span className="font-medium" id={titleId}>
          {label}
        </span>
        <ToolApprovalStatus
          failureLabelKey={failureLabelKey}
          isApproved={isApproved}
          isDenied={isDenied}
          isFailed={isFailed}
          isProcessing={isProcessing}
        />
        {action !== undefined && (
          <Button
            className="-me-1 shrink-0"
            onClick={action.onClick}
            size="xs"
            type="button"
            variant="ghost"
          >
            {action.label}
          </Button>
        )}
      </div>

      <ToolApprovalSummary
        activeFileName={activeFileName}
        askedId={askedId}
        browserSite={browserApproval.site}
        externalInput={showsExternalInput ? externalInput : undefined}
        waitingInput={waitingInput}
        isAwaitingDecision={isAwaitingDecision}
        part={part}
        scope={scope}
        providerName={externalMcpProviderName ?? label}
      />
      <ApprovalReason asked={asked} />
      {scope !== null && (
        <ApprovalScope answers={answersSentTo(offered)} scope={scope} />
      )}
      {failureLabelKey !== undefined && (
        <div className="px-3">
          <ToolCallRawError rawErrorDetails={rawErrorDetails} />
        </div>
      )}
      {approvalId && isAwaitingDecision && (
        <>
          <BrowserAskReasonLine reason={browserApproval.reason} />
          <LocalBrowserUpdateNotice
            activeOrganizationId={activeOrganizationId}
            toolName={name}
          />
          <ApprovalAnswers
            allowSite={browserApproval.sites.allow}
            approvalId={approvalId}
            approveSite={browserApproval.approveSite}
            name={name}
            offered={offered}
            waitingInput={waitingInput}
          />
        </>
      )}
    </ApprovalCardFrame>
  );
};

/** How the call stands: working, allowed, denied or failed. */
const ToolApprovalStatus = ({
  failureLabelKey,
  isApproved,
  isDenied,
  isFailed,
  isProcessing,
}: Pick<
  ReturnType<typeof getToolApprovalState>,
  "isApproved" | "isDenied" | "isFailed" | "isProcessing"
> & {
  failureLabelKey: ReturnType<typeof toolFailureLabelKey> | undefined;
}) => {
  const t = useTranslations();
  return (
    <>
      {isProcessing && (
        <Loader
          className="ms-auto size-3.5 shrink-0"
          label={t("common.running")}
          size="sm"
        />
      )}
      {isApproved && (
        <CheckIcon
          aria-label={t("chat.approval.allowed")}
          className="text-success ms-auto size-3.5 shrink-0"
          role="img"
        />
      )}
      {isDenied && (
        <XIcon
          aria-label={t("chat.approval.denied")}
          className="text-destructive ms-auto size-3.5 shrink-0"
          role="img"
        />
      )}
      {isFailed && <ToolFailureMark failureLabelKey={failureLabelKey} />}
    </>
  );
};

/** The buttons of a card that asks: what it offers, and a denial. */
const ApprovalAnswers = ({
  allowSite,
  approvalId,
  approveSite,
  name,
  offered,
  waitingInput,
}: {
  allowSite: ReturnType<typeof useBrowserCardApproval>["sites"]["allow"];
  approvalId: string;
  approveSite: ReturnType<typeof useBrowserCardApproval>["approveSite"];
  name: ApprovalToolName;
  offered: ReturnType<typeof offeredApprovals>;
  waitingInput: WaitingInputView;
}) => {
  const t = useTranslations();
  const {
    handleAllowInConversation,
    handleAlwaysAllow,
    handleApprove,
    handleApproveForRun,
    handleDeny,
  } = useChatApproval();
  // A call is allowed only once the card shows what it sends.
  const notShownReason =
    waitingInput.type === "shown"
      ? null
      : t(NOT_SHOWN_REASON[waitingInput.type]);
  const blockReason = useApprovalBlockReason(name) ?? notShownReason;
  const conversation = offered.conversation !== null && (
    <Button
      key="conversation"
      disabled={blockReason !== null}
      disabledReason={blockReason}
      onClick={() => {
        if (offered.conversation === "run") {
          handleApproveForRun(approvalId);
        } else {
          handleAllowInConversation(approvalId, name);
        }
      }}
      size="xs"
      variant="outline"
    >
      {t("chat.approval.allowInConversation")}
    </Button>
  );
  return (
    <div className="border-border-subtle border-t px-3 py-2">
      <DecisionBar
        footer
        cancel={
          <Button
            onClick={() => {
              handleDeny(approvalId);
            }}
            size="xs"
            variant="ghost"
          >
            {t("chat.approval.deny")}
          </Button>
        }
        main={
          offered.once ? (
            <Button
              disabled={blockReason !== null}
              disabledReason={blockReason}
              onClick={containedEventHandler(() => {
                handleApprove(approvalId, name);
              })}
              size="xs"
            >
              {t("chat.approval.allowOnce")}
            </Button>
          ) : (
            conversation
          )
        }
        others={[
          offered.site !== null && (
            <AlwaysAllowSiteButton
              key="site"
              allow={allowSite}
              approve={() => {
                approveSite(approvalId, name);
              }}
              site={offered.site}
            />
          ),
          offered.once && conversation,
          offered.always && (
            <Button
              key="always"
              disabled={blockReason !== null}
              disabledReason={blockReason}
              onClick={() => {
                handleAlwaysAllow(approvalId, name);
              }}
              size="xs"
              variant="outline"
            >
              {t("chat.approval.alwaysAllow")}
            </Button>
          ),
        ]}
      />
    </div>
  );
};

/** What a call of stella's own asks for, read from its checked input. */
const ValidatedInputSummary = ({
  activeFileName,
  part,
}: {
  activeFileName: string | undefined;
  part: Exclude<ApprovalToolPart, { state: "input-streaming" }>;
}) => (
  <>
    {part.name === "update-entity-fields" && part.input !== undefined && (
      <UpdateSummary input={part.input} />
    )}
    {part.name === "suggest_changes" && part.input !== undefined && (
      <SuggestChangesSummary
        activeFileName={activeFileName}
        input={part.input}
      />
    )}
    {part.name === "create_matter_document" && part.input !== undefined && (
      <CreateWorkspaceDocumentSummary input={part.input} />
    )}
    {part.name === "search-all-past-chats" && part.input !== undefined && (
      <SearchAllPastChatsSummary
        isAwaitingDecision={part.state === "approval-requested"}
        query={part.input.query}
      />
    )}
  </>
);

const ToolApprovalSummary = ({
  activeFileName,
  askedId,
  browserSite,
  externalInput,
  isAwaitingDecision,
  part,
  scope,
  providerName,
  waitingInput,
}: {
  activeFileName: string | undefined;
  /** The id for what the card asks, which names it. */
  askedId: string;
  browserSite: string | null;
  externalInput: unknown;
  waitingInput: WaitingInputView;
  isAwaitingDecision: boolean;
  part: ApprovalToolPart;
  scope: ChatLocalRunApprovalScope | null;
  providerName: string;
}) => {
  if (part.state === "input-streaming") {
    return null;
  }

  const name = getApprovalToolName(part);
  const input = getApprovalPartInput(part);
  const memory =
    name === "remember" ? v.safeParse(rememberInputSchema, input) : null;
  if (memory?.success) {
    return (
      <div id={askedId}>
        <RememberSummary memory={memory.output} />
      </div>
    );
  }
  const proposedPlan = localRunProposedPlan({ name, input });
  // A run's approval of a tool that is not its agent's own: every argument
  // goes to the tool as given, so the card reads each whole. Nothing has
  // checked them against the tool's schema yet.
  const isRunToolCall =
    name === LOCAL_RUN_PERMISSIONS_TOOL ||
    (scope !== null && !isChatLocalRunToolName(name));
  // What such a call sends may be kept apart from what the conversation holds,
  // so its summary shows also where the conversation holds no arguments.
  const waitsForService =
    isAwaitingDecision && !isRunToolCall && isExternalMcpToolName(name);
  const showsSentInput = externalInput !== undefined || waitsForService;
  return (
    // Beside what a call sends, its question alone says what the card asks.
    <div id={showsSentInput ? undefined : askedId}>
      {proposedPlan !== null && <LocalRunPlanSummary plan={proposedPlan} />}
      {!isRunToolCall && (
        <ValidatedInputSummary activeFileName={activeFileName} part={part} />
      )}
      {part.name === "suggest_changes" &&
        part.state === "complete" &&
        part.output !== undefined &&
        isSuggestChangesApplyOutput(part.output) && (
          <SuggestChangesApplyResult output={part.output} />
        )}
      {name === BROWSER_CONTROL_TOOL_NAME && input !== undefined && (
        <BrowserControlInputSummary
          input={input}
          isAwaitingDecision={isAwaitingDecision}
          site={browserSite}
        />
      )}
      {showsSentInput && (
        <SentInputSummary
          askedId={askedId}
          input={externalInput}
          isAwaitingDecision={isAwaitingDecision}
          isRunToolCall={isRunToolCall}
          name={name}
          providerName={providerName}
          toolCallId={part.id}
          waitingInput={waitingInput}
        />
      )}
      {!isRunToolCall &&
        isRegistryWriteSummaryToolName(name) &&
        input !== undefined && (
          <RegistryWriteSummary input={input} toolName={name} />
        )}
      {isRunToolCall && externalInput === undefined && (
        <LocalRunInputSummary input={input} />
      )}
      <LocalRunToolSummary input={input} name={name} scope={scope} />
    </div>
  );
};

/**
 * What a coding agent on the member's computer asks to do, as its step row
 * names it (a command, file names, a web search's query, the key a browser
 * step presses on which element of which page), so the member approves the
 * step itself rather than a tool name. Nothing for any other tool.
 */
const LocalRunToolSummary = ({
  input,
  name,
  scope,
}: {
  input: unknown;
  name: string;
  scope: ChatLocalRunApprovalScope | null;
}) => {
  const localRunSubtitleText = useLocalRunSubtitleText();
  const subtitle = localRunSubtitleText(
    localRunApprovalSubtitle({ name, input, scope }),
  );
  if (subtitle === null || subtitle === "") {
    return null;
  }
  return (
    <div className="border-border-subtle border-t px-3 py-2">
      <p className="text-xs wrap-break-word whitespace-pre-wrap">{subtitle}</p>
    </div>
  );
};

/** The step a coding agent asks for more access in. */
const LOCAL_RUN_PERMISSIONS_TOOL =
  "request_permissions" satisfies ApprovalToolName;

/** Every argument of a call a coding agent asks about, uncut. */
const LocalRunInputSummary = ({ input }: { input: unknown }) => {
  const t = useTranslations();
  const mattersById = useMattersById();
  return (
    <div className="border-border-subtle border-t px-3 py-2 text-xs">
      <DetailsGrid variant="list">
        {getCompleteConnectorInputRows({
          emptyLabel: t("common.empty"),
          input,
          requestLabel: t("chat.toolCall.input"),
        }).map((row) => (
          <RegistryWriteSummaryRow
            key={row.key}
            label={row.label}
            matter={mattersById.get(row.value)}
            value={row.value}
          />
        ))}
      </DetailsGrid>
    </div>
  );
};

/** Says how many lines of a text its approval could not carry. */
const LinesNotShown = ({ count }: { count: number }) => {
  const t = useTranslations();
  return count === 0 ? null : (
    <p>{t("chat.localRun.approvalLinesNotShown", { count })}</p>
  );
};

/** What the action was given that its step does not show. */
const ApprovalFields = ({
  fields,
}: {
  fields: readonly ChatLocalRunApprovalValue[];
}) =>
  fields.length === 0 ? null : (
    <div className="border-border-subtle border-t text-xs">
      <ScrollArea axis="vertical" className="max-h-96">
        <div className="px-3 py-2">
          <DetailsGrid variant="list">
            {fields.map(({ hiddenLines, name, value }) => (
              <DetailsItem
                key={`${name}:${value}`}
                label={humanizeIdentifier(name)}
              >
                <WholeValue>{value}</WholeValue>
                <LinesNotShown count={hiddenLines} />
              </DetailsItem>
            ))}
          </DetailsGrid>
        </div>
      </ScrollArea>
    </div>
  );

const CHANGE_LABELS = {
  add: "chat.localRun.approvalChangeAdd",
  update: "chat.localRun.approvalChangeUpdate",
  delete: "common.deleteFile",
  move: "chat.localRun.approvalChangeMove",
} as const satisfies Record<ChatLocalRunApprovalChange["kind"], string>;

/** What the action does to each file: the first ones, then how many follow. */
const ApprovalChanges = ({
  changes,
}: {
  changes: readonly ChatLocalRunApprovalChange[];
}) => {
  const [extent, setExtent] = useState<"first" | "all">("first");
  const { shown, more } = localRunApprovalPathsView(changes, extent);
  return shown.length === 0 ? null : (
    <div className="border-border-subtle space-y-2 border-t px-3 py-2 text-xs">
      {/* One file may be changed twice in one action. */}
      {shown.map((change) => (
        <ApprovalChange
          change={change}
          key={`${change.path}:${change.content}`}
        />
      ))}
      <MoreFiles
        count={more}
        onOpen={() => {
          setExtent("all");
        }}
      />
    </div>
  );
};

/** One file and what happens to it; its contents open on request. */
const ApprovalChange = ({ change }: { change: ChatLocalRunApprovalChange }) => {
  const t = useTranslations();
  const [content, setContent] = useState<"closed" | "open">("closed");
  const { hiddenLines, kind, movedTo, path } = change;
  return (
    <div>
      <span className="text-muted-foreground block">
        {t(CHANGE_LABELS[kind])}
      </span>
      <BidiText
        as="span"
        className="wrap-anywhere whitespace-pre-wrap"
        direction="ltr"
      >
        {movedTo === null ? path : `${path} → ${movedTo}`}
      </BidiText>
      {content === "open" && (
        <ScrollArea axis="vertical" className="max-h-96">
          <pre
            className="py-1 font-mono wrap-anywhere whitespace-pre-wrap"
            dir="ltr"
          >
            {change.content}
          </pre>
        </ScrollArea>
      )}
      <LinesNotShown count={hiddenLines} />
      {content === "closed" && change.content !== "" && (
        <Button
          className="mt-1"
          onClick={() => {
            setContent("open");
          }}
          size="xs"
          type="button"
          variant="ghost"
        >
          {t("chat.localRun.approvalContentShow")}
        </Button>
      )}
    </div>
  );
};

/** Opens the files a list leaves out, and says how many they are. */
const MoreFiles = ({
  count,
  onOpen,
}: {
  count: number;
  onOpen: () => void;
}) => {
  const t = useTranslations();
  return count === 0 ? null : (
    <Button
      className="mt-1"
      onClick={onOpen}
      size="xs"
      type="button"
      variant="ghost"
    >
      {t("chat.localRun.approvalMorePaths", { count })}
    </Button>
  );
};

/** A value drawn as it is: its spaces and lines kept, a long one wrapped. */
const WholeValue = ({ children }: { children: string }) => (
  <span className="wrap-anywhere whitespace-pre-wrap">{children}</span>
);

/**
 * All an approval of a coding agent's action allows, whatever tool asks: its
 * whole command, what else it was given, every path it touches, and what else
 * the answer opens.
 */
const ApprovalScope = ({
  answers,
  scope,
  searchTools,
}: {
  searchTools?: readonly (string | null)[] | undefined;
  /** The answers the card's buttons send. */
  answers: readonly ChatLocalRunApprovalAnswer[];
  scope: ChatLocalRunApprovalScope;
}) => {
  const t = useTranslations();
  switch (scope.type) {
    case "unknown":
      return (
        <p className="border-border-subtle border-t px-3 py-2 text-xs">
          {t("chat.localRun.approvalScopeUnknown")}
        </p>
      );
    case "known": {
      const { changes, paths, values } = localRunApprovalListing(scope);
      return (
        <>
          {scope.command !== null &&
            isLocalRunCommandShortened(scope.command) && (
              <ApprovalCommand command={scope.command} />
            )}
          <ApprovalChanges changes={changes} />
          <ApprovalFields fields={values} />
          <ApprovalPaths paths={paths} />
          <ApprovalGrants
            searchTools={searchTools}
            grants={scope.grants.filter(({ by }) => answers.includes(by))}
          />
          {scope.lasting !== null &&
            answers.includes("approve_for_session") && (
              <ApprovalLasting option={scope.lasting.option} />
            )}
        </>
      );
    }
    default:
      scope satisfies never;
      return panic("Unknown approval scope");
  }
};

/** Says that the step's line cuts the command, and opens the whole of it. */
const ApprovalCommand = ({ command }: { command: string }) => {
  const t = useTranslations();
  const [extent, setExtent] = useState<"start" | "all">("start");
  return (
    <div className="border-border-subtle border-t text-xs">
      {extent === "all" ? (
        <ScrollArea axis="vertical" className="max-h-96">
          <pre
            aria-label={t("chat.localRun.approvalCommand")}
            className="px-3 py-2 font-mono wrap-anywhere whitespace-pre-wrap"
            dir="ltr"
          >
            {command}
          </pre>
        </ScrollArea>
      ) : (
        <div className="px-3 py-2">
          <p>{t("chat.localRun.approvalCommandShortened")}</p>
          <Button
            className="mt-1"
            onClick={() => {
              setExtent("all");
            }}
            size="xs"
            type="button"
            variant="ghost"
          >
            {t("chat.localRun.approvalCommandShow")}
          </Button>
        </div>
      )}
    </div>
  );
};

const GRANT_LABELS = {
  folder: "chat.localRun.approvalGrantFolder",
  tool: "chat.localRun.approvalGrantTool",
  rule: "chat.localRun.approvalGrantRule",
} as const satisfies Record<ChatLocalRunApprovalGrant["type"], string>;

const GRANTED_BY = {
  approve: "chat.localRun.approvalAlsoAllows",
  approve_for_session: "chat.localRun.approvalAlsoAllowsInConversation",
} as const satisfies Record<ChatLocalRunApprovalGrant["by"], string>;

/** Says that the agent decides what it remembers, and its name for it. */
const ApprovalLasting = ({ option }: { option: string | null }) => {
  const t = useTranslations();
  return (
    <div className="border-border-subtle border-t px-3 py-2 text-xs">
      <p>{t("chat.localRun.approvalAgentRemembers")}</p>
      {option !== null && (
        <p className="text-muted-foreground mt-1 wrap-anywhere">
          <BidiText as="span">{option}</BidiText>
        </p>
      )}
    </div>
  );
};

/** What an answer allows beyond the one action, under the answer giving it. */
const ApprovalGrants = ({
  grants,
  searchTools,
}: {
  searchTools: readonly (string | null)[] | undefined;
  grants: readonly ChatLocalRunApprovalGrant[];
}) => {
  const t = useTranslations();
  return CHAT_LOCAL_RUN_GRANTING_ANSWERS.map((by) => {
    const given = grants.filter((grant) => grant.by === by);
    return given.length === 0 ? null : (
      <div className="border-border-subtle border-t text-xs" key={by}>
        <ScrollArea axis="vertical" className="max-h-96">
          <div className="px-3 py-2">
            <p>{t(GRANTED_BY[by])}</p>
            <ul aria-label={t(GRANTED_BY[by])} className="mt-1 space-y-1">
              {given.map(({ type, name }) => (
                <li key={`${type}:${name}`}>
                  <span className="text-muted-foreground block">
                    {t(GRANT_LABELS[type])}
                  </span>
                  {type === "tool" && searchTools?.includes(name) ? (
                    t("catalogue.toolNames.webSearch")
                  ) : (
                    <BidiText
                      as="span"
                      className="wrap-anywhere whitespace-pre-wrap"
                      direction="ltr"
                    >
                      {name}
                    </BidiText>
                  )}
                </li>
              ))}
            </ul>
          </div>
        </ScrollArea>
      </div>
    );
  });
};

/**
 * Every file and folder an approval touches, whatever tool asks: the first
 * ones, then how many follow, which opens the rest. A long path wraps.
 */
const ApprovalPaths = ({ paths }: { paths: readonly string[] }) => {
  const t = useTranslations();
  const [extent, setExtent] = useState<"first" | "all">("first");
  const { shown, more } = localRunApprovalPathsView(paths, extent);
  if (shown.length === 0) {
    return null;
  }
  return (
    <div className="border-border-subtle border-t px-3 py-2 text-xs">
      <ul aria-label={t("chat.localRun.approvalPaths")} className="space-y-1">
        {shown.map((path) => (
          <li className="wrap-anywhere whitespace-pre-wrap" key={path}>
            <BidiText as="span" direction="ltr">
              {path}
            </BidiText>
          </li>
        ))}
      </ul>
      <MoreFiles
        count={more}
        onOpen={() => {
          setExtent("all");
        }}
      />
    </div>
  );
};

/**
 * The plan a coding agent proposes before it acts, read whole so the member
 * knows what approving it lets the agent do.
 */
const LocalRunPlanSummary = ({ plan }: { plan: string }) => (
  <div className="border-border-subtle border-t">
    <ScrollArea axis="vertical" className="max-h-96">
      <div className="px-3 py-2 text-sm">
        <MessageResponse mode="static">{plan}</MessageResponse>
      </div>
    </ScrollArea>
  </div>
);

type SummaryMatter = { color: string | null; id: string; name: string };

/**
 * The org's matters keyed by id, for turning a matter id in a write tool's
 * input into the matter itself. The navigation list is already in flight on
 * every chat surface (`chat-mention-providers`, the sidebar), so this is a
 * cache read rather than a fetch; a miss (matter deleted, or outside the
 * user's access) simply leaves the row's value as it came.
 */
const useMattersById = (): ReadonlyMap<string, SummaryMatter> => {
  const { activeOrganizationId } = useChatApproval();
  const user = useMaybeAuthenticatedUser();
  const dataQuery = useQuery({
    ...workspacesNavigationOptions({
      organizationId: activeOrganizationId,
      userId: user?.id ?? SIGNED_OUT_QUERY_OWNER,
    }),
    enabled: user !== null,
  });
  const dataView = queryView(dataQuery);
  useQueryViewError(dataView, "useMattersById:query");
  const data = dataView.type === "items" ? dataView.items : undefined;
  const byId = new Map<string, SummaryMatter>();
  if (!data) {
    return byId;
  }
  for (const workspace of data.workspaces) {
    byId.set(workspace.id, {
      color: workspace.color,
      id: workspace.id,
      name: workspace.name,
    });
  }
  return byId;
};

/**
 * The mark an annotation edit or delete names, read from whichever reader has
 * it loaded, so the approver sees the words rather than an id. The chat that
 * runs these tools is bound to that reader, so a miss (the reader closed, or a
 * guest's marks, which live outside the query cache) is rare and falls back to
 * the generic summary. Subscribed to the cache so a reader list that arrives
 * after the card renders still fills it in.
 */
const useCachedReaderAnnotationMark = (
  annotationId: string | null,
): ReaderAnnotationMark | null => {
  const queryClient = useQueryClient();
  const rows = useSyncExternalStore(
    (onStoreChange) =>
      annotationId === null
        ? () => undefined
        : subscribeQueryCacheKey({
            queryClient,
            queryKey: readerAnnotationKeys.all,
            onStoreChange,
          }),
    () =>
      annotationId === null
        ? undefined
        : findCachedReaderAnnotationRows({
            annotationId,
            cachedLists: queryClient
              .getQueriesData({ queryKey: readerAnnotationKeys.all })
              .map(([, data]) => data),
          }),
  );
  if (annotationId === null || rows === undefined) {
    return null;
  }
  return findReaderAnnotationMark({ annotationId, rows });
};

const useCanGrantExternalMcpTool = ({
  activeOrganizationId,
  name,
}: {
  activeOrganizationId: string | null | undefined;
  name: ApprovalToolName;
}): boolean => {
  const user = useMaybeAuthenticatedUser();
  const userId = user?.id ?? null;
  const isExternal = isExternalMcpToolName(name);
  const connectionsQuery = useQuery({
    ...mcpConnectionsOptions(
      activeOrganizationId ?? SIGNED_OUT_QUERY_OWNER,
      userId ?? SIGNED_OUT_QUERY_OWNER,
    ),
    enabled:
      isExternal &&
      activeOrganizationId !== null &&
      activeOrganizationId !== undefined &&
      userId !== null,
  });
  const view = queryView(connectionsQuery);
  return canGrantExternalMcpTool({
    connections: view.type === "items" ? view.items.connections : undefined,
    toolName: name,
  });
};

const getToolApprovalState = ({
  blockedApprovalTools,
  canGrantExternalMcp,
  defaultLabel,
  name,
  isTurnActive,
  part,
  responded,
}: {
  blockedApprovalTools: ReturnType<
    typeof useChatApproval
  >["blockedApprovalTools"];
  canGrantExternalMcp: boolean;
  defaultLabel: string;
  name: ApprovalToolName;
  part: ApprovalToolPart;
  responded: boolean;
  isTurnActive: boolean;
}) => {
  const isApprovalRequested = part.state === "approval-requested";
  const isApprovalResponded = part.state === "approval-responded";
  // The server-executed `suggest_changes` variant reports a missing author
  // name as a structured outcome rather than a thrown error; the card shows
  // it as a decline with an inline remedy.
  const isStructuredEditFailure =
    part.name === "suggest_changes" &&
    part.state === "complete" &&
    part.output !== undefined &&
    isSuggestChangesApplyOutput(part.output) &&
    !part.output.success;
  // A declined call is stored settled as an error; it is still a decline.
  const isDenied = isStructuredEditFailure || isDeclinedChatToolCall(part);
  const isApproved =
    part.state === "complete" && part.output !== undefined && !isDenied;
  const isBlocked = blockedApprovalTools?.has(name) ?? false;
  const isExternalMcpApproval = isExternalMcpToolName(name);
  // A valid browser command renders its own structured summary; one that
  // fails the schema falls back to the generic rows so the user still sees
  // what the model sent.
  const showsExternalInput =
    (name !== BROWSER_CONTROL_TOOL_NAME ||
      parseBrowserControlCommand(getApprovalPartInput(part)) === null) &&
    (isExternalMcpApproval || isExternalInputChatToolName(name));
  // High-impact writes may only be approved once or denied: no persistent
  // grant can auto-approve a later call.
  const isApprovalOnce = isApprovalOnceChatToolName(name);
  const canAllowInConversation =
    !requiresPerCallChatApproval(name) &&
    !isApprovalOnce &&
    !isNonPersistentGrantChatToolName(name) &&
    (!isExternalMcpApproval || canGrantExternalMcp);
  const externalMcpProviderName = getExternalMcpProviderName(name);

  return {
    canAllowInConversation,
    canAlwaysAllow: canAllowInConversation,
    externalInput:
      showsExternalInput && part.state !== "input-streaming"
        ? getApprovalPartInput(part)
        : undefined,
    externalMcpProviderName,
    isApprovalRequested,
    isApprovalResponded,
    isApproved,
    isBlocked,
    isDenied,
    // Approved, then the tool threw (or its stream died): neither allowed
    // nor denied, so the card says so instead of showing no status.
    isFailed: part.state === "error" && !isDenied,
    isExternalMcpApproval,
    // Working only while the turn runs: a denied call runs nothing, and an
    // answer inside a batch waits, idle, for the rest of the batch.
    isProcessing:
      isTurnActive &&
      !isDenied &&
      (isApprovalResponded || (responded && isApprovalRequested)),
    isStructuredEditFailure,
    label: externalMcpProviderName ?? defaultLabel,
    showsExternalInput,
  };
};

/**
 * One approval-summary row. A value that is a matter id renders as the matter:
 * its name beside the layers glyph in the matter's own colour, the same way it
 * reads everywhere else in the app. The id itself is what the user least needs
 * to see when deciding whether to allow a write.
 */
const RegistryWriteSummaryRow = ({
  label,
  matter,
  value,
}: {
  label: string;
  matter: SummaryMatter | undefined;
  value: string;
}) => (
  <DetailsItem label={matter ? stripIdSuffix(label) : label}>
    {matter ? (
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <MatterIcon className="size-3.5 shrink-0" matter={matter} />
        <TruncatedText>{matter.name}</TruncatedText>
      </span>
    ) : (
      <WholeValue>{value}</WholeValue>
    )}
  </DetailsItem>
);

/** "Matter id" -> "Matter": the id is no longer what the row shows. A single
 *  space suffices because `humanizeIdentifier` has already collapsed runs. */
const stripIdSuffix = (label: string): string =>
  label.replace(/ id$/iu, "") || label;

const RegistryWriteSummary = ({
  input,
  toolName,
}: {
  input: unknown;
  toolName: string;
}) => {
  const t = useTranslations();
  const mattersById = useMattersById();
  const readerAnnotationMark = useCachedReaderAnnotationMark(
    getReaderAnnotationEditTargetId({ input, toolName }),
  );
  const rows = buildRegistryWriteSummaryRows({
    documentLabel: t("common.document"),
    emptyLabel: t("common.empty"),
    input,
    readerAnnotation:
      readerAnnotationMark === null
        ? null
        : {
            labels: {
              commentText: t("legalReader.annotations.commentText"),
              passage: {
                comment: t("legalReader.annotations.commentedPassage"),
                highlight: t("legalReader.annotations.highlightedPassage"),
              },
            },
            mark: readerAnnotationMark,
          },
    toolName,
    uploadPlaceholder: t("chat.approval.uploadedDocumentPlaceholder"),
  });

  if (rows.length === 0) {
    return null;
  }

  return (
    <div className="border-border-subtle border-t px-3 py-2">
      <DetailsGrid variant="list">
        {rows.map((row) => (
          <RegistryWriteSummaryRow
            key={row.key}
            label={row.label}
            matter={mattersById.get(row.value)}
            value={row.value}
          />
        ))}
      </DetailsGrid>
    </div>
  );
};

/** What is saved, for whom, and the text of the memory it takes away. */
const RememberSummary = ({
  memory: { content, kind, replaces, scope },
}: {
  memory: v.InferOutput<typeof rememberInputSchema>;
}) => {
  const t = useTranslations();
  return (
    <div className="border-border-subtle border-t px-3 py-2">
      <DetailsGrid variant="list">
        <DetailsItem label={t("memory.pageTitle")}>
          <WholeValue>{content}</WholeValue>
        </DetailsItem>
        <DetailsItem label={t("common.kind")}>
          {t(MEMORY_KIND_KEYS[kind])}
        </DetailsItem>
        <MemoryPlace scope={scope} />
        {replaces !== undefined && <ReplacedMemory memoryId={replaces} />}
      </DetailsGrid>
    </div>
  );
};

/** Where the memory is kept: with the member alone, or in the chat's matter. */
const MemoryPlace = ({
  scope,
}: Pick<v.InferOutput<typeof rememberInputSchema>, "scope">) => {
  const t = useTranslations();
  const { threadRef } = useChatApproval();
  const mattersById = useMattersById();
  const label = t("chat.approval.memory.savedIn");
  if (scope === "user") {
    return (
      <DetailsItem label={label}>
        {t("chat.approval.memory.onlyYou")}
      </DetailsItem>
    );
  }
  if (threadRef.scope === "global") {
    return (
      <DetailsItem label={label}>
        {t("chat.approval.memory.noMatter")}
      </DetailsItem>
    );
  }
  return (
    <RegistryWriteSummaryRow
      label={label}
      matter={mattersById.get(threadRef.workspaceId)}
      value={t("common.matter")}
    />
  );
};

/** Its text, or its id until that is read or where the member cannot read it. */
const ReplacedMemory = ({ memoryId }: { memoryId: string }) => {
  const t = useTranslations();
  const user = useMaybeAuthenticatedUser();
  const query = useQuery({
    ...memoryAttributionOptions(user?.id ?? SIGNED_OUT_QUERY_OWNER, memoryId),
    enabled: user !== null,
  });
  const view = queryView(query);
  return (
    <DetailsItem label={t("chat.approval.memory.replaces")}>
      <WholeValue>
        {view.type === "items" ? view.items.content : memoryId}
      </WholeValue>
    </DetailsItem>
  );
};

/** Until approved, only chats about this chat's matters were searched. */
const SearchAllPastChatsSummary = ({
  isAwaitingDecision,
  query,
}: {
  isAwaitingDecision: boolean;
  query: string;
}) => {
  const t = useTranslations();
  return (
    <div className="border-border-subtle space-y-1 border-t px-3 py-2">
      {isAwaitingDecision && (
        <>
          <p className="text-sm font-medium">
            {t("chat.approval.searchAllPastChatsQuestion")}
          </p>
          <p className="text-muted-foreground text-xs">
            {t("chat.approval.searchAllPastChatsDescription")}
          </p>
        </>
      )}
      <p className="text-xs wrap-break-word">{query}</p>
    </div>
  );
};

type KeptInput = Extract<ChatWaitingCallInput, { type: "kept" }>;

type WaitingInputView =
  | { type: "loading" }
  | { type: "failed"; retry: () => Promise<unknown> }
  /** `kept` is what the call will send where that is not what the
   *  conversation shows. */
  | { type: "shown"; kept: KeptInput | null };

const NOT_SHOWN_REASON = {
  failed: "common.somethingWentWrong",
  loading: "common.loading",
} as const satisfies Record<
  Exclude<WaitingInputView["type"], "shown">,
  TranslationKey
>;

/** What a call to a connected service that waits for the member will send. */
const useWaitingCallInput = ({
  approvalId,
  asked,
  providerName,
  toolCallId,
}: {
  approvalId: string | null;
  asked: ToolApprovalCardProps["asked"];
  providerName: string | null;
  toolCallId: string;
}): WaitingInputView => {
  const { activeOrganizationId, threadRef } = useChatApproval();
  const user = useMaybeAuthenticatedUser();
  const reads =
    approvalId !== null &&
    asked === null &&
    providerName !== null &&
    user !== null;
  const view = queryView(
    useQuery({
      ...waitingCallInputOptions({
        activeOrganizationId,
        threadId: toSafeId<"chatThread">(threadRef.threadId),
        toolCallId,
        userId: user?.id ?? SIGNED_OUT_QUERY_OWNER,
      }),
      enabled: reads,
    }),
  );
  if (!reads) {
    return { type: "shown", kept: null };
  }
  switch (view.type) {
    case "pending":
      return { type: "loading" };
    case "error":
      return { type: "failed", retry: view.retry };
    case "empty":
      return { type: "shown", kept: null };
    case "items":
      return {
        type: "shown",
        kept: view.items.type === "kept" ? view.items : null,
      };
    default:
      view satisfies never;
      return panic("Unhandled query view status");
  }
};

/** Mounted beside the arguments kept for a call: its answer then says that
 *  its member saw them. */
const KeptInputShown = ({ toolCallId }: { toolCallId: string }) => {
  const { threadRef } = useChatApproval();
  useMountEffect(() => {
    recordShownCallInput(threadRef.threadId, toolCallId);
  });
  return null;
};

const WaitingInputNotice = ({
  askedId,
  view,
}: {
  askedId: string;
  view: Exclude<WaitingInputView, { type: "shown" }>;
}) => {
  const t = useTranslations();
  return (
    <div className="border-border-subtle flex items-center gap-2 border-t px-3 py-2 text-xs">
      {view.type === "loading" ? (
        <Loader id={askedId} label={t("common.loading")} size="sm" />
      ) : (
        <>
          <span className="text-destructive" id={askedId} role="alert">
            {t("common.somethingWentWrong")}
          </span>
          <Button
            onClick={() =>
              detached(view.retry(), "tool-approval-card.retry-waiting-input")
            }
            size="xs"
            variant="ghost"
          >
            {t("common.retry")}
          </Button>
        </>
      )}
    </div>
  );
};

/** What a call sends: the arguments kept for it, all of them, or else
 *  `input`. */
const SentInputSummary = ({
  input,
  toolCallId,
  waitingInput,
  ...call
}: {
  askedId: string;
  input: unknown;
  isAwaitingDecision: boolean;
  isRunToolCall: boolean;
  name: ApprovalToolName;
  providerName: string;
  toolCallId: string;
  waitingInput: WaitingInputView;
}) => {
  if (waitingInput.type !== "shown") {
    return <WaitingInputNotice askedId={call.askedId} view={waitingInput} />;
  }
  const { kept } = waitingInput;
  if (kept === null) {
    return <ExternalMcpInputSummary {...call} input={input} />;
  }
  return (
    <>
      <KeptInputShown key={toolCallId} toolCallId={toolCallId} />
      <ExternalMcpInputSummary
        {...call}
        input={kept.input}
        placeholders={kept.placeholders}
      />
    </>
  );
};

const ExternalMcpInputSummary = ({
  askedId,
  input,
  isAwaitingDecision,
  isRunToolCall,
  name,
  placeholders = "none",
  providerName,
}: {
  askedId: string;
  input: unknown;
  isAwaitingDecision: boolean;
  /** A run sends every argument to the tool as given, whatever its name. */
  isRunToolCall: boolean;
  name: ApprovalToolName;
  /** Whether some stand in the input for details of someone else. */
  placeholders?: KeptInput["placeholders"];
  providerName: string;
}) => {
  const t = useTranslations();
  /** The connector's own name for the tool; `null` for a tool of stella's. */
  const toolName = getExternalMcpTool(name);
  const rowOptions = {
    emptyLabel: t("common.empty"),
    input,
    requestLabel: t("chat.toolCall.input"),
  };
  const rows = isRunToolCall
    ? getCompleteConnectorInputRows(rowOptions)
    : getApprovalInputRows({ ...rowOptions, toolName: name });

  return (
    <div className="border-border-subtle space-y-2 border-t px-3 py-2">
      {isAwaitingDecision && (
        <div id={askedId}>
          <p className="text-sm font-medium">
            {toolName === null
              ? t("chat.approval.externalMcpQuestion", {
                  provider: providerName,
                })
              : t("chat.approval.externalMcpToolQuestion", {
                  provider: providerName,
                  tool: toolName,
                })}
          </p>
          <p className="text-muted-foreground mt-0.5 text-xs">
            {placeholders === "some"
              ? t("chat.approval.externalMcpPlaceholders", {
                  placeholder: "[PERSON_1]",
                })
              : t("chat.approval.externalMcpDescription")}
          </p>
        </div>
      )}
      <div className="text-xs">
        <Collapsible>
          <CollapsibleTrigger render={<Button variant="plain" />}>
            <span className="text-muted-foreground hover:text-foreground">
              {t("common.showDetails")}
            </span>
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <div className="bg-background/60 mt-2 rounded-md border p-2">
              <DetailsGrid variant="list">
                {rows.map((row) => (
                  <DetailsItem key={row.key} label={row.label}>
                    <WholeValue>{row.value}</WholeValue>
                  </DetailsItem>
                ))}
              </DetailsGrid>
            </div>
          </CollapsiblePanel>
        </Collapsible>
      </div>
    </div>
  );
};

const browserActionTranslationKey = (command: BrowserControlCommand) => {
  switch (command.action) {
    case BROWSER_CONTROL_ACTION.click:
      return "chat.approval.browser.actions.click";
    case BROWSER_CONTROL_ACTION.fill:
      return "chat.approval.browser.actions.fill";
    case BROWSER_CONTROL_ACTION.goBack:
      return "common.goBack";
    case BROWSER_CONTROL_ACTION.open:
      return command.newTab === true
        ? "chat.approval.browser.actions.openNewTab"
        : "chat.approval.browser.actions.open";
    case BROWSER_CONTROL_ACTION.pressKey:
      return "chat.approval.browser.actions.pressKey";
    case BROWSER_CONTROL_ACTION.select:
      return "chat.approval.browser.actions.select";
    case BROWSER_CONTROL_ACTION.snapshot:
      return command.cursor === undefined
        ? "chat.approval.browser.actions.snapshot"
        : "chat.approval.browser.actions.snapshotContinue";
    case BROWSER_CONTROL_ACTION.find:
      return command.search.type === BROWSER_FIND_TYPE.headings
        ? "chat.approval.browser.actions.findHeadings"
        : "chat.approval.browser.actions.find";
    case BROWSER_CONTROL_ACTION.switchTab:
      return "chat.approval.browser.actions.switchTab";
    default:
      command satisfies never;
      return panic("Unhandled browser-control action");
  }
};

const BrowserControlInputSummary = ({
  input,
  isAwaitingDecision,
  site,
}: {
  input: unknown;
  isAwaitingDecision: boolean;
  /** The website the question names, by origin. */
  site: string | null;
}) => {
  const t = useTranslations();
  const command = parseBrowserControlCommand(input);
  if (!command) {
    return null;
  }

  const labelForDetail = ({ type: detailType }: BrowserApprovalDetail) => {
    switch (detailType) {
      case "context":
        return t("chat.approval.browser.within");
      case "key":
        return t("common.key");
      case "link":
        return t("search.kinds.link");
      case "target":
        return t("common.target");
      case "value":
        return t("common.value");
      case "website":
        return t("common.website");
      default:
        detailType satisfies never;
        return panic("Unhandled browser approval detail");
    }
  };
  const details = getBrowserApprovalDetails(command);
  // A step on a page names no address of its own; while it asks, the card
  // names the website of the page it was written for, the one "always
  // allow" covers.
  const pageSite =
    isAwaitingDecision &&
    site !== null &&
    !details.some(({ type }) => type === "website")
      ? [{ label: t("common.website"), value: browserSiteGrantHost(site) }]
      : [];
  const rows = [
    {
      label: t("common.action"),
      value: t(browserActionTranslationKey(command)),
    },
    ...details.map((detail) => ({
      label: labelForDetail(detail),
      value: detail.value,
    })),
    ...pageSite,
  ];

  return (
    <div className="border-border-subtle space-y-2 border-t px-3 py-2">
      {isAwaitingDecision && (
        <div>
          <p className="text-sm font-medium">
            {t("chat.approval.browser.question")}
          </p>
          <p className="text-muted-foreground mt-0.5 text-xs">
            {t("chat.approval.browser.description")}{" "}
            {/* The browser receives the values below as they are, whatever
                the send mode: anonymized mode covers only what the model
                sees. Stated on every pending card, since the mode can change
                while it waits. */}
            <strong className="text-foreground font-medium">
              {t("chat.approval.browser.realValues")}
            </strong>
          </p>
        </div>
      )}
      <div className="bg-background/60 rounded-md border p-2">
        <DetailsGrid variant="list">
          {rows.map((row) => (
            <DetailsItem key={row.label} label={row.label}>
              <span dir="auto">{row.value}</span>
            </DetailsItem>
          ))}
        </DetailsGrid>
      </div>
    </div>
  );
};

const getExternalMcpProviderName = (
  toolName: ApprovalToolName,
): string | null => {
  const connectorSlug = getExternalMcpConnectorSlug(toolName);
  return connectorSlug ? humanizeIdentifier(connectorSlug) : null;
};

const getExternalMcpConnectorSlug = (
  toolName: ApprovalToolName,
): string | null => {
  if (!isExternalMcpToolName(toolName)) {
    return null;
  }

  const [, connectorSlug] = toolName.split("__");
  return connectorSlug ?? null;
};

/** The connector's own name for its tool, as the call names it. */
const getExternalMcpTool = (toolName: ApprovalToolName): string | null =>
  isExternalMcpToolName(toolName)
    ? toolName.split("__").slice(2).join("__") || null
    : null;

const TOOL_ICON_COMPONENTS = {
  browser: BrowserControlIcon,
  edit: PencilIcon,
  memory: BrainIcon,
  web: GlobeIcon,
} as const satisfies Record<ChatToolIcon, unknown>;

const ToolApprovalLeadingIcon = ({
  iconHref,
  toolName,
}: {
  iconHref?: string | undefined;
  toolName?: ApprovalToolName | undefined;
}) => {
  const proxiedIconSrc = useProxiedIconSrc(iconHref);
  if (proxiedIconSrc) {
    return (
      <span className="bg-background flex size-4 shrink-0 items-center justify-center rounded-sm border">
        <img
          alt=""
          className="size-3 rounded-xs object-contain"
          height={12}
          src={proxiedIconSrc}
          width={12}
        />
      </span>
    );
  }

  const Icon = TOOL_ICON_COMPONENTS[getChatToolIcon(toolName ?? "")];
  return <Icon className="text-muted-foreground size-4 shrink-0" />;
};

const webSearchCard = ({
  approvalId,
  waiting,
  asked,
  askedId,
  titleId,
  name,
  unconfirmedSearch,
  onUnconfirmed,
  offered,
}: {
  approvalId: string | null;
  waiting: boolean;
  asked: ToolApprovalCardProps["asked"];
  askedId: string;
  titleId: string;
  name: ApprovalToolName;
  unconfirmedSearch: string | null;
  onUnconfirmed: (id: string) => void;
  offered: ReturnType<typeof offeredApprovals>;
}) => {
  if (
    approvalId &&
    waiting &&
    asked &&
    name === CHAT_LOCAL_RUN_TOOL_NAMES.webSearch
  ) {
    const call = parseChatLocalRunToolCall(name, asked.input);
    if (call?.name === CHAT_LOCAL_RUN_TOOL_NAMES.webSearch) {
      const permissionSaved = unconfirmedSearch === approvalId;
      const permission = permissionSaved
        ? null
        : (asked.standingPermission ?? null);
      const forRun =
        offered.conversation === "run" && (!permissionSaved || !offered.once);
      const scope =
        permission === null ? asked.scope : searchScopeForCard(asked);
      return (
        <ApprovalCardFrame
          asksForDecision
          awaits={approvalId}
          labelledBy={`${titleId} ${askedId}`}
        >
          <WebSearchApproval
            key={`web-search:${approvalId}`}
            id={approvalId}
            askedId={askedId}
            titleId={titleId}
            name={name}
            query={call.input.query}
            permission={permission}
            permissionSaved={permissionSaved}
            onUnconfirmed={onUnconfirmed}
            once={offered.once}
            forRun={forRun}
            reason={asked.reason}
          >
            <ApprovalScope
              scope={scope}
              searchTools={searchToolNames(asked)}
              answers={answersSentTo(
                forRun ? offered : { ...offered, conversation: null },
              )}
            />
          </WebSearchApproval>
        </ApprovalCardFrame>
      );
    }
  }

  return null;
};

const searchToolNames = (ask: ChatLocalRunApprovalAsk) => {
  if (
    ask.toolNamedBy !== "harness" ||
    ask.toolName !== CHAT_LOCAL_RUN_TOOL_NAMES.webSearch
  ) {
    return undefined;
  }
  return ask.standingPermission
    ? [WEB_SEARCH_TOOL_BY_HARNESS[ask.standingPermission.harness]]
    : Object.values(WEB_SEARCH_TOOL_BY_HARNESS);
};

/** The standing sentence already names the harness's own bare search.
 * A rule, a different spelling or an unattributed tool remains explicit. */
const searchScopeForCard = ({
  scope,
  toolName,
  toolNamedBy,
  standingPermission,
}: ChatLocalRunApprovalAsk): ChatLocalRunApprovalScope => {
  if (
    scope.type !== "known" ||
    !standingPermission ||
    toolName !== CHAT_LOCAL_RUN_TOOL_NAMES.webSearch ||
    toolNamedBy !== "harness"
  ) {
    return scope;
  }
  const search = WEB_SEARCH_TOOL_BY_HARNESS[standingPermission.harness];
  return {
    ...scope,
    grants: scope.grants.filter(
      (g) =>
        g.by !== "approve_for_session" ||
        g.type !== "tool" ||
        g.name !== search,
    ),
  };
};
