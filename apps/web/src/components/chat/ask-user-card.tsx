import type {
  AnchorHTMLAttributes,
  ComponentProps,
  KeyboardEvent,
  ReactNode,
} from "react";
import { useState } from "react";

import { panic } from "better-result";
import { Streamdown } from "streamdown";
import type { Pluggable } from "unified";
import { useTranslations } from "use-intl";

import { toolReturnOf } from "@stll/api-contract/chat-approved-call";
import {
  ASK_USER_SELECTION,
  type AskUserAnswer,
  askUserAnswerValues,
  type AskUserQuestion,
  askUserSelectionOf,
} from "@stll/api-contract/chat-ask-user";
import {
  answersInOwnWords,
  askUserAnswerOf,
  askUserAnswersOf,
  type AskUserDraft,
  askUserDraftOf,
  askUserDraftsFromAnswers,
  askUserOptionsOf,
  initialAskUserDrafts,
  pickAllAskUserOptions,
  pickAskUserOption,
} from "@stll/api-contract/chat-ask-user-draft";
import { rehypeChatLinks } from "@stll/chat/link-markdown";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { Form } from "@stll/ui/form";
import { CheckIcon, HelpCircleIcon, PencilIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { Loader } from "@stll/ui/loader";
import { Step, Steps } from "@stll/ui/steps";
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
import {
  useFormattingLocale,
  useStepsMarkerStyle,
} from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";

type AskUserPart = Extract<RegisteredChatUIToolCallPart, { name: "ask-user" }>;

type AskUserCardProps = {
  part: AskUserPart;
  /**
   * Whether the conversation still waits on this card. False once a later
   * user message superseded the turn: the server stores the call as an error
   * without its questions when it accepts that message, so an unanswered card
   * shows only its heading, live as after a reload, and offers no form.
   */
  isAwaitingUser: boolean;
  onSubmit: (toolCallId: string, output: AskUserOutput) => void;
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
    | ((toolCallId: string, output: AskUserOutput) => void | Promise<void>)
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
  answer: AskUserAnswer | null | undefined;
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

export const AskUserCard = ({
  part,
  isAwaitingUser,
  onSubmit,
  onEditAndRerun,
  onEditingChange,
  discardsDownstream,
  workspaceId,
  restorationPairs,
}: AskUserCardProps) => {
  const t = useTranslations();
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

  const [drafts, setDrafts] = useState<Record<number, AskUserDraft>>(() =>
    input ? initialAskUserDrafts(input.questions) : {},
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

  const [submitted, setSubmitted] = useState(false);
  // Local "edit mode" lets the user flip an answered card back
  // into its input form, pre-filled with the previous answers, so
  // they can amend and re-run from this point. Cancel restores
  // the read-only view. The card never mutates the persisted tool
  // output itself; that's `useChatSession`'s job once submit fires.
  const [isEditing, setIsEditing] = useState(false);
  const canRerun = onEditAndRerun !== undefined;
  const isAnswered = answeredOutput !== null || submitted;
  const isDone = isAnswered && !isEditing;
  const isWithdrawn = !isAnswered && !isAwaitingUser;

  // Mirror local edit-mode to the parent: a reopened answered card is a live
  // clarification again, so the parent can suppress competing affordances.
  useExternalSyncEffect(() => {
    onEditingChange?.(part.id, isEditing);
    return () => onEditingChange?.(part.id, false);
  }, [isEditing, onEditingChange, part.id]);

  const updateDraft = (
    index: number,
    next: (draft: AskUserDraft) => AskUserDraft,
  ) =>
    setDrafts((current) => ({
      ...current,
      [index]: next(askUserDraftOf(current, index)),
    }));

  const answers = input ? askUserAnswersOf(input.questions, drafts) : null;
  const buildOutput = (): AskUserOutput | null =>
    answers === null ? null : { answers };

  const handleSubmit = () => {
    if (!input || submitted) {
      return;
    }
    const output = buildOutput();
    if (!output) {
      return;
    }
    setSubmitted(true);
    onSubmit(part.id, output);
  };

  const handleStartEdit = () => {
    if (!input || !answeredOutput || !canRerun) {
      return;
    }
    setDrafts(
      askUserDraftsFromAnswers(input.questions, answeredOutput.answers),
    );
    setIsEditing(true);
  };

  const handleCancelEdit = () => {
    setIsEditing(false);
  };

  const handleRerun = () => {
    if (!input || !onEditAndRerun) {
      return;
    }
    const output = buildOutput();
    if (!output) {
      return;
    }
    setIsEditing(false);
    detached(onEditAndRerun(part.id, output), "ask-user-card.edit-and-rerun");
  };

  const handleFormSubmit: NonNullable<ComponentProps<"form">["onSubmit"]> = (
    event,
  ) => {
    event.preventDefault();
    if (isEditing) {
      handleRerun();
      return;
    }

    handleSubmit();
  };

  if (!input || isWithdrawn) {
    return (
      <div className="border-border bg-muted/30 my-1 rounded-lg border text-sm">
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

  return (
    <div
      className={cn(
        "my-1 rounded-lg border text-sm",
        isDone ? "bg-muted/40 border-transparent" : "border-border bg-muted/30",
      )}
    >
      {/* Header */}
      <div className="flex items-center gap-2 px-3 py-2">
        <HelpCircleIcon className="text-muted-foreground size-4 shrink-0" />
        <span className="font-medium">{t("chat.tool.ask-user")}</span>
        {isDone && (
          <CheckIcon className="text-success ms-auto size-3.5 shrink-0" />
        )}
        {isDone && canRerun && answeredOutput !== null && (
          <Button
            aria-label={t("chat.askUser.edit")}
            onClick={handleStartEdit}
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
        <div className="border-border/50 text-muted-foreground border-t px-3 py-2 text-xs [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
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
          <div className="border-border/50 border-t px-3 py-3">
            <Steps lang={formattingLocale} markerStyle={markerStyle}>
              {input.questions.map((q, i) => {
                const draft = askUserDraftOf(drafts, i);
                const ownWords = answersInOwnWords(q, draft);
                const hasOptions = (q.options?.length ?? 0) > 0;
                const answered =
                  answeredOutput?.answers.at(i) ?? askUserAnswerOf(q, draft);
                return (
                  <Step key={q.question}>
                    <div className="space-y-1.5">
                      <p className="text-xs font-medium" dir="auto">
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

                      {isDone && (
                        <AskUserAnswerView answer={answered} pairs={pairs} />
                      )}
                    </div>
                  </Step>
                );
              })}
            </Steps>
          </div>

          {/* Submit */}
          {!isDone && !isLoading && (
            <div className="border-border/50 border-t px-3 py-2">
              {isEditing && discardsDownstream && (
                <p className="text-muted-foreground mb-2 text-xs">
                  {t("chat.askUser.editWarning")}
                </p>
              )}
              <div className="flex items-center gap-2">
                <Button
                  disabled={answers === null}
                  disabledReason={t("chat.askUser.answerRequired")}
                  size="xs"
                  type="submit"
                >
                  {isEditing
                    ? t("chat.askUser.rerun")
                    : t("chat.askUser.submit")}
                </Button>
                {isEditing && (
                  <Button onClick={handleCancelEdit} size="xs" variant="muted">
                    {t("common.cancel")}
                  </Button>
                )}
              </div>
            </div>
          )}
        </div>
      </Form>
    </div>
  );
};
