import type {
  AnchorHTMLAttributes,
  ComponentProps,
  KeyboardEvent,
  ReactNode,
} from "react";
import { useId, useState } from "react";

import { panic } from "better-result";
import { Streamdown } from "streamdown";
import type { Pluggable } from "unified";
import { useTranslations } from "use-intl";

import { toolReturnOf } from "@stll/api-contract/chat-approved-call";
import {
  ASK_USER_SELECTION,
  type AskUserAnswer,
  askUserAnswersByQuestion,
  askUserAnswerValues,
  type AskUserPick,
  type AskUserQuestion,
  askUserReplyOf,
  askUserSelectionOf,
} from "@stll/api-contract/chat-ask-user";
import {
  answersInOwnWords,
  askUserAnswerOf,
  type AskUserDraft,
  askUserDraftOf,
  askUserDraftsFromOutput,
  askUserOptionsOf,
  askUserOutputOf,
  initialAskUserDrafts,
  pickAllAskUserOptions,
  pickAskUserOption,
  unsentAskUserWords,
} from "@stll/api-contract/chat-ask-user-draft";
import { rehypeChatLinks } from "@stll/chat/link-markdown";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { DecisionBar } from "@stll/ui/decision-bar";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { Form } from "@stll/ui/form";
import { CheckIcon, HelpCircleIcon, PencilIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { Loader } from "@stll/ui/loader";
import { Step, Steps } from "@stll/ui/steps";
import { Textarea } from "@stll/ui/textarea";
import { contentDir } from "@stll/ui/use-content-dir";
import { cn } from "@stll/ui/utils";

import { messageComponents } from "@/components/ai-elements/message-response-components";
import { AnonymizedSpan } from "@/components/chat/anonymized-span";
import {
  ASK_USER_OPTION_LAYOUT,
  askUserOptionLayout,
} from "@/components/chat/ask-user-card.logic";
import type {
  AskUserInput,
  AskUserOutput,
  ChatAnonRestoration,
  RegisteredChatUIToolCallPart,
} from "@/components/chat/chat-ui-tools-types";
import { rehypeAnonSpans } from "@/components/chat/rehype-anon-spans";
import { answerBaseRehypePlugins } from "@/components/chat/rehype-scope-answer-ids";
import { StreamdownMentionLink } from "@/components/chat/streamdown-mention-link";
import { useKeepUnsentWords } from "@/components/chat/use-keep-unsent-words";
import {
  type ChatAnswerDelivery,
  type ChatQuestionAnswer,
  isAnswerOnItsWay,
} from "@/features/chat/chat-question-answers";
import {
  askUserCardDrafts,
  type QuestionPicks,
} from "@/features/chat/chat-question-drafts";
import { awaitsReader } from "@/hooks/chat-question-focus";
import {
  useFormattingLocale,
  useStepsMarkerStyle,
} from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";

type AskUserPart = Extract<RegisteredChatUIToolCallPart, { name: "ask-user" }>;

type AskUserCardProps = {
  initialDrafts?: QuestionPicks | undefined;
  part: AskUserPart;
  /**
   * Whether the conversation still waits on this card. False once a later
   * user message superseded the turn: the server stores the call as an error
   * without its questions when it accepts that message, so an unanswered card
   * shows only its heading, live as after a reload, and offers no form.
   */
  isAwaitingUser: boolean;
  /** Where the member's answers are; see `ChatRuntimeSnapshot`. */
  answer: ChatQuestionAnswer | undefined;
  /** Resolves with whether the answers went out. */
  onSubmit: (
    toolCallId: string,
    output: AskUserOutput,
  ) => Promise<ChatAnswerDelivery>;
  /**
   * Takes the user's own words when the card closes without sending them: a
   * later message withdrew it, the turn ended, it was answered elsewhere, or
   * the page left the thread.
   */
  onUnsentWords: (words: string) => void;
  /**
   * Optional re-run callback. When provided, an answered card
   * exposes an "Edit answers" affordance: the user can change
   * their answers and resubmit, which truncates the transcript
   * down to this ask-user call and replays the model from here.
   * `discardsDownstream` flips the submit button label to a
   * warning copy when the edit will drop replies that came after
   * this ask-user turn.
   */
  onEditAndRerun?:
    | ((
        toolCallId: string,
        output: AskUserOutput,
      ) => Promise<ChatAnswerDelivery>)
    | undefined;
  /**
   * Reports the card's local edit-mode lifecycle to the parent so it can
   * treat a reopened-for-editing card like a live clarification (e.g. hide
   * competing follow-up suggestions). Reports `false` on unmount.
   */
  onEditingChange?:
    ((toolCallId: string, isEditing: boolean) => void) | undefined;
  discardsDownstream?: boolean | undefined;
  workspaceId?: string | undefined;
  /**
   * Placeholder → original pairs from the assistant message's
   * metadata sidecar. Used to paint green
   * pills around restored names inside the question text and
   * option labels — same audit cue the markdown text body shows.
   */
  restorationPairs?: readonly ChatAnonRestoration[] | undefined;
};

const REGEX_SPECIALS = /[\\^$.*+?()[\]{}|]/gu;
const escapeRegex = (value: string) => value.replaceAll(REGEX_SPECIALS, "\\$&");

const EMPTY_RESTORATION_PAIRS: readonly ChatAnonRestoration[] = Object.freeze(
  [],
);

const createAnalysisAnchor =
  (workspaceId: string | undefined) =>
  (props: AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <StreamdownMentionLink {...props} interactive workspaceId={workspaceId} />
  );

const renderAnalysisAnonymizedSpan = (
  props: ComponentProps<"button"> & { ph?: string },
) => <AnonymizedSpan {...props} />;

/**
 * Walk a plain string and wrap every `original` substring in an
 * `<AnonymizedSpan>`. Used for the ask-user question + option
 * labels — the rehype plugin handles the markdown `analysis` body
 * but the questions/options are rendered as plain text nodes, so
 * they need their own pass.
 *
 * `interactive` propagates to `<AnonymizedSpan>`: pass `false`
 * when the call site is already inside another interactive
 * element (option `<button>`) to avoid invalid nested-button
 * markup; the pill renders as a styled `<span>` without tooltip.
 */
const renderAnonPills = (
  text: string,
  pairs: readonly ChatAnonRestoration[],
  options: { interactive?: boolean } = {},
): ReactNode => {
  if (pairs.length === 0 || text.length === 0) {
    return text;
  }
  const sorted = pairs.toSorted(
    (a, b) => b.original.length - a.original.length,
  );
  const lookup = new Map(
    sorted.map((pair) => [pair.original, pair.placeholder]),
  );
  const pattern = new RegExp(
    sorted.map((pair) => escapeRegex(pair.original)).join("|"),
    "gu",
  );
  const nodes: ReactNode[] = [];
  let lastEnd = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastEnd) {
      nodes.push(text.slice(lastEnd, match.index));
    }
    const original = match[0];
    nodes.push(
      <AnonymizedSpan
        interactive={options.interactive ?? true}
        key={`${match.index}-${original}`}
        ph={lookup.get(original)}
      >
        {original}
      </AnonymizedSpan>,
    );
    lastEnd = match.index + original.length;
  }
  if (lastEnd < text.length) {
    nodes.push(text.slice(lastEnd));
  }
  return nodes.length === 1 && typeof nodes[0] === "string" ? nodes[0] : nodes;
};

const submitOnEnter = (event: KeyboardEvent<HTMLElement>) => {
  if (event.key !== "Enter") {
    return;
  }
  event.preventDefault();
  event.currentTarget.closest("form")?.requestSubmit();
};

type AskUserOptionsProps = {
  question: AskUserQuestion;
  draft: AskUserDraft;
  onChange: (next: (draft: AskUserDraft) => AskUserDraft) => void;
  pairs: readonly ChatAnonRestoration[];
};

/**
 * A question's options: chips, or one checkbox row per option when a
 * multiple-choice question has many or long ones. On a multiple-choice
 * question Space ticks the focused option and Enter sends the card.
 */
const AskUserOptions = ({
  question,
  draft,
  onChange,
  pairs,
}: AskUserOptionsProps) => {
  const t = useTranslations();
  const options = askUserOptionsOf(question);
  const isMultiple =
    askUserSelectionOf(question) === ASK_USER_SELECTION.multiple;
  const pick = (option: string) =>
    onChange((current) => pickAskUserOption(question, current, option));
  const writeOwn = (
    <Button
      onClick={() => onChange((current) => ({ ...current, ownWords: true }))}
      size="xs"
      variant="outline"
    >
      <PencilIcon className="size-2.5" />
      {t("chat.askUser.custom")}
    </Button>
  );
  const layout = askUserOptionLayout(question);
  return (
    <>
      {isMultiple && (
        <div className="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
          <span>{t("chat.localRunQuestion.chooseSeveral")}</span>
          <span aria-live="polite" className="tabular-nums">
            {t("common.selectedCount", { count: draft.picked.length })}
          </span>
          <Button
            disabled={draft.picked.length === options.length}
            disabledReason={t("chat.askUser.allOptionsSelected")}
            onClick={() =>
              onChange((current) => pickAllAskUserOptions(question, current))
            }
            size="xs"
            variant="ghost"
          >
            {t("common.selectAll")}
          </Button>
          <Button
            disabled={draft.picked.length === 0}
            disabledReason={t("chat.askUser.noOptionsSelected")}
            onClick={() => onChange((current) => ({ ...current, picked: [] }))}
            size="xs"
            variant="ghost"
          >
            {t("common.clearSelection")}
          </Button>
        </div>
      )}
      {(() => {
        switch (layout) {
          case ASK_USER_OPTION_LAYOUT.list:
            return (
              <div className="flex flex-col">
                {options.map((option) => (
                  <Label
                    className="text-xs sm:text-xs"
                    key={option}
                    variant="choice"
                  >
                    <Checkbox
                      checked={draft.picked.includes(option)}
                      onCheckedChange={() => pick(option)}
                      onKeyDown={submitOnEnter}
                    />
                    <span dir="auto">
                      {renderAnonPills(option, pairs, { interactive: false })}
                    </span>
                  </Label>
                ))}
                <div>{writeOwn}</div>
              </div>
            );
          case ASK_USER_OPTION_LAYOUT.chips:
            return (
              <div className="flex flex-wrap gap-1.5">
                {options.map((option) => {
                  const isPicked = draft.picked.includes(option);
                  return (
                    <Button
                      aria-pressed={isPicked}
                      key={option}
                      onClick={() => pick(option)}
                      onKeyDown={isMultiple ? submitOnEnter : undefined}
                      selected={isPicked}
                      size="xs"
                      variant="outline"
                    >
                      {isMultiple && isPicked && (
                        <CheckIcon className="size-3" />
                      )}
                      {renderAnonPills(option, pairs, { interactive: false })}
                    </Button>
                  );
                })}
                {writeOwn}
              </div>
            );
          default:
            layout satisfies never;
            return panic(`Unknown ask-user option layout: ${String(layout)}`);
        }
      })()}
    </>
  );
};

/** An answered question: its one answer, or each ticked option. */
const AskUserAnswerView = ({
  answer,
  pairs,
}: {
  answer: AskUserAnswer | AskUserPick | null | undefined;
  pairs: readonly ChatAnonRestoration[];
}) => {
  const t = useTranslations();
  const values = (answer ? askUserAnswerValues(answer) : []).filter(
    (value) => value !== "",
  );
  if (values.length > 1) {
    return (
      <ul className="text-muted-foreground list-disc space-y-0.5 ps-4 text-xs">
        {values.map((value) => (
          <li dir="auto" key={value}>
            {renderAnonPills(value, pairs)}
          </li>
        ))}
      </ul>
    );
  }
  return (
    <p className="text-muted-foreground text-xs" dir="auto">
      {renderAnonPills(values.at(0) ?? t("chat.askUser.noAnswer"), pairs)}
    </p>
  );
};

/**
 * Whether the card shows its answers, takes new ones over them, or waits to
 * hear whether the new ones were taken.
 */
type AskUserCardMode = "showing" | "editing" | "rerunning";

type UseAskUserEntryOptions = {
  initialDrafts: AskUserCardProps["initialDrafts"];
  toolCallId: string;
  input: AskUserInput | null;
  answeredOutput: AskUserOutput | null;
  answer: ChatQuestionAnswer | undefined;
  isAwaitingUser: boolean;
  onUnsentWords: AskUserCardProps["onUnsentWords"];
};

/** What the user enters into the card, from its defaults until it is sent. */
const useAskUserEntry = ({
  initialDrafts,
  toolCallId,
  input,
  answeredOutput,
  answer,
  isAwaitingUser,
  onUnsentWords,
}: UseAskUserEntryOptions) => {
  const [drafts, setDrafts] = useState<Record<number, AskUserDraft>>(
    () =>
      initialDrafts?.read() ??
      (input ? initialAskUserDrafts(input.questions) : {}),
  );
  const hasInput = input !== null;
  const [prevHasInput, setPrevHasInput] = useState(hasInput);
  // Seed defaults once the full input arrives (after streaming).
  // The useState initializer only runs on mount, when input may
  // still be null. `drafts` is user-mutated interactive state set in
  // several handlers, so this is a one-shot prop-arrival merge into
  // existing state, not plain derived state. Guarded render-time adjustment
  // applies the transition before children render and avoids an extra commit.
  if (prevHasInput !== hasInput) {
    setPrevHasInput(hasInput);
    if (input !== null) {
      setDrafts({ ...initialAskUserDrafts(input.questions), ...drafts });
    }
  }

  const [mode, setMode] = useState<AskUserCardMode>("showing");
  // The stored answers "Edit answers" opened with; the user typed none of
  // them since. Until then the card holds the questions' defaults.
  const [storedDrafts, setStoredDrafts] = useState<Record<
    number,
    AskUserDraft
  > | null>(null);
  // The reply to the whole card, which only an edited answer holds here, and
  // the one "Edit answers" opened with.
  const [reply, setReply] = useState("");
  const [storedReply, setStoredReply] = useState("");
  // Local "edit mode" lets the user flip an answered card back
  // into its input form, pre-filled with the previous answers, so
  // they can amend and re-run from this point. Cancel restores
  // the read-only view. The card never mutates the persisted tool
  // output itself; that's `useChatSession`'s job once submit fires.
  const isEditing = mode === "editing";
  const isOnItsWay = isAnswerOnItsWay(answer);
  const isAnswered =
    answeredOutput !== null || isOnItsWay || answer?.status === "sent";
  const isWithdrawn = !isAnswered && !isAwaitingUser;

  const openedDrafts =
    storedDrafts ?? (input ? initialAskUserDrafts(input.questions) : {});
  const { discard, markSent, reopen } = useKeepUnsentWords({
    // A refused re-run shows the stored answers again before the card hears of
    // it, and must not close the card over the new ones.
    open:
      hasInput &&
      !isWithdrawn &&
      (mode !== "showing" || isOnItsWay || !isAnswered),
    words: [
      input ? unsentAskUserWords(input.questions, drafts, openedDrafts) : "",
      reply === storedReply ? "" : reply.trim(),
    ]
      .filter((words) => words !== "")
      .join("\n\n"),
    onKeep: (words) => {
      onUnsentWords(words);
      // They moved: a card that opens again must not hold them twice.
      setDrafts(openedDrafts);
      setReply(storedReply);
    },
  });

  const updateDraft = (
    index: number,
    next: (draft: AskUserDraft) => AskUserDraft,
  ) =>
    setDrafts((current) => ({
      ...current,
      [index]: next(askUserDraftOf(current, index)),
    }));

  const output = input ? askUserOutputOf(input.questions, drafts, reply) : null;

  /** Sends the answers, once every question has one. */
  const send = (deliver: AskUserCardProps["onSubmit"]) => {
    if (output === null || (isAnswered && !isEditing)) {
      return;
    }
    const sentFrom = mode;
    const notTaken = markSent();
    setMode(sentFrom === "editing" ? "rerunning" : "showing");
    detached(
      (async () => {
        if ((await deliver(toolCallId, output)) !== "sent") {
          notTaken();
          setMode(sentFrom);
          return;
        }
        setMode((current) => (current === "rerunning" ? "showing" : current));
      })(),
      "ask-user-card.send",
    );
  };

  const startEdit = () => {
    if (!input || !answeredOutput) {
      return;
    }
    const stored = askUserDraftsFromOutput(input.questions, answeredOutput);
    setDrafts(stored);
    setReply(askUserReplyOf(answeredOutput) ?? "");
    setStoredReply(askUserReplyOf(answeredOutput) ?? "");
    setStoredDrafts(stored);
    reopen();
    setMode("editing");
  };

  const cancelEdit = () => {
    if (answeredOutput !== null) {
      discard();
    }
    setDrafts(openedDrafts);
    setReply(storedReply);
    setMode("showing");
  };

  // A message that answers the card takes the options picked here too.
  useExternalSyncEffect(() => {
    initialDrafts?.remember(drafts);
    return askUserCardDrafts.share(toolCallId, drafts);
  }, [drafts, toolCallId, initialDrafts]);

  // The answer as it was sent, before the thread holds it: a message from the
  // composer answers the card with words the card never held.
  const shownOutput =
    answeredOutput ??
    (isAnswered && answer?.given.type === "output"
      ? answer.given.output
      : null);
  const shownReply =
    (shownOutput === null ? null : askUserReplyOf(shownOutput)) ?? reply;
  return {
    /** Whether the card shows a reply: while edited, one it was sent with. */
    holdsReply: (isEditing ? storedReply : shownReply) !== "",
    shownReply,
    /** Each question's answer as sent, or `null` before there are any. */
    sentAnswers:
      input !== null && shownOutput !== null
        ? askUserAnswersByQuestion(input.questions, shownOutput)
        : null,
    canSend: output !== null,
    cancelEdit,
    drafts,
    isAnswered,
    isEditing,
    isWithdrawn,
    reply,
    send,
    setReply,
    startEdit,
    updateDraft,
  };
};

/** Where the card's answers are, once they left it. */
const AskUserAnswerStatus = ({
  answer,
}: {
  /** None for answers read from the thread: the server stored them. */
  answer: ChatQuestionAnswer | undefined;
}) => {
  const t = useTranslations();
  const status = answer?.status ?? "sent";
  switch (status) {
    case "sent":
      return <CheckIcon className="text-success ms-auto size-3.5 shrink-0" />;
    case "sending":
      return (
        <Loader
          className="ms-auto size-3.5 shrink-0"
          label={t("common.loading")}
          size="sm"
        />
      );
    case "held":
      // Another card of the turn is open, and the answers go out together.
      return (
        <span className="text-muted-foreground ms-auto text-xs">
          {t("chat.askUser.waitsForOthers")}
        </span>
      );
    case "closed":
      return null;
    default:
      status satisfies never;
      return panic("Unhandled answer status");
  }
};

/** The words that answered the whole card; editable while `onChange` is set. */
const AskUserReply = ({
  onChange,
  pairs,
  reply,
}: {
  onChange: ((reply: string) => void) | undefined;
  pairs: ComponentProps<typeof AskUserAnswerView>["pairs"];
  reply: string;
}) => {
  const t = useTranslations();
  const labelId = useId();
  return (
    <div className="border-border-subtle space-y-1.5 border-t px-3 py-3">
      <p className="text-xs font-medium" id={labelId}>
        {t("chat.askUser.placeholder")}
      </p>
      {onChange === undefined ? (
        <p
          className="text-muted-foreground text-xs whitespace-pre-wrap"
          dir="auto"
        >
          {renderAnonPills(reply, pairs)}
        </p>
      ) : (
        <Textarea
          aria-labelledby={labelId}
          dir={contentDir(reply)}
          onChange={(event) => onChange(event.currentTarget.value)}
          size="sm"
          value={reply}
        />
      )}
    </div>
  );
};

export const AskUserCard = ({
  initialDrafts,
  part,
  answer,
  isAwaitingUser,
  onSubmit,
  onUnsentWords,
  onEditAndRerun,
  onEditingChange,
  discardsDownstream,
  workspaceId,
  restorationPairs,
}: AskUserCardProps) => {
  const t = useTranslations();
  const cardId = useId();
  const formattingLocale = useFormattingLocale();
  const markerStyle = useStepsMarkerStyle();
  // Stable empty fallback so useMemo deps don't churn when the
  // caller doesn't pass any pairs.
  const pairs: readonly ChatAnonRestoration[] =
    restorationPairs ?? EMPTY_RESTORATION_PAIRS;
  const analysisComponents = {
    a: createAnalysisAnchor(workspaceId),
    img: messageComponents.img,
    "stll-anon": renderAnalysisAnonymizedSpan,
  };
  // Stable rehype-plugins identity so Streamdown's internal memo
  // can short-circuit when nothing actually changed.
  const analysisRehypePlugins = [
    ...answerBaseRehypePlugins("block"),
    ...(pairs.length > 0 ? [[rehypeAnonSpans, pairs] satisfies Pluggable] : []),
    rehypeChatLinks,
  ];
  const answeredOutput =
    part.state === "complete" ? (toolReturnOf(part.output) ?? null) : null;
  const isLoading =
    part.state === "awaiting-input" || part.state === "input-streaming";

  // Input is only fully available after input-streaming.
  // During streaming it's a DeepPartial; treat as null.
  const input: AskUserInput | null =
    (part.state !== "input-streaming" ? part.input : null) ?? null;

  const {
    canSend,
    cancelEdit,
    drafts,
    holdsReply,
    isAnswered,
    isEditing,
    isWithdrawn,
    reply,
    send,
    setReply,
    shownReply,
    startEdit,
    sentAnswers,
    updateDraft,
  } = useAskUserEntry({
    initialDrafts,
    toolCallId: part.id,
    input,
    answeredOutput,
    answer,
    isAwaitingUser,
    onUnsentWords,
  });
  const canRerun = onEditAndRerun !== undefined;
  const isDone = isAnswered && !isEditing;
  const isDelivered =
    isDone && (answer === undefined || answer.status === "sent");

  // Mirror local edit-mode to the parent: a reopened answered card is a live
  // clarification again, so the parent can suppress competing affordances.
  useExternalSyncEffect(() => {
    onEditingChange?.(part.id, isEditing);
    return () => onEditingChange?.(part.id, false);
  }, [isEditing, onEditingChange, part.id]);

  const handleFormSubmit: NonNullable<ComponentProps<"form">["onSubmit"]> = (
    event,
  ) => {
    event.preventDefault();
    if (!isEditing) {
      send(onSubmit);
      return;
    }
    if (onEditAndRerun !== undefined) {
      send(onEditAndRerun);
    }
  };

  if (!input || isWithdrawn) {
    return (
      <div className="border-border bg-muted-subtle my-1 rounded-lg border text-sm">
        <div className="flex items-center gap-2 px-3 py-2">
          <HelpCircleIcon className="text-muted-foreground size-4 shrink-0" />
          <span className="font-medium">{t("chat.tool.ask-user")}</span>
          {isLoading && (
            <Loader
              className="ms-auto size-3.5 shrink-0"
              label={t("common.loading")}
              size="sm"
            />
          )}
        </div>
      </div>
    );
  }

  const questionId = (index: number) => `${cardId}-${index}`;
  return (
    <div
      {...awaitsReader(
        isAnswered
          ? null
          : {
              id: part.id,
              labelledBy: [
                cardId,
                ...input.questions.map((_, index) => questionId(index)),
              ].join(" "),
            },
        cn(
          "my-1 rounded-lg border text-sm",
          isDone
            ? "bg-muted-subtle border-transparent"
            : "border-border bg-muted-subtle",
        ),
      )}
    >
      {/* Header */}
      <div className="flex items-center gap-2 px-3 py-2">
        <HelpCircleIcon className="text-muted-foreground size-4 shrink-0" />
        <span className="font-medium" id={cardId}>
          {t("chat.tool.ask-user")}
        </span>
        {isDone && <AskUserAnswerStatus answer={answer} />}
        {/* Nothing the server does not hold yet can be edited. */}
        {isDelivered && canRerun && answeredOutput !== null && (
          <Button
            aria-label={t("chat.askUser.edit")}
            onClick={startEdit}
            size="xs"
            variant="muted"
          >
            <PencilIcon className="size-3" />
            {t("chat.askUser.edit")}
          </Button>
        )}
      </div>

      {/* Analysis */}
      {input.analysis && (
        <div className="border-border-subtle text-muted-foreground border-t px-3 py-2 text-xs [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
          {/* The input is read only once it has streamed in, so the analysis
              is complete and renders without incomplete-Markdown repair. */}
          <Streamdown
            allowedTags={{ "stll-anon": ["ph"] }}
            components={analysisComponents}
            parseIncompleteMarkdown={false}
            rehypePlugins={analysisRehypePlugins}
          >
            {input.analysis}
          </Streamdown>
        </div>
      )}

      <Form onSubmit={handleFormSubmit}>
        {/* One child: the card's sections are divided by their own borders,
            so the form's gap between children would open a seam. */}
        <div>
          {/* Questions */}
          <div className="border-border-subtle border-t px-3 py-3">
            <Steps lang={formattingLocale} markerStyle={markerStyle}>
              {input.questions.map((q, i) => {
                const draft = askUserDraftOf(drafts, i);
                const ownWords = answersInOwnWords(q, draft);
                const hasOptions = (q.options?.length ?? 0) > 0;
                const answered =
                  sentAnswers === null
                    ? askUserAnswerOf(q, draft)
                    : sentAnswers.at(i);
                const hasAnswer = answered !== null && answered !== undefined;
                return (
                  <Step key={q.question}>
                    <div className="space-y-1.5">
                      <p
                        className="text-xs font-medium"
                        dir="auto"
                        id={questionId(i)}
                      >
                        {renderAnonPills(q.question, pairs)}
                      </p>

                      {!isDone && !ownWords && (
                        <AskUserOptions
                          draft={draft}
                          onChange={(next) => updateDraft(i, next)}
                          pairs={pairs}
                          question={q}
                        />
                      )}

                      {!isDone && ownWords && (
                        <div className="flex gap-1.5">
                          <Input
                            aria-label={q.question}
                            className="flex-1"
                            dir={contentDir(draft.text)}
                            onChange={(e) => {
                              const text = e.target.value;
                              updateDraft(i, (current) => ({
                                ...current,
                                text,
                              }));
                            }}
                            placeholder={
                              q.default ?? t("chat.askUser.placeholder")
                            }
                            size="sm"
                            type="text"
                            value={draft.text}
                          />
                          {hasOptions && (
                            <Button
                              onClick={() =>
                                updateDraft(i, (current) => ({
                                  ...current,
                                  ownWords: false,
                                }))
                              }
                              size="xs"
                              variant="muted"
                            >
                              A/B/C
                            </Button>
                          )}
                        </div>
                      )}

                      {isDone && (hasAnswer || !holdsReply) && (
                        <AskUserAnswerView answer={answered} pairs={pairs} />
                      )}
                    </div>
                  </Step>
                );
              })}
            </Steps>
          </div>

          {holdsReply && (
            <AskUserReply
              onChange={isDone ? undefined : setReply}
              pairs={pairs}
              reply={isDone ? shownReply : reply}
            />
          )}

          {/* Submit */}
          {!isDone && !isLoading && (
            <div className="border-border-subtle border-t px-3 py-2">
              {isEditing && discardsDownstream && (
                <p className="text-muted-foreground mb-2 text-xs">
                  {t("chat.askUser.editWarning")}
                </p>
              )}
              <DecisionBar
                footer
                cancel={
                  isEditing && (
                    <Button onClick={cancelEdit} size="xs" variant="muted">
                      {t("common.cancel")}
                    </Button>
                  )
                }
                main={
                  <Button
                    disabled={!canSend}
                    disabledReason={t("chat.askUser.answerRequired")}
                    enterSends={input.questions.some((q, i) => {
                      const draft = askUserDraftOf(drafts, i);
                      return (
                        answersInOwnWords(q, draft) && draft.text.trim() !== ""
                      );
                    })}
                    size="xs"
                    type="submit"
                  >
                    {isEditing
                      ? t("chat.askUser.rerun")
                      : t("chat.askUser.submit")}
                  </Button>
                }
              />
            </div>
          )}
        </div>
      </Form>
    </div>
  );
};
